/**
 * Parks with a time: the watcher's sweep lifts a parked task's hold once the `until` of its lead's newest `park@1`
 * (the lead's `park` with `until`) has passed. The unblock itself wakes the lead, and the worker of a paused task.
 *
 * - Only a park that still stands (`Park.movedOnSince`), so a time is released once, and a lead who blocks the task
 *   again by hand is not undone.
 * - The last read and the unblock share the task lock with park and ask. Direct Board writes can still
 *   replace a hold between the two.
 * - Never one that waits on the director (`ask=owner`), and never one parked on words alone or on tasks (`after`: the Board's
 *   own `needs` lets it go).
 * - Nothing is kept: a release the Board refused is still due on the next sweep.
 */
import { type Launches, Lease } from "@orchestration/agents/Launches"
import type { LeadBoard } from "@orchestration/agents/LeadBoard"
import { type Board, type BoardError, Labels as Label, Park, Today } from "@orchestration/core"
import type { Message, Thread, ThreadSummary } from "@orchestration/core/Domain"
import { isBoardId } from "@orchestration/core/Ids"
import { Effect, Option } from "effect"
import type { WatcherOptions } from "./Watcher.ts"

/** The open tasks that may be due, as the task list shows them. */
export const candidates = (open: ReadonlyArray<ThreadSummary>): ReadonlyArray<ThreadSummary> =>
  open.filter(
    ({ message }) =>
      !message.deleted &&
      message.task?.state === "blocked" &&
      Today.isParked(message) &&
      !Label.isAskOwner(message.labels)
  )

/** The lead's newest park in `thread`, when it has a time. */
export const timedPark = (thread: Thread) =>
  Option.fromNullOr(Today.latestPark(thread)).pipe(
    Option.flatMap(({ message, park }) =>
      Option.map(Option.fromUndefinedOr(park.until), (until) => ({ id: message.id, until }))
    )
  )
type TimedPark = Option.Option.Value<ReturnType<typeof timedPark>>

/** The writes a release makes: a `LeadBoard` as the watcher's profile has them. */
export type Writes = Pick<LeadBoard["Service"], "label" | "unblock">

/**
 * The release a sweep runs on the open tasks it read, at `now`: each candidate's timed park is read again only when
 * its summary changes. A task the Board refuses is logged, and the others go on.
 */
export const make = (
  board: Pick<Board["Service"], "thread" | "poll">,
  writes: Writes,
  log: WatcherOptions["log"],
  startLock: Option.Option<Launches["Service"]["startLock"]> = Option.none()
) => {
  // Each candidate's timed park as of its summary's stamp: none too once the task moved on from it.
  const parks = new Map<string, { readonly stamp: string; readonly park: Option.Option<TimedPark> }>()

  const guard = (what: string, id: string, effect: Effect.Effect<void, BoardError>) => {
    const failed = (why: string) => Effect.sync(() => log("ERROR", `${what} #${id}: ${why}`))
    return effect.pipe(
      Effect.catchTag("BoardError", (error) => failed(error.message)),
      Effect.catchDefect((defect) => failed(`unexpected: ${String(defect)}`))
    )
  }

  /** Takes the task's lock until the scope closes: false while a lead's step has it. */
  const locked = (id: string) => {
    if (Option.isNone(startLock)) return Effect.succeed(true)
    if (!isBoardId(id)) return Effect.succeed(false)
    return startLock.value(id, "try").pipe(
      Effect.match({
        onSuccess: Lease.guards.Taken,
        onFailure: (error) => {
          log("ERROR", `lock #${id}: ${error.message}`)
          return false
        }
      })
    )
  }

  /** Takes `later` off a worked task given back to its worker. */
  const clearLater = (message: Message, state: "ready" | "claimed") =>
    Today.previouslyClaimed(message) && Label.isLater(message.labels)
      ? guard("clear later", message.id, writes.label(message.id, Today.clearLater(message, state)))
      : Effect.void

  const consider = Effect.fnUntraced(function* ({ message, last, replies }: ThreadSummary, now: number) {
    const { id, version } = message
    const stamp = `${version ?? ""} ${last?.id ?? ""} ${replies}`
    let entry = parks.get(id)
    if (entry?.stamp !== stamp) {
      const thread = yield* board.thread(id)
      entry = { stamp, park: timedPark(thread) }
      parks.set(id, entry)
    }
    const due = Option.filter(entry.park, ({ until }) => Today.untilTime(until) <= now)
    if (Option.isNone(due)) return
    const movedOn = yield* Park.movedOnSince(board, message, due.value.id)
    if (movedOn) {
      parks.set(id, { stamp, park: Option.none() })
      return
    }
    const taken = yield* locked(id)
    if (!taken) return
    // The task right before the unblock: any change since it was found due leaves its hold alone. An edited or newer
    // park does not change the root's version.
    const latest = yield* board.thread(id)
    if (latest.message.version !== version || !Option.contains(timedPark(latest), due.value)) {
      log("SKIP", id, "it changed since it was found due")
      return
    }
    yield* writes.unblock(id)
    log("RELEASE", id, due.value.until)
    // Before the next sweep's: a woken lead can resume the worker only once `later` is off.
    yield* clearLater(message, "ready")
  }, Effect.scoped)

  return Effect.fnUntraced(function* (open: ReadonlyArray<ThreadSummary>, now: number) {
    const parked = candidates(open)
    const listed = new Set(parked.map(({ message }) => message.id))
    for (const id of parks.keys()) if (!listed.has(id)) parks.delete(id)
    // Whoever released it: a met need gives a task back between sweeps too.
    yield* Effect.forEach(
      open,
      ({ message }) => {
        const state = message.task?.state
        return state === "ready" || state === "claimed" ? clearLater(message, state) : Effect.void
      },
      { discard: true, concurrency: 4 }
    )
    yield* Effect.forEach(parked, (summary) => guard("release", summary.message.id, consider(summary, now)), {
      discard: true,
      concurrency: 4
    })
  })
}
