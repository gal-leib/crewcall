/** Both tiers drive the watcher through the same pane events and observe its Rex calls, leases and logs. */
import { Launches, Lease } from "@orchestration/agents/Launches"
import { type NotFound, Rex, RexError, RexEvent, type Unavailable } from "@orchestration/agents/Rex"
import type { Board } from "@orchestration/core"
import type { ThreadSummary } from "@orchestration/core/Domain"
import { BoardId, Channel, Profile, RexSessionId } from "@orchestration/core/Ids"
import { Launch } from "@orchestration/core/state/Launches"
import { Duration, Effect, Exit, Layer, ManagedRuntime, Option, Schema, Scope, Stream } from "effect"
import { rexStandIn } from "../../../packages/agents/test/RexStandIn.ts"
import { launchRow } from "../../../packages/core/test/LaunchRows.ts"
import { Leases } from "../src/Leases.ts"
import * as Watcher from "../src/Watcher.ts"

export const channel = "panes"
export const lead = "panes-lead"
export const worker = "panes-worker"
export const pane = "block:worker"
export const boardUrl = "http://127.0.0.1:4100/api/board"
export const workerRow = (id = "1", url = boardUrl) =>
  launchRow({
    block: pane,
    profile: Profile.make(worker),
    task: BoardId.make(id),
    channel: Channel.make(channel),
    env: { BOARD_URL: url, BOARD_PROFILE: worker }
  })
export const min = 60_000

export const noon = Date.parse("2026-12-05T12:00:00Z")

/** A Rex event, as Rex writes it, decoded as the watcher reads it. */
export const rexEvent = Schema.decodeUnknownSync(RexEvent)

interface Pane {
  /** What `rex block call ... process` answers: a live program, or none. */
  alive: boolean
  /** Rex's failure instead of an answer: the pane is gone, or Rex did not say. */
  fails?: NotFound | Unavailable
  /** An answer of Rex's in place of the one above, by method: one of a shape the watcher does not know. */
  answers?: Record<string, unknown>
}

export interface ScenarioOptions {
  launch?: Launch
  credentials?: Watcher.Credentials
  hasCopy?: Watcher.WatcherOptions["hasCopy"]
  boardUrl?: Option.Option<string>
  sessionOf?: Rex["Service"]["sessionOf"]
  checks?: boolean
  state?: Watcher.CheckStore
  leases?: Layer.Layer<Leases>
}

export const paneWatcher = async (
  board: Layer.Layer<Board>,
  cleanups: Array<() => Promise<void>>,
  options: ScenarioOptions = {}
) => {
  const calls: Array<string> = []
  const state: Pane = { alive: true }
  const renews: Array<string> = []
  const logs: Array<string> = []
  const launches = new Map<string, Launch>([[pane, options.launch ?? workerRow()]])
  const leases = Layer.succeed(
    Leases,
    Leases.of({
      renew: (id, profile, lease) =>
        Effect.sync(() => {
          renews.push(`${id} ${profile} ${Duration.format(lease)}`)
          return { ok: true, stderr: "" }
        })
    })
  )
  const layer = Layer.mergeAll(
    board,
    Layer.succeed(
      Rex,
      rexStandIn({
        events: Stream.never,
        sessionOf: Option.getOrElse(
          Option.fromUndefinedOr(options.sessionOf),
          () => () =>
            Option.match(Option.fromUndefinedOr(state.fails), {
              onNone: () => Effect.succeed(RexSessionId.make("session:worker")),
              onSome: (reason) => Effect.fail(new RexError({ reason }))
            })
        ),
        call: (_block, method) => {
          if (state.fails !== undefined) return Effect.fail(new RexError({ reason: state.fails }))
          return Effect.sync(() => {
            calls.push(method)
            const answers: Record<string, unknown> = {
              process: state.alive ? { last_exit: null, child: { pid: 1, user_id: 1, name: "claude" } } : {},
              ...state.answers
            }
            return JSON.stringify(method in answers ? answers[method] : {})
          })
        }
      })
    ),
    Layer.succeed(
      Launches,
      Launches.of({
        openForTask: () =>
          Effect.sync(() =>
            [...launches.values()].filter(Launch.guards.worker).filter((row) => Option.isNone(row.closed_at))
          ),
        record: (pane) => Effect.sync(() => Option.flatMap(pane, (pane) => Option.fromUndefinedOr(launches.get(pane)))),
        startLock: () => Effect.succeed(Lease.cases.Taken.make({}))
      })
    ),
    options.leases ?? leases
  )
  const runtime = ManagedRuntime.make(layer)
  const scope = await runtime.runPromise(Scope.make())
  cleanups.push(async () => {
    await runtime.runPromise(Scope.close(scope, Exit.void))
    await runtime.dispose()
  })
  const watcher = await runtime.runPromise(
    Watcher.make({
      boardUrl: options.boardUrl ?? Option.some(boardUrl),
      credentials: Option.fromUndefinedOr(options.credentials),
      hasCopy: options.hasCopy ?? (() => Effect.succeed(false)),
      checks: options.checks ?? false,
      ...(options.state === undefined ? {} : { state: options.state }),
      log: (...words) => logs.push(words.join(" "))
    }).pipe(Effect.provideService(Scope.Scope, scope))
  )
  const run = <A, E>(effect: Effect.Effect<A, E, Board | Scope.Scope | Launches | Rex | Leases>) =>
    runtime.runPromise(effect.pipe(Effect.provideService(Scope.Scope, scope)))
  return {
    watcher,
    launches,
    run,
    calls,
    /** What the watcher reads on start: the open tasks, and so the worker panes. */
    start: () => run(watcher.start(channel)),
    state,
    renews,
    logs,
    tend: (now = noon, listed?: ReadonlyArray<ThreadSummary>) => run(watcher.tend(now, listed)),
    open: () => run(watcher.openTasks),
    status: (status: string, at: number, id = "") => {
      const record = { state: status, updated_at: new Date(at).toISOString() }
      return run(
        watcher.onRex(
          rexEvent({
            type: "session_event",
            payload: {
              event: {
                type: "block_event",
                payload: {
                  block_id: pane,
                  name: "program_status_changed",
                  payload: { id, record, reason: "report" }
                }
              }
            }
          })
        )
      )
    }
  }
}
