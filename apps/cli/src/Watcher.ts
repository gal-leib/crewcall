/**
 * The watcher reports BLOCKED, CRASHED and NO PROFILE in Board threads. It renews live worker leases and releases timed
 * parks. The agents' Stop hooks listen for Board events and deliver the mentions.
 */

import { Rex, type RexError, type RexEvent } from "@orchestration/agents/Rex"
import { Board, type BoardError, Checks, Labels as Label } from "@orchestration/core"
import type { ThreadSummary, WakeEvent } from "@orchestration/core/Domain"
import type { State } from "@orchestration/core/State"
import type { Launch } from "@orchestration/core/state/Launches"
import { Clock, DateTime, type Duration, Effect, Option, type PlatformError, Stream } from "effect"
import * as PaneWatch from "./watcher/PaneWatch.ts"
import * as Roots from "./watcher/Roots.ts"
import { rootOfMessage } from "./watcher/Roots.ts"
import * as Told from "./watcher/Told.ts"

export type { Root } from "./watcher/Roots.ts"
export { type CheckStore, Said } from "./watcher/Told.ts"

export type Credentials = Pick<State["Service"]["launches"], "token" | "retireWorkerToken">

export interface WatcherOptions {
  readonly credentials: Option.Option<Credentials>
  readonly boardUrl: Option.Option<string>
  readonly hasCopy: (worker: typeof Launch.cases.worker.Type) => Effect.Effect<boolean, PlatformError.PlatformError>
  /** A log line: the words, space separated, after the time. */
  readonly log: (...words: ReadonlyArray<string | number | undefined>) => void
  /** Check for writes with no profile and run timed park release: on unless false. */
  readonly checks?: boolean
  /** How often to renew leases and release timed parks (a minute). */
  readonly sweep?: Duration.Input
  /** Where BLOCKED deduplication survives a restart. */
  readonly state?: Told.CheckStore
  /** The lease a live worker's claim is renewed to (`WATCH_LEASE`); it is renewed once a third of it has passed. */
  readonly lease?: Duration.Input
  /** Run by each sweep (so only with `checks` on) on the open tasks it read: Release.ts's parks with a time, and LimitAlert.ts. */
  readonly onSweep?: (open: ReadonlyArray<ThreadSummary>, now: number) => Effect.Effect<void>
}

const timestamp = () => new Date().toTimeString().slice(0, 8)

/** The watcher's own log lines: `HH:MM:SS WORD …` on stdout. */
export const printLog: WatcherOptions["log"] = (...words) => {
  process.stdout.write(
    `${[timestamp(), ...words.map((word) => (word === undefined ? "None" : String(word)))].join(" ")}\n`
  )
}

/**
 * The watcher's state and handlers. `onBoard` and `onRex` take one event each, in order; `start` rebuilds the
 * caches.
 */
export const make = Effect.fnUntraced(function* (options: WatcherOptions) {
  const checks = options.checks ?? true
  const index = yield* Roots.make(options)
  const { roots, workers, note, root, leadOf, openTasks, start } = index
  const told = yield* Told.make(options, index)
  const watch = yield* PaneWatch.make(options, index, told)
  const { onRex, tend } = watch
  const board = yield* Board
  const judge = Effect.fnUntraced(function* (event: WakeEvent) {
    const message = event.message
    if (!checks || event.type !== "message.posted" || !message || !Checks.isOwnerWrite(message)) return
    const finding = Checks.ownerWrite(message)
    yield* told.alert(finding.key, finding.detail)
  })

  const sweep = Effect.fnUntraced(function* (now: number, open: ReadonlyArray<ThreadSummary>) {
    if (!checks) return
    if (options.onSweep !== undefined) yield* options.onSweep(open, now)
    const notes = yield* board.stateNotes(index.channel())
    for (const stateNote of notes) note(rootOfMessage(stateNote))
  })

  /** One Board event on a thread with a wake= label: it refreshes the caches and is judged by the checks. */
  const onBoard = Effect.fnUntraced(function* (event: WakeEvent) {
    const message = event.message
    if (!message) return
    if (!message.re) note(rootOfMessage(message)) // a root's own events carry it fresh
    yield* root(message.re ?? message.id)
    yield* judge(event)
  })

  /**
   * An event from the tail of every event: a post in a thread with no wake= label, which the wake= tail never sees.
   * In a lead's channel it is judged as `onBoard` judges posts.
   */
  const onAny = Effect.fnUntraced(function* (event: WakeEvent) {
    const message = event.message
    if (!checks || event.type !== "message.posted" || !message) return
    if (message.re === null) note(rootOfMessage(message))
    const thread = yield* root(message.re ?? message.id)
    if (Label.wake(thread.labels) === undefined && leadOf(thread) !== undefined) yield* judge(event)
  })

  return {
    note,
    onBoard,
    onAny,
    onRex,
    sweep,
    tend,
    openTasks,
    start,
    roots,
    workers
  }
})

