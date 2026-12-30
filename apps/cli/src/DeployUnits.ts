import * as Path from "node:path"
import { Array, Console, type Duration, Effect, FileSystem, Option, Schema } from "effect"
import { commands, indent, lines } from "./MaintenanceCommand.ts"

export const Commit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)).pipe(Schema.brand("GitCommit"))
export type Commit = typeof Commit.Type
export const commitOf = Schema.decodeOption(Commit)

export const units = ["local-board", "board-app", "board-watcher", "board-inspect"] as const
export type Unit = (typeof units)[number]

/** What each unit runs: a deploy that changes none of it leaves the unit on the release it has. */
const paths: Record<Unit, ReadonlyArray<string>> = {
  "local-board": ["scripts/board"],
  "board-app": ["apps/app", "packages/mcp", "packages/agents", "packages/core"],
  "board-watcher": ["apps/cli", "packages/agents", "packages/core"],
  "board-inspect": ["scripts/board"]
}
const shared = ["bun.lock", "package.json", "apps/*/package.json", "packages/*/package.json"]

const isErrorLine = (line: string) => /ERROR|\b[Ee]rror:/.test(line)

/** The release that `link` (the live link, a process's folder) leads to. */
export const releaseAt = Effect.fnUntraced(function* (releases: string, link: string) {
  const fs = yield* FileSystem.FileSystem
  const folder = yield* fs.readLink(link).pipe(Effect.option)
  return folder.pipe(
    Option.filter((path) => Path.dirname(path) === releases),
    Option.flatMap((path) => commitOf(Path.basename(path)))
  )
})

export const serviceUnits = Effect.fnUntraced(function* (repo: string, releases: string, settle: Duration.Duration) {
  const fs = yield* FileSystem.FileSystem
  const run = yield* commands
  const systemctl = (...args: ReadonlyArray<string>) => run(repo, "systemctl", ["--user", ...args])
  const show = (unit: Unit, name: "ActiveState" | "InvocationID" | "MainPID") =>
    systemctl("show", "-P", name, `${unit}.service`)

  /** Exists while the newest restart of `unit` on `release` was found healthy. */
  const marker = (unit: Unit, release: Commit) => Path.join(releases, release, `.healthy-${unit}`)

  /** Whether `unit` must restart to run `target`: a stopped unit, or one not found healthy on a release, must. */
  const stale = Effect.fnUntraced(function* (unit: Unit, target: Commit) {
    const pid = yield* show(unit, "MainPID").required
    const running = yield* releaseAt(releases, `/proc/${pid.out.trim()}/cwd`)
    if (Option.isNone(running)) return true
    const healthy = yield* fs.exists(marker(unit, running.value))
    if (!healthy) return true
    const own = [...paths[unit], ...shared, `deploy/${unit}.service`]
    const diff = yield* run(repo, "git", ["diff", "--quiet", running.value, target, "--", ...own]).result
    return diff.code !== 0
  })

  /** Restarts `unit` on `target` and says whether the same invocation is active after `settle`, with no error in its log. */
  const restart = Effect.fnUntraced(function* (unit: Unit, target: Commit) {
    const sick = Effect.fnUntraced(function* (why: string, log: ReadonlyArray<string> = []) {
      yield* Console.log(`${unit}  ${why}`)
      yield* indent(log)
      return false
    })
    yield* fs.remove(marker(unit, target), { force: true })
    const restarted = yield* systemctl("restart", `${unit}.service`).result
    if (restarted.err) yield* Console.error(restarted.err.trimEnd())
    if (restarted.code !== 0) return yield* sick("RESTART FAILED")
    const first = yield* show(unit, "InvocationID").result
    const id = Option.liftPredicate(first.out.trim(), (text) => first.code === 0 && text.length > 0)
    if (Option.isNone(id)) return yield* sick("could not verify restart health")
    yield* Effect.sleep(settle)
    const journal = yield* run(repo, "journalctl", [
      "--user",
      "-q",
      "--no-pager",
      "-o",
      "cat",
      `_SYSTEMD_INVOCATION_ID=${id.value}`
    ]).result
    if (journal.err) yield* Console.error(journal.err.trimEnd())
    const last = yield* show(unit, "InvocationID").result
    if (last.code !== 0 || journal.code !== 0) return yield* sick("could not verify restart health")
    const log = lines(journal.out)
    if (first.out !== last.out) return yield* sick("EXITED and systemd started it again:", log.slice(-10))
    const state = yield* show(unit, "ActiveState").result
    if (state.out.trim() !== "active") return yield* sick(`NOT ACTIVE (${state.out.trim()})`)
    const errors = Array.filter(log, isErrorLine)
    if (Array.isReadonlyArrayNonEmpty(errors)) return yield* sick("ERRORS in its new log:", errors.slice(0, 10))
    yield* fs.writeFileString(marker(unit, target), "")
    yield* Console.log(`${unit}  restarted, healthy`)
    return true
  })
  return { stale, restart, reload: systemctl("daemon-reload").required }
})
