import * as Path from "node:path"
import { repository } from "@orchestration/agents/Checkout"
import { Array, Config, Console, Duration, Effect, FileSystem, Option, Result, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { commands, indent, lines, Stopped } from "./MaintenanceCommand.ts"

const PullNumber = Schema.NonEmptyString.check(
  Schema.makeFilter((value) => Array.fromIterable(value).every((digit) => digit >= "0" && digit <= "9"), {
    expected: "a PR number"
  })
).pipe(Schema.brand("PullNumber"))
const identity = ["-c", "user.name=trial-merge", "-c", "user.email=trial-merge@localhost"]

const trialMerge = Effect.fnUntraced(function* (
  prs: ReadonlyArray<typeof PullNumber.Type>,
  tests: ReadonlyArray<string>
) {
  const repo = yield* Config.NonEmptyString("TRIAL_REPO").pipe(Config.withDefault(repository))
  const home = yield* Config.NonEmptyString("HOME").pipe(Config.withDefault("/tmp"))
  const cache = yield* Config.NonEmptyString("XDG_CACHE_HOME").pipe(Config.withDefault(Path.join(home, ".cache")))
  const fs = yield* FileSystem.FileSystem
  const run = yield* commands
  const dir = Path.join(cache, "trial-merge")
  // Put the worktree on Bun's cache filesystem so installs can use hardlinks.
  yield* fs.makeDirectory(dir, { recursive: true })
  const tmp = yield* fs.makeTempDirectoryScoped({ directory: dir })
  const wt = Path.join(tmp, "wt")
  const ref = (pr: string) => `refs/trial-merge/${process.pid}/${pr}`
  const git = (cwd: string, ...args: ReadonlyArray<string>) => run(cwd, "git", args)
  yield* Effect.addFinalizer(() =>
    git(repo, "worktree", "remove", "--force", wt).result.pipe(
      Effect.andThen(Effect.forEach(prs, (pr) => git(repo, "update-ref", "-d", ref(pr)).result, { discard: true })),
      Effect.ignore
    )
  )
  yield* git(
    repo,
    "fetch",
    "-q",
    "origin",
    "+refs/heads/main:refs/remotes/origin/main",
    ...prs.map((pr) => `+refs/pull/${pr}/head:${ref(pr)}`)
  ).required.pipe(
    Effect.catch((error) =>
      Console.error(`${error.output}trial-merge: fetch failed`).pipe(Effect.andThen(new Stopped({ code: 3 })))
    )
  )
  yield* git(repo, "worktree", "add", "-q", "--detach", wt, "origin/main").required
  const main = yield* git(wt, "rev-parse", "--short", "HEAD").required
  let failure = Option.none<string>()
  for (const pr of prs) {
    const head = ref(pr)
    const short = yield* git(wt, "rev-parse", "--short", head).required
    const label = `#${pr}  ${short.out.trimEnd()}  `
    if (Option.isSome(failure)) {
      yield* Console.log(`${label}not tried`)
      continue
    }
    const ancestor = yield* git(wt, "merge-base", "--is-ancestor", head, "HEAD").result
    if (ancestor.err) yield* Console.error(ancestor.err.trimEnd())
    if (ancestor.code === 0) {
      yield* Console.log(`${label}already contained (in main or an earlier PR)`)
      continue
    }
    const merge = yield* run(wt, "git", [...identity, "merge", "-q", "--no-ff", "--no-edit", head], { combined: true })
      .result
    if (merge.code === 0) {
      yield* Console.log(`${label}merges clean`)
      continue
    }
    const diff = yield* git(wt, "diff", "--name-only", "--diff-filter=U").required
    const conflicts = lines(diff.out)
    if (Array.isReadonlyArrayNonEmpty(conflicts)) {
      yield* Console.log(`${label}CONFLICT: ${conflicts.join(" ")}`)
      failure = Option.some(`CONFLICT in #${pr}`)
    } else {
      const diagnostic = Option.getOrElse(Array.last(lines(merge.out)), () => "")
      yield* Console.log(`${label}MERGE FAILED: ${diagnostic}`)
      failure = Option.some(`merge of #${pr} failed`)
    }
  }
  const checks: Array<readonly [string, ReadonlyArray<string>]> = [
    ["install", ["install", "--frozen-lockfile", "--ignore-scripts"]],
    ["typecheck", ["run", "typecheck"]]
  ]
  if (tests.length > 0) {
    checks.push(["test", ["test", ...tests.map((path) => (Path.isAbsolute(path) ? path : `./${path}`))]])
    checks.push(["integration", ["run", "test:integration"]])
  }
  for (const [name, args] of checks) {
    if (Option.isSome(failure)) break
    const check = yield* run(wt, "bun", args, { combined: true, limit: Duration.infinity }).required.pipe(Effect.result)
    if (Result.isSuccess(check)) {
      yield* Console.log(`${name}  ok`)
    } else {
      yield* Console.log(`${name}  FAILED:`)
      yield* indent(lines(check.failure.output).slice(-30))
      failure = Option.some(`${name} failed`)
    }
  }
  yield* Console.log(
    `verdict: ${Option.getOrElse(failure, () => "OK")} (${prs.map((pr) => `#${pr}`).join(" ")} onto main ${main.out.trimEnd()})`
  )
  if (Option.isSome(failure)) return yield* new Stopped({ code: 1 })
}, Effect.scoped)

export const trial = Command.make(
  "trial-merge",
  {
    prs: Argument.String("PR").pipe(Argument.withSchema(PullNumber), Argument.atLeast(1)),
    tests: Flag.String("test").pipe(Flag.atLeast(0))
  },
  ({ prs, tests }) => trialMerge(prs, tests)
).pipe(
  Command.withDescription(
    "Merge PRs in landing order in a throwaway worktree, giving parents before their children. Checks install and " +
      "typecheck, and runs selected tests and the integration tier with --test. TRIAL_REPO overrides the source checkout. " +
      "Exits 0 for OK, 1 when a merge or check fails, 2 for usage errors, and 3 or more if it could not run."
  )
)
