/**
 * The Board watcher's entry point (see Watcher.ts).
 *
 *   bun apps/cli/src/watch.ts [--no-follow]
 *
 * It also runs the PR follower (Follower.ts), writing as the profile `github`; `--no-follow` leaves it out.
 *
 * Env: BOARD_URL, WATCH_PREFIX (one channel; empty: every channel), WATCH_PROFILE (monitor), XDG_STATE_HOME
 * (its orchestration/state.db), ORCH_DB (a separate database for a trial), REX_SERVER, WATCH_LEASE (what a live
 * worker's claim is renewed to), BOARD_CLI (the board CLI's script for renewals; the installed @vercel/board's by
 * default). Exits 1 when the Board's feed or Rex's ends, for the service to restart it.
 */
import { BunServices } from "@effect/platform-bun"
import { processCopies } from "@orchestration/agents/Copies"
import { GitHub } from "@orchestration/agents/GitHub"
import { Launches } from "@orchestration/agents/Launches"
import { LeadBoard } from "@orchestration/agents/LeadBoard"
import { Rex } from "@orchestration/agents/Rex"
import { Board, Pr } from "@orchestration/core"
import { State } from "@orchestration/core/State"
import { Cause, Effect, Exit, Fiber, FileSystem, Layer, Logger, Option, Scope } from "effect"
import * as Follower from "./Follower.ts"
import { Leases } from "./Leases.ts"
import * as LimitAlert from "./LimitAlert.ts"
import * as Release from "./Release.ts"
import * as Settings from "./Settings.ts"
import * as Watcher from "./Watcher.ts"

const main = (args: ReadonlyArray<string>) => {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(["usage: watch.ts [--no-follow]", "  --no-follow   do not run the PR follower", ""].join("\n"))
    process.exit(0)
  }
  const follow = !args.includes("--no-follow")
  const unknown = args.filter((arg) => arg !== "--no-follow")
  if (unknown.length > 0) {
    process.stderr.write(`unknown arguments: ${unknown.join(" ")}\n`)
    process.exit(2)
  }

  // Read and checked once: a setting that does not parse, or a limit of zero, is refused at start.
  const settings = Effect.runSyncExit(Settings.watch)
  if (Exit.isFailure(settings)) {
    const error = Option.getOrUndefined(Cause.findErrorOption(settings.cause))
    const why = error === undefined ? Cause.pretty(settings.cause) : error.cause.message.replace(/\s+/g, " ")
    process.stderr.write(`watch.ts: ${why}\n`)
    process.exit(2)
  }
  const { profile: me, lease } = settings.value
  const channel = Option.getOrUndefined(settings.value.channel)
  // The follower's PR log lines carry this prefix, beside the watcher's own.
  const followerLog: Follower.FollowerOptions["log"] = (...words) => Watcher.printLog("PR", ...words)

  const services = Layer.mergeAll(
    Launches.layer,
    Leases.layer,
    Layer.effect(Follower.GitHubForFollower, GitHub).pipe(Layer.provide(GitHub.layer)),
    Follower.FollowerBoard.layerAs(Pr.profile),
    LeadBoard.layerAs(me)
  ).pipe(
    Layer.provideMerge(State.fromConfig()),
    Layer.provideMerge(Rex.layer),
    Layer.provideMerge(Board.layerAs(me)),
    Layer.provideMerge(BunServices.layer),
    // Effect's own logs (the Board's reconnects) go to stderr, beside the watcher's lines on stdout.
    Layer.provideMerge(Logger.layer([Logger.withConsoleError(Logger.formatSimple)]))
  )

  const following = Effect.fnUntraced(function* (state: State["Service"]) {
    if (!follow) return
    const openTasks = yield* Follower.openTasks(channel)
    const follower = yield* Follower.make({
      log: followerLog,
      state
    })
    return yield* Follower.run(follower, openTasks, followerLog)
  })

  // The follower starts once the watcher has taken its place in the Board's feed: the follower's first writes come
  // after it, so the checks see them. A follower that fails to start is logged; the watcher goes on.
  const followingLogged = (state: State["Service"]) =>
    following(state).pipe(
      Effect.catchDefect((defect) => Effect.sync(() => followerLog("ERROR", `start: ${String(defect)}`)))
    )

  const run = (state: State["Service"]) =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope
      const context = yield* Effect.context<Board | Follower.FollowerBoard | Follower.GitHubForFollower>()
      const { startLock } = yield* Launches
      const fs = yield* FileSystem.FileSystem
      const board = yield* Board
      const lead = yield* LeadBoard
      const release = Release.make(board, lead, Watcher.printLog, Option.some(startLock))
      const zone = yield* Settings.timeZone
      const alertLimits = LimitAlert.make(board, lead, state.limits, zone, Watcher.printLog)
      return yield* Watcher.run({
        boardUrl: settings.value.boardUrl,
        hasCopy: (row) => {
          const copies = processCopies(fs, "/proc", row.runtime)
          return copies(row.agent_session, row.profile).pipe(Effect.map((found) => found.length > 0))
        },
        credentials: Option.some(state.launches),
        state,
        lease,
        onSweep: (open, now) => Effect.andThen(release(open, now), alertLimits(open, now)),
        log: Watcher.printLog,
        ...(channel === undefined ? {} : { channel }),
        started: Effect.asVoid(Effect.forkIn(Effect.provideContext(followingLogged(state), context), scope))
      })
    })

  // The database is opened outside the run's scope, so the follower forked into that scope stops before it closes.
  const program = State.use((state) => Effect.scoped(run(state))).pipe(Effect.provide(services))

  // SIGTERM or SIGINT interrupts the program, so its scope closes: a `gh` child of the follower is killed rather than
  // left running, and not logged as an error (the unit's KillMode=mixed signals bun alone).
  const fiber = Effect.runFork(program)
  const stop = () => Effect.runFork(Fiber.interrupt(fiber))
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  fiber.addObserver((exit) => {
    if (Exit.isSuccess(exit)) process.exit(exit.value)
    if (Cause.hasInterruptsOnly(exit.cause)) process.exit(0)
    Watcher.printLog("ERROR", Cause.pretty(exit.cause))
    process.exit(1)
  })
}

main(process.argv.slice(2))
