/**
 * The launches as a service, from the state database (`State`'s `launches`): which pane is whose (`record`: the
 * watcher and `LeadSteps` read it), and one start of a task at a time (`startLock`: lead.sh land's and the Board app's).
 */
import { randomUUID } from "node:crypto"
import type { BoardId } from "@orchestration/core/Ids"
import type { Pane } from "@orchestration/core/LaunchRecord"
import { bootId, isRunning, pidNamespace, startedAt } from "@orchestration/core/Proc"
import { State } from "@orchestration/core/State"
import { type Launch, Start } from "@orchestration/core/state/Launches"
import { Context, DateTime, Duration, Effect, Layer, Option, Schedule, Schema, type Scope } from "effect"
import type { SchemaError } from "effect/Schema"
import type { SqlError } from "effect/sql"

/** A start's lease: taken, or still held by another start once the longest wait is over. */
export const Lease = Schema.TaggedUnion({ Taken: {}, Held: {} })
export type Lease = typeof Lease.Type

/** How long a start waits for another: a launch is stopped at 2 minutes. */
const longest = Duration.minutes(3)
/** How long a start holds at most: well past any start's own limits, so only a stuck one is taken over. */
const stuck = Duration.minutes(10)

/**
 * Whether a start's holder may still be starting: no longer than its process runs when this process can tell (the
 * same PID namespace, and a start time it read), and never past `stuck`. A waiter gives up first (`longest`), so a
 * slow start is never taken over while it runs.
 */
export const holding = (now: DateTime.Utc) => (held: Start) =>
  Duration.isLessThan(DateTime.distance(held.at, now), stuck) &&
  (held.ns !== pidNamespace() ||
    Option.match(held.started, {
      onNone: () => true,
      onSome: (started) => isRunning({ pid: held.pid, started, boot: held.boot })
    }))

export class Launches extends Context.Service<
  Launches,
  {
    /** The launch of the pane a `pane=` label names (`Labels.paneOf`): none for no pane, or one no launch opened. */
    readonly openForTask: State["Service"]["launches"]["openForTask"]
    record(pane: Option.Option<Pane>): Effect.Effect<Option.Option<Launch>, SqlError.SqlError | SchemaError>
    /**
     * One start of `task` at a time, across processes (lead.sh land's and the Board app's) and within one (two calls in
     * the app): its `starts` row, taken in one write transaction unless a start that may still be starting has it
     * (`holding`), so one a dead process left is taken over. Tried every 200 ms, never waiting in the call, so the
     * app's event loop goes on meanwhile, and each try alone uninterruptible; `Held` when it was not had within 3
     * minutes. Held until the scope closes; one a stuck start holds is taken over after 10 minutes.
     */
    readonly startLock: (
      task: BoardId,
      mode?: "try"
    ) => Effect.Effect<Lease, SqlError.SqlError | SchemaError, Scope.Scope>
  }
>()("@orchestration/agents/Launches") {
  static readonly layer = Layer.effect(
    Launches,
    Effect.gen(function* () {
      const { launches } = yield* State

      const startLock = (task: BoardId, mode?: "try") => {
        const holder = randomUUID()
        const tryOnce = Effect.gen(function* () {
          const now = yield* DateTime.now
          const start = Start.make({
            task,
            holder,
            pid: process.pid,
            started: Option.fromUndefinedOr(startedAt(process.pid)),
            boot: bootId(),
            ns: pidNamespace(),
            at: now
          })
          const taken = yield* launches.takeStart(start, holding(now))
          return taken ? Lease.cases.Taken.make({}) : Lease.cases.Held.make({})
        })
        const acquire = Effect.acquireRelease(
          tryOnce,
          Effect.fnUntraced(function* (lease) {
            if (Lease.guards.Taken(lease)) yield* Effect.ignore(launches.releaseStart(task, holder))
          })
        )
        // A timed sweep leaves a busy task to the next sweep instead of delaying other tasks.
        if (mode === "try") return acquire
        return acquire.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("200 millis").pipe(Schedule.upTo({ duration: longest })),
            while: Lease.guards.Held
          })
        )
      }

      return Launches.of({ openForTask: launches.openForTask, record: launches.ofLabelled, startLock })
    })
  )
}
