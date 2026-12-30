/**
 * A task's git worktrees, `<work>/<repo>-worktrees/<task>-<what>`. The folder's name is the only record of whose it
 * is: making one twice finds the first, and clearing a task's looks at the folders with its number.
 */
import { homedir } from "node:os"
import * as Path from "node:path"
import { databasePath } from "@orchestration/core/State"
import { databaseFile } from "@orchestration/core/state/Database"
import { Array, Config, Context, type Duration, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { runWithError } from "./Run.ts"
import { BoardId, LeadError, refuse } from "./StepInputs.ts"

/** The folder of the `<repo>-worktrees`. A step names it, so no test reaches the real one by default. */
export class WorkDir extends Context.Service<WorkDir, string>()("@orchestration/agents/Checkouts/WorkDir") {
  /**
   * `~/work` with the live state database. Another's Board may use the live task numbers again, so it gets a folder
   * beside its own: not inside, where a Codex lead may write.
   */
  static readonly layer = Layer.effect(
    WorkDir,
    Config.map(databasePath, (file) =>
      file === databaseFile({}) ? Path.join(homedir(), "work") : `${Path.dirname(file)}-work`
    )
  )
}
export type Needs = WorkDir | FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

const What = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u), Schema.isMaxLength(40))
/** A branch or commit, never a flag to Git. */
const Ref = Schema.String.check(Schema.isPattern(/^[^\s-]\S*$/u))

export const MakeInput = Schema.Struct({
  task: Schema.OptionFromOptionalKey(BoardId).pipe(
    Schema.annotateEncoded({ description: "a lead's open task the checkout is for. A worker leaves it out" })
  ),
  repo: Schema.String.check(Schema.isStartingWith("/")).annotate({
    description: "absolute path of the local clone, in ~/work"
  }),
  what: What.annotate({ description: "what it is for, a short lowercase slug such as fix or review" }),
  branch: Schema.OptionFromOptionalKey(Ref).pipe(
    Schema.annotateEncoded({
      description: "an existing branch, local or origin's. When left out, a new <task>-<what> from origin's default"
    })
  )
}).annotate({
  description:
    "Make a git worktree for the task from a fresh fetch, and get its path and Git's line on its branch. The same " +
    "call again gives the same one. Completing the task removes it if clean."
})

/** Ignored folders a build or a test run makes again. Any other ignored file may be evidence, so its checkout stays. */
const REBUILT = ["node_modules", ".test-tmp", "__pycache__", ".pytest_cache", ".ruff_cache"]
const isRebuilt = (entry: string) =>
  entry.startsWith("!! ") && Array.intersection(entry.slice(3).split("/"), REBUILT).length > 0

// The app runs Git, outside any sandbox: no hook may run in it, and `cloneOf` says whose config it trusts.
const git = Effect.fnUntraced(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  limit: Duration.Input = "30 seconds"
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const all = ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args]
  const ran = yield* runWithError(spawner, "git", all, { limit, checkExit: true }, (failure) => new LeadError(failure))
  return ran.out.trimEnd()
})

/**
 * The clone `path` belongs to, which must be a folder of the work folder itself. A Codex worker may write in the
 * `-worktrees` folders, so a repo there could have the app run its commands.
 */
const cloneOf = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const work = yield* WorkDir
  const root = yield* fs.realPath(work)
  const common = yield* git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  const clone = Path.dirname(common)
  if (Path.basename(common) !== ".git" || Path.dirname(clone) !== root || clone.endsWith("-worktrees"))
    return yield* refuse(`${path} is not of a clone in ${root}`)
  return clone
})

export const make = Effect.fn("Checkouts.make")(
  function* (task: BoardId, input: typeof MakeInput.Type) {
    const fs = yield* FileSystem.FileSystem
    const clone = yield* cloneOf(input.repo)
    const name = `${task}-${input.what}`
    const path = Path.join(`${clone}-worktrees`, name)
    const made = yield* fs.exists(path)
    yield* git(clone, ["fetch", "--quiet", "origin"], "3 minutes")
    if (made) yield* cloneOf(path)
    else {
      const from = Option.match(input.branch, {
        onNone: () => ["--no-track", "-b", name, path, "refs/remotes/origin/HEAD"],
        onSome: (branch) => [path, branch]
      })
      yield* git(clone, ["worktree", "add", "--quiet", ...from], "3 minutes")
    }
    // With every file left out, only the line on its branch.
    const branch = yield* git(path, ["status", "--short", "--branch", "--", ":!*"])
    return `${path} ${branch}`
  },
  Effect.catchTag("PlatformError", (cause) =>
    Effect.fail(new LeadError({ message: "cannot make the checkout", cause }))
  )
)

/** A process working in `folder`, matched by its last two names: a bind mount gives the same place another beginning. */
const processIn = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem
  const place = `/${folder.split("/").slice(-2).join("/")}/`
  const entries = yield* fs.readDirectory("/proc")
  return yield* Effect.findFirst(entries, (pid) =>
    fs.readLink(`/proc/${pid}/cwd`).pipe(
      Effect.map((cwd) => `${cwd}/`.includes(place)),
      // Not a process, gone since, or one this user may not read.
      Effect.orElseSucceed(() => false)
    )
  )
})

const clearOne = Effect.fnUntraced(function* (path: string) {
  yield* cloneOf(path)
  const status = yield* git(path, ["status", "--porcelain", "--branch", "-z", "--untracked-files=normal", "--ignored"])
  const [branch, ...files] = status.split("\0")
  const stays = Array.findFirst(files, (entry) => entry !== "" && !isRebuilt(entry))
  if (Option.isSome(stays)) return yield* refuse(`it holds edited, untracked or ignored files (${stays.value.trim()})`)
  if (branch === "## HEAD (no branch)") return yield* refuse("its commit is on no branch")
  const pid = yield* processIn(path)
  if (Option.isSome(pid)) return yield* refuse(`process ${pid.value} runs in it`)
  // Git itself refuses a locked one. Cut short, it would leave half a checkout.
  yield* Effect.uninterruptible(git(path, ["worktree", "remove", path], "5 minutes"))
  return `removed ${path}; its branch stays`
})

/** Removes the completed `task`'s checkouts: a line for each, with why one stays. */
export const clear = Effect.fn("Checkouts.clear")(
  function* (task: BoardId) {
    const fs = yield* FileSystem.FileSystem
    const work = yield* WorkDir
    // The last slash leaves links out: one could lead to another task's checkout.
    const found = yield* fs.glob(`*-worktrees/${task}-*/`, { root: work })
    return yield* Effect.forEach(found, (name) => {
      const path = Path.join(work, name)
      return clearOne(path).pipe(Effect.catch((error) => Effect.succeed(`${path} stays: ${error.message}`)))
    })
  },
  // The task is completed already: this may not fail it.
  Effect.catch((error) => Effect.succeed([`could not look for the task's checkouts: ${error.message}`]))
)