export type Watcher = Effect.Success<ReturnType<typeof make>>

/** Runs the watcher until the Board's feed or Rex's ends: the service restarts it. */
export const run = Effect.fnUntraced(function* (
  options: WatcherOptions & {
    readonly channel?: string
    /** Runs once the watcher has its place in the Board's feed: what it starts then (the PR follower) is seen. */
    readonly started?: Effect.Effect<void>
  }
) {
  const board = yield* Board
  const rex = yield* Rex
  // Keep when Rex was heard, including when the watcher holds events while rebuilding its caches.
  const rexEvents = yield* rex.events.pipe(
    Stream.mapEffect((event) => Effect.map(DateTime.now, (received) => ({ event, received }))),
    Stream.toQueue({ capacity: "unbounded" })
  )
  yield* Effect.yieldNow
  const head = yield* board.head
  const watcher = yield* make(options)
  yield* watcher.start(options.channel)
  if (options.started !== undefined) yield* options.started
  options.log("START", options.channel ?? "*", "workers", watcher.workers.size)
  const guarded = <E>(handle: Effect.Effect<void, E>) =>
    handle.pipe(Effect.catchCause((cause) => Effect.sync(() => options.log("ERROR", String(cause)))))
  const fromBoard = board
    .tail({ label: ["wake"], ...(options.channel === undefined ? {} : { channel: options.channel }) }, head)
    .pipe(Stream.map((event) => ({ _tag: "Board" as const, event })))
  const fromRex = Stream.fromQueue(rexEvents).pipe(Stream.map((found) => ({ _tag: "Rex" as const, ...found })))
  const checks = options.checks ?? true
  // Every event from the head, for posts in threads the wake= tail does not take.
  const fromAny = board
    .tail(options.channel === undefined ? {} : { channel: options.channel }, head)
    .pipe(Stream.map((event) => ({ _tag: "Any" as const, event })))
  // Use the same open-task snapshot for timed releases and lease renewal.
  const ticks = Stream.tick(options.sweep ?? "1 minute").pipe(Stream.map(() => ({ _tag: "Sweep" as const })))
  type Item =
    | { readonly _tag: "Board" | "Any"; readonly event: WakeEvent }
    | { readonly _tag: "Rex"; readonly event: RexEvent; readonly received: DateTime.Utc }
    | { readonly _tag: "Sweep" }
  const streams: Array<Stream.Stream<Item, BoardError | RexError>> = checks
    ? [fromBoard, fromRex, fromAny, ticks]
    : [fromBoard, fromRex, ticks]
  const ended = yield* Stream.mergeAll(streams, { concurrency: "unbounded" }).pipe(
    Stream.runForEach((item) =>
      guarded(
        item._tag === "Board"
          ? watcher.onBoard(item.event)
          : item._tag === "Rex"
            ? watcher.onRex(item.event, Option.some(item.received))
            : item._tag === "Any"
              ? watcher.onAny(item.event)
              : // One read of the open tasks for both: a failed sweep does not skip the leases.
                Effect.all([watcher.openTasks, Clock.currentTimeMillis]).pipe(
                  Effect.flatMap(([open, now]) =>
                    guarded(watcher.sweep(now, open)).pipe(Effect.andThen(watcher.tend(now, open)))
                  )
                )
      )
    ),
    Effect.exit
  )
  options.log("EXIT", ended._tag === "Success" ? "a stream ended" : String(ended.cause))
  return 1
})
