import * as Path from "node:path"
import { placesIn } from "@orchestration/agents/Checkout"
import { Config, Console, Duration, Effect, FileSystem, Option, type PlatformError } from "effect"
import { Command, Flag } from "effect/cli"
import { type Commit, commitOf, releaseAt, serviceUnits, units } from "./DeployUnits.ts"
import { type CommandFailed, commands, indent, lines, Stopped } from "./MaintenanceCommand.ts"
import { build, point, prune } from "./Releases.ts"

const short = (commit: Commit) => commit.slice(0, 9)
const refuse = (message: string) => Console.error(`deploy: ${message}`).pipe(Effect.andThen(new Stopped({ code: 3 })))

/** A step that stops the deploy when it fails, which until the link moves leaves the live release as it was. */
const step = <A, R>(name: string, action: Effect.Effect<A, CommandFailed | PlatformError.PlatformError, R>) => {
  const failed = Effect.fnUntraced(function* (output: string) {
    yield* Console.log(`${name}  FAILED:`)
    yield* indent(lines(output).slice(-30))
    yield* Console.log(`verdict: ${name} failed`)
    return yield* new Stopped({ code: 1 })
  })
  return action.pipe(
    Effect.tap(() => Console.log(`${name}  ok`)),
    Effect.catchTags({
      CommandFailed: ({ output }) => failed(output),
      PlatformError: ({ message }) => failed(message)
    })
  )
}

const runDeploy = Effect.fnUntraced(function* (to: Option.Option<string>, dry: boolean) {
  const fs = yield* FileSystem.FileSystem
  const run = yield* commands
  const settle = yield* Config.Number("DEPLOY_SETTLE").pipe(Config.withDefault(5), Config.map(Duration.seconds))
  const home = yield* Config.NonEmptyString("HOME").pipe(Effect.flatMap((path) => fs.realPath(path)))
  const { repo, releases, live, codexHook } = placesIn(home)
  const git = (...args: ReadonlyArray<string>) => run(repo, "git", args)
  const isIn = (commit: string, ref: string) =>
    git("merge-base", "--is-ancestor", commit, ref).result.pipe(Effect.map(({ code }) => code === 0))

  const fetch = ["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]
  if (Option.isSome(to)) {
    // Going back must work with GitHub down.
    yield* run(repo, "git", fetch, { limit: "30 seconds" }).required.pipe(Effect.ignore)
  } else {
    const branch = yield* git("branch", "--show-current").required
    const status = yield* git("status", "--porcelain").required
    yield* git(...fetch).required
    const follows = yield* isIn("HEAD", "origin/main")
    if (branch.out.trim() !== "main" || status.out || !follows)
      return yield* refuse(`${repo} is not on a clean main that origin/main can fast-forward`)
  }
  const wanted = Option.getOrElse(to, () => "origin/main")
  const found = yield* git("rev-parse", "--verify", "-q", `${wanted}^{commit}`).result
  const commit = commitOf(found.out.trim())
  if (Option.isNone(commit)) return yield* refuse(`there is no commit ${wanted}`)
  const target = commit.value
  const landed = yield* isIn(target, "origin/main")
  if (!landed) return yield* refuse(`${wanted} is not a commit of origin/main`)
  const runs = yield* git("cat-file", "-e", `${target}:apps/cli/src/Releases.ts`).result
  if (runs.code !== 0) return yield* refuse(`${wanted} is from before the releases: it runs only from the checkout`)
  const folder = Path.join(releases, target)
  const before = yield* releaseAt(releases, live)
  const moves = !Option.contains(before, target)
  const range = `${Option.match(before, { onNone: () => "none", onSome: short })}..${short(target)}`
  const services = yield* serviceUnits(repo, releases, settle)
  const stale = yield* Effect.filter(units, (unit) => services.stale(unit, target))
  const built = yield* fs.exists(folder)
  if (dry) {
    if (!built) yield* Console.log(`would build ${folder}`)
    if (moves) yield* Console.log(`would migrate the state database and point ${live} at ${short(target)}`)
    for (const unit of stale) yield* Console.log(`would restart ${unit}`)
    return yield* Console.log(`verdict: dry run (${range})`)
  }

  yield* fs.makeDirectory(releases, { recursive: true })
  if (!built) yield* step("build", build(repo, releases, target))
  // Side by side: between the two the live code refuses the newer database.
  yield* step(
    "state-migrate",
    Effect.gen(function* () {
      const { out } = yield* run(folder, "bun", ["run", "state", "migrate"]).required
      const copy = Option.liftPredicate(out.trim(), (file) => file.length > 0)
      if (Option.isSome(copy)) yield* Console.log(`  state.db copied to ${copy.value} before its migration`)
      yield* point(live, folder)
    }).pipe(Effect.uninterruptible)
  )
  // Claude's hook settings and older agents name the checkout's scripts.
  if (Option.isNone(to)) {
    yield* step(
      "checkout",
      git("merge", "-q", "--ff-only", target).required.pipe(
        Effect.andThen(run(repo, "bun", ["install", "--frozen-lockfile"], { combined: true }).required)
      )
    )
  }
  yield* point(codexHook, Path.join(live, "scripts/wake.sh"))
  for (const name of ["board", "vb"])
    yield* point(Path.join(home, ".local/bin", name), Path.join(live, "scripts/board"))
  // Copies: `systemctl enable` refuses a unit file behind two links.
  const installed = Path.join(home, ".config/systemd/user")
  yield* fs.makeDirectory(installed, { recursive: true })
  const files = yield* fs.readDirectory(Path.join(folder, "deploy"))
  for (const file of files.filter((name) => [".service", ".timer"].includes(Path.extname(name))))
    yield* fs.copyFile(Path.join(folder, "deploy", file), Path.join(installed, file))
  yield* step("units", services.reload)
  yield* run(folder, "scripts/launch.sh", ["trust-rex"], { combined: true, detached: false }).required.pipe(
    Effect.catch((failure) =>
      Console.log(
        "NOTE: Rex's init.lua is not as launch.sh needs it, so Rex will not restore launched Claude panes; fix it and run scripts/launch.sh trust-rex:"
      ).pipe(Effect.andThen(indent(lines(failure.output).slice(-3))))
    )
  )

  const failed = yield* Effect.filter(stale, (unit) =>
    Effect.map(services.restart(unit, target), (healthy) => !healthy)
  )
  if (failed.length > 0) {
    yield* Console.log(`verdict: ${failed.join(" ")} failed (${range}); the new release stays live`)
    if (moves && Option.isSome(before)) yield* Console.log(`to go back: scripts/deploy.sh --to ${before.value}`)
    return yield* new Stopped({ code: 1 })
  }
  yield* prune(releases, target).pipe(
    Effect.catch(({ message }) => Console.log(`NOTE: old releases are left for the next deploy: ${message}`))
  )
  yield* Console.log(`verdict: OK (${range}; restarted: ${stale.join(" ") || "none"})`)
})

export const deploy = Command.make(
  "deploy",
  {
    to: Flag.String("to").pipe(Flag.withDescription("a commit of main to go back to, or forward"), Flag.optional),
    dry: Flag.Boolean("dry-run").pipe(Flag.withoutNegation, Flag.withDefault(false))
  },
  ({ to, dry }) => runDeploy(to, dry)
).pipe(
  Command.withDescription(
    "Build origin/main (or --to COMMIT) as a release folder, migrate state, point ~/work/orchestration-live at it and " +
      "restart the units whose files changed, checking each is active with no error in its new log. A deploy that " +
      "failed or was killed is finished by running it again. --dry-run fetches and prints the plan. DEPLOY_SETTLE is " +
      "the health check's delay in seconds (5). Exits 0 for OK, 1 for failure, 2 for usage errors, and 3 or more if " +
      "it could not run."
  )
)
