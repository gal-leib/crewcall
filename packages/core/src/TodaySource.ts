/**
 * What the app shows, from the live Board or from sample fixtures: Today (a
 * one-off read, and a stream that reads again whenever the Board changes), a
 * project's page and a task's page.
 */
import { Array, Config, Context, DateTime, Duration, Effect, Layer, Option, Schedule, Stream } from "effect"
import * as Action from "./Action.ts"
import * as Actions from "./Actions.ts"
import * as AskHistory from "./AskHistory.ts"
import { Board, threadEventLimit } from "./Board.ts"
import { BoardError, type FileError } from "./BoardError.ts"
import type { BoardEvent, ChangeEvent, Message, Thread, ThreadSummary } from "./Domain.ts"
import * as Jira from "./Jira.ts"
import * as Labels from "./Labels.ts"
import type * as Owner from "./Owner.ts"
import {
  NotFound,
  partCounts,
  type ProjectPage,
  requestOf,
  requestRef,
  summaryOf,
  type TaskPage,
  taskPage,
  withRequests,
  work
} from "./Pages.ts"
import * as Park from "./Park.ts"
import * as Pr from "./Pr.ts"
import { State } from "./State.ts"
import { Launch, openWorkers } from "./state/Launches.ts"
import { boardWeek, dayBefore, type Week } from "./Time.ts"
import * as Today from "./Today.ts"

const nowIso = Effect.map(DateTime.now, DateTime.formatIso)

/** How many completed tasks, and failed ones on a project's page, are read: the most recently active. */
const recentSettled = 50

// --- When tasks changed ----------------------------------------------------

/** A task's times from its thread's events, oldest first: when it last blocked, was claimed (at the latest, before these), and completed. */
export const timesOf = (events: ReadonlyArray<BoardEvent>): Today.TaskTimes => {
  let waitingSince: string | null = null
  let completedAt: string | null = null
  let claimedAt = events[0]?.createdAt ?? null
  for (const event of events) {
    if (event.type === "task.blocked") waitingSince = event.createdAt
    else if (event.type === "task.completed") completedAt = event.createdAt
    else if (event.type === "task.reopened") completedAt = null
    else if (event.type === "task.claimed") claimedAt = event.createdAt
  }
  return { waitingSince, completedAt, claimedAt }
}

/**
 * Task times already read, by task and the root's version: a task's events
 * are read again only after it changed. One per live source.
 */
export type TimesCache = Map<string, { readonly version: number; readonly times: Today.TaskTimes }>

const readTimes = Effect.fnUntraced(function* (roots: ReadonlyArray<Message>, cache?: TimesCache) {
  const board = yield* Board
  const entries = yield* Effect.forEach(
    roots,
    (root) => {
      const hit = cache?.get(root.id)
      if (hit !== undefined && hit.version === root.version) return Effect.succeed([root.id, hit.times] as const)
      return board.threadEvents(root.id).pipe(
        Effect.flatMap((events) =>
          AskHistory.times(board, root, events).pipe(Effect.map((times) => ({ ...timesOf(events), ...times })))
        ),
        Effect.tap((times) =>
          Effect.sync(() => {
            if (cache !== undefined && root.version !== undefined) cache.set(root.id, { version: root.version, times })
          })
        ),
        Effect.map((times) => [root.id, times] as const)
      )
    },
    { concurrency: 8 }
  )
  return new Map(entries)
})

/** The tasks that serve a request (`part=`). */
const readParts = (board: Board["Service"], id: string) => board.tasks({ label: { [Labels.part]: id }, state: "all" })

/** What a request is built from beside its own thread: its parts, each read whole, and what is known of them. */
const readRequest = Effect.fnUntraced(function* (
  whole: Thread,
  parts: ReadonlyArray<ThreadSummary>,
  owner: string,
  { cache, parkCache = new Map() }: LoadOptions
) {
  const board = yield* Board
  const tasks = [summaryOf(whole), ...parts]
  const [threads, parks, times] = yield* Effect.all(
    [
      Effect.forEach(parts, ({ message }) => board.thread(message.id), { concurrency: 8 }),
      readParks(tasks, parkCache),
      readTimes(
        tasks.map(({ message }) => message),
        cache
      )
    ],
    { concurrency: "unbounded" }
  )
  return { threads, now: yield* nowIso, owner, times, parks }
})

/** The lines of these requests, by their IDs and their parts'. One the Board does not give is left out: its parts stand alone. */
const readLines = Effect.fnUntraced(function* (ids: Iterable<string>, owner: string, options: LoadOptions) {
  const board = yield* Board
  const readLine = Effect.fnUntraced(function* (id: string) {
    const [whole, parts] = yield* Effect.all([board.thread(id), readParts(board, id)], { concurrency: "unbounded" })
    const read = yield* readRequest(whole, parts, owner, options)
    const line = { ...requestRef(whole.message, owner), parts: partCounts(requestOf(whole, read.threads, read)) }
    // The page lists the parts that name the thread's root. One that names a reply stands alone.
    const listed = id === whole.message.id ? parts.map(({ message }) => message.id) : []
    return [id, ...listed].map((of) => [of, line] as const)
  }, Effect.option)
  const lines = yield* Effect.forEach(ids, (id) => readLine(id), { concurrency: 8 })
  return new Map(Array.getSomes(lines).flat())
})

/** The PRs the tasks name (`pr=`), whose PR threads the pages read. */
const prKeys = (tasks: ReadonlyArray<ThreadSummary>) =>
  tasks.flatMap((thread) => Pr.refsOf(thread.message.labels).prs.map((ref) => ref.key))

export interface LoadOptions {
  /** Only this project's asks, notes and answers. */
  readonly channel?: string
  readonly cache?: TimesCache
  readonly parkCache?: ParkCache
  /** Channels Today leaves out (a test fixture's): their own pages still open. */
  readonly hidden?: ReadonlySet<string>
  /** The Board's week (`BOARD_TIME_ZONE`, `BOARD_WEEKEND`), whose working days a quiet PR's wait counts. */
  readonly week?: Week
}

// Reuse only at the same cursor or after applying feed changes. Failed reads are retried.
const readyCache = () => ({
  completed: new Set<string>(),
  starts: new Map<string, { version: string; pending: Option.Option<Thread> }>()
})

/**
 * Reads what Today shows: open tasks, recently settled asks for the director, state
 * notes, the whole threads of the director's asks and of what they answered from the app
 * today (their replies that mention a lead), and when each ask began waiting
 * or completed. With it, the status of each PR the open tasks name (a Project
 * page's rail shows them too).
 */
const readToday = Effect.fn("loadToday")(function* (options: LoadOptions = {}, ready = readyCache()) {
  const board = yield* Board
  const now = yield* nowIso
  const dayAgo = dayBefore(now)
  const inChannel = options.channel === undefined ? {} : { channel: options.channel }
  const [me, allOpen, allSettled, allNotes, closedNotes] = yield* Effect.all(
    [
      board.me,
      board.tasks({ state: "open", ...inChannel }),
      board.tasks({ state: "completed", latest: recentSettled, ...inChannel }),
      board.stateNotes(options.channel),
      board.stateNotes(options.channel, "closed-project")
    ],
    { concurrency: "unbounded" }
  )
  // A channel with a current note is open, whatever older closed notes it has.
  const current = Today.currentNotes(allNotes)
  const closed = [...Today.currentNotes(closedNotes, "closed-project")].filter(
    ([channel]) => !current.has(channel) && !(options.hidden?.has(channel) ?? false)
  )
  const isClosed = (channel: string) => closed.some(([name]) => name === channel)
  const shown = (channel: string) =>
    options.channel === undefined
      ? !(options.hidden?.has(channel) ?? false) && !isClosed(channel)
      : channel === options.channel
  // A usage-limit alert is filed in one project but stops leads of others: it stays whichever is closed.
  const isAlert = ({ message }: ThreadSummary) => Option.isSome(Labels.limitOf(message.labels))
  const open = allOpen.filter(
    (thread) => shown(thread.message.channel) || (isAlert(thread) && isClosed(thread.message.channel))
  )
  const settled = allSettled.filter((thread) => shown(thread.message.channel))
  const notes = allNotes.filter((note) => shown(note.channel))
  const acted = yield* board.threadsBy(me.principal, `@[${me.principal}+`, dayAgo)
  const owner = Today.needsOwner(open).filter((ask) => ask.waitingOn === "owner")
  const asked = new Set(owner.map((ask) => ask.id))
  const actedOn = new Set(acted.map(({ message }) => message.id))
  // The tasks others are parts of (`part=`): the parts are the work, so none of these waits to be started.
  const partOf = (tasks: ReadonlyArray<ThreadSummary>) =>
    new Set(Array.getSomes(tasks.map(({ message }) => Labels.partOf(message.labels))))
  const split = partOf([...open, ...settled])
  // The threads Today reads whole, by their roots: their open asks, and the open tasks they acted on in the last day.
  const roots = new Map(
    open
      .filter(({ message: { id } }) => asked.has(id) || (actedOn.has(id) && !split.has(id)))
      .map(({ message }) => [message.id, message])
  )
  // Parked overrides are possible on Task, but only Board-ready work belongs in the shortcut.
  const projects = Today.currentNotes(notes)
  const candidates = open.filter(
    ({ message }) =>
      projects.has(message.channel) &&
      message.task?.state === "ready" &&
      !split.has(message.id) &&
      Option.isNone(Today.startBlock(message))
  )
  const candidateIds = new Set(candidates.map((t) => t.message.id))
  for (const id of ready.starts.keys()) if (!candidateIds.has(id)) ready.starts.delete(id)
  const needed = new Set(candidates.flatMap(({ message }) => message.task?.needs ?? []))
  for (const id of ready.completed) if (!needed.has(id)) ready.completed.delete(id)
  const needs = [...needed].filter((id) => !ready.completed.has(id))
  const [answers, times, statuses, unfinished, requests, working] = yield* Effect.all(
    [
      Effect.forEach(roots.keys(), (id) => board.thread(id), { concurrency: 8 }),
      // When each began waiting or completed, and whether it was asked again.
      readTimes(
        [...roots.values(), ...settled.filter((t) => !roots.has(t.message.id)).map((t) => t.message)],
        options.cache
      ),
      board.prStatuses(prKeys(open)),
      Actions.openNeeds(board, needs),
      readLines(partOf(open), me.principal, options),
      // For what each worker says it is doing, which Today can do without and a project's page does not show.
      Effect.forEach(
        open.filter(({ message: { id, task } }) => !options.channel && task?.state === "claimed" && !roots.has(id)),
        // Its latest claim is in its events, which only a task claimed again needs.
        ({ message }) =>
          board.thread(message.id).pipe(
            Effect.zip(readTimes((message.task?.epoch ?? 0) > 1 ? [message] : [], options.cache), {
              concurrent: true
            }),
            Effect.option
          ),
        { concurrency: 8 }
      )
    ],
    { concurrency: "unbounded" }
  )
  for (const id of needs) if (!unfinished.includes(id)) ready.completed.add(id)
  // A Start can still be pending beyond Today's one-day answer window.
  const known = new Map(answers.map((thread) => [thread.message.id, thread]))
  const readyIds = new Set<string>()
  yield* Effect.forEach(
    candidates,
    Effect.fnUntraced(function* (summary) {
      const { message, replies } = summary
      const id = message.id
      if (replies) {
        const version = threadVersion(summary)
        let entry = ready.starts.get(id)
        if (entry?.version !== version || known.has(id)) {
          const whole = yield* Option.match(Option.fromUndefinedOr(known.get(id)), {
            onSome: Effect.succeedSome,
            onNone: () => Effect.option(board.thread(id))
          })
          if (Option.isNone(whole) || whole.value.message.version !== message.version) return
          entry = {
            version,
            pending: Option.filter(whole, (thread) => Option.isSome(Today.pendingStart(thread, me.principal)))
          }
          ready.starts.set(id, entry)
        }
        if (Option.isSome(entry.pending)) {
          if (!roots.has(id)) answers.push(entry.pending.value)
          return
        }
      }
      const blocked = message.task?.needs.filter((need) => !ready.completed.has(need))
      if (Option.isNone(Today.startBlock(message, blocked))) readyIds.add(id)
    }),
    { concurrency: 8, discard: true }
  )
  // Today as of `at` from these reads: the watch's clock remakes it without reading the Board again.
  const questions = Today.needsOwner(allOpen.filter((thread) => !isAlert(thread))).filter(
    (ask) => ask.waitingOn === "owner"
  )
  const at = (at: string): Today.Today => ({
    ...Today.make({
      now: at,
      open,
      readyIds,
      settled,
      notes,
      threads: [...answers, ...Array.getSomes(working).map(([thread]) => thread)],
      owner: me.principal,
      times: new Map([...times, ...Array.getSomes(working).flatMap(([, claimed]) => [...claimed])]),
      statuses,
      requests,
      week: options.week
    }),
    closed: closed.map(([channel, note]) => ({
      channel,
      questions: questions.filter((q) => q.channel === channel).length,
      shown: Today.shownNote(note)
    }))
  })
  return { today: at(now), statuses, at, open, settled, times, requests }
})

export const loadToday = (options: LoadOptions = {}) => Effect.map(readToday(options), ({ today }) => today)

// Events that can change what Today shows. Lease renewals, reactions and
// sync bookkeeping, which busy workers make all the time, do not.
const changesToday = (event: BoardEvent) =>
  event.type === "message.posted" ||
  event.type === "message.edited" ||
  event.type === "message.deleted" ||
  event.type === "message.labeled" ||
  event.type === "labels.changed" ||
  (event.type.startsWith("task.") && event.type !== "task.renewed")

type ReadySnapshot = { readonly cursor: string; readonly cache: ReturnType<typeof readyCache> }
const snapshot = (cursor: string, cache: ReturnType<typeof readyCache>): ReadySnapshot => ({
  cursor,
  cache: { completed: new Set(cache.completed), starts: new Map(cache.starts) }
})

/**
 * Today now, then again after Board changes: at most once per `window`
 * (1 second by default) while they keep coming, so a busy Board neither
 * starves the page nor reads it on every event. The feed starts from the
 * head as it was before the first read, so a change during that read is not
 * missed.
 */
export const watchToday = ({
  window,
  tick,
  revision,
  publish,
  ...options
}: LoadOptions & {
  readonly revision?: () => number
  readonly publish?: (snapshot: ReadySnapshot) => void
  readonly window?: Duration.Input
  /** How often Today is read again with no Board change, so what a lead owes reaches 15 and 30 minutes (1 minute). */
  readonly tick?: Duration.Input
} = {}) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const board = yield* Board
      const ready = readyCache()
      const load = readToday(options, ready)
      const head = yield* board.head
      let seen = revision?.()
      let last = yield* load
      publish?.(snapshot(head, ready))
      const changes = Stream.merge(
        board.events({ after: head, endOnRetry: true }).pipe(Stream.filter(changesToday), Stream.map(Option.some)),
        // A quiet tick normally remakes Today from the last read.
        Stream.tick(tick ?? "1 minute").pipe(
          Stream.drop(1),
          Stream.map(() => Option.none<ChangeEvent>())
        ),
        // The feed's end is the stream's: the clock alone does not keep it going.
        { haltStrategy: "left" }
      ).pipe(
        Stream.groupedWithin(1_000, window ?? Duration.seconds(1)),
        Stream.mapEffect((batch) => {
          const events = Array.getSomes(batch)
          const current = revision?.()
          if (seen !== current) {
            // A foreground read can see edits whose events have not reached this batch.
            seen = current
            ready.completed.clear()
            ready.starts.clear()
          } else if (events.length === 0)
            return Effect.map(nowIso, (at) => ({ ...last.at(at), readAt: last.today.generatedAt }))
          // Editing an older reply can leave the root and latest reply versions unchanged.
          for (const event of events) {
            if (event.type.startsWith("task.") || event.type === "message.deleted" || event.type === "message.edited") {
              if (event.message) ready.completed.delete(event.message.id)
              else ready.completed.clear()
            }
            if (event.type !== "message.edited" && event.type !== "message.deleted") continue
            const message = Option.fromNullishOr(event.message)
            if (Option.isNone(message)) {
              ready.starts.clear()
            } else ready.starts.delete(message.value.re ?? message.value.id)
          }
          return Effect.map(load, (read) => {
            last = read
            const latest = Array.last(events)
            if (Option.isSome(latest)) publish?.(snapshot(latest.value.cursor, ready))
            return read.today
          })
        })
      )
      return Stream.concat(Stream.make(last.today), changes)
    })
  )

// --- The pages -------------------------------------------------------------

/** Each parked task's current park@1, kept while the task stands as when it was read. */
type ParkCache = Map<string, { readonly version: string; readonly park: Owner.Park | null }>

// Older reply edits invalidate the ready cache through the feed.
const threadVersion = (thread: ThreadSummary) =>
  `${thread.message.version ?? "?"}:${thread.replies}:${thread.last?.id ?? ""}`

/**
 * The current park@1 of each parked task, which orders Later: read from its thread, or from `cache` while nothing
 * changed. A task whose thread the Board does not answer is left out (it is ordered as parked the old way), so one
 * read cannot fail the page.
 */
const readParks = Effect.fnUntraced(function* (tasks: ReadonlyArray<ThreadSummary>, cache: ParkCache) {
  const board = yield* Board
  const read = yield* Effect.forEach(
    tasks.filter((task) => Today.isParked(task.message)),
    (task) => {
      const id = task.message.id
      const version = threadVersion(task)
      const kept = cache.get(id)
      if (kept?.version === version) return Effect.succeed([id, kept.park] as const)
      return board.thread(id).pipe(
        Effect.flatMap((thread) => Park.current(board, thread)),
        Effect.map((at) => at?.park ?? null),
        Effect.tap((park) => Effect.sync(() => cache.set(id, { version, park }))),
        Effect.map((park) => [id, park] as const),
        Effect.orElseSucceed(() => [id, null] as const)
      )
    },
    { concurrency: 8 }
  )
  return new Map(read.flatMap(([id, park]) => (park === null ? [] : [[id, park] as const])))
})

/** `HIDDEN_CHANNELS=app-test`: channels Today leaves out, comma-separated. */
export const hiddenChannels = Config.String("HIDDEN_CHANNELS").pipe(
  Config.withDefault(""),
  Config.map(
    (names) =>
      new Set(
        names
          .split(",")
          .map((name) => name.trim())
          .filter((name) => name.length > 0)
      )
  )
)

export class PageSource extends Context.Service<
  PageSource,
  {
    readonly today: Effect.Effect<Today.Today, BoardError>
    readonly watchToday: Stream.Stream<Today.Today, BoardError>
    /** A project's page; its rail's changes are those since `since`, a day ago when not given. */
    project(channel: string, since?: string): Effect.Effect<ProjectPage, BoardError | NotFound>
    /** A task's page, by the ID of the task or of any message in its thread. */
    task(id: string): Effect.Effect<TaskPage, BoardError | NotFound>
    /** A file attached to a message on the Board. */
    file(id: string): Effect.Effect<{ readonly bytes: Uint8Array; readonly type: string }, FileError>
  }
>()("@orchestration/core/PageSource") {
  /**
   * Pages from the live Board, read on each request. Every page open at once
   * shares one Board feed and one Today stream.
   */
  static readonly live = Layer.effect(
    PageSource,
    Effect.gen(function* () {
      const board = yield* Board
      const { launches } = yield* State
      const boardUrl = yield* Config.option(Config.String("BOARD_URL"))
      const cache: TimesCache = new Map()
      const parkCache: ParkCache = new Map()
      const earlier = new Map<string, AskHistory.Earlier>()
      const provide = Effect.provideService(Board, board)
      const hidden = yield* hiddenChannels
      const week = yield* boardWeek
      const { zone } = week
      const jiraSite = yield* Jira.site

      // The Board restarting, or its feed ending, must not end Today for the open pages: the feed is taken again (a
      // fresh Today first, then its changes), 2 s after a failure, doubling to 10 s while the Board stays down.
      // A Board that answers but drops its feed at once stays at every 2 s: each fresh Today starts the delays over.
      // Replace the replay slot before retrying. A new tab can subscribe while the Board is down.
      let connected = Option.none<Today.Today>()
      let feed = Option.none<ReadySnapshot>()
      // Returning tabs reject ticks based on a read older than their GET. Catch all
      // of them up on the next tick unless an event has already done so.
      let foregroundReads = 0
      const shared = yield* watchToday({
        revision: () => foregroundReads,
        cache,
        parkCache,
        hidden,
        week,
        publish: (current) => {
          feed = Option.some(current)
        }
      }).pipe(
        Stream.concat(Stream.fail(new BoardError({ operation: "events", message: "the Board's feed ended" }))),
        Stream.tapError((error) => Effect.logWarning(`Today's Board feed lost (${error.message}); taking it again`)),
        Stream.tap((today) =>
          Effect.sync(() => {
            connected = Option.some(today)
          })
        ),
        Stream.catch((error) => {
          const previous = connected
          connected = Option.none()
          feed = Option.none()
          return Stream.concat(
            Stream.fromIterable(
              Option.toArray(Option.map(previous, (today): Today.Today => ({ ...today, feedLost: true })))
            ),
            Stream.fail(error)
          )
        }),
        Stream.retry(Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced("10 seconds")])),
        Stream.provideService(Board, board),
        Stream.share({ capacity: 16, strategy: "sliding", replay: 1, idleTimeToLive: Duration.seconds(30) })
      )

      // Project reads can race the feed. Only reuse eligibility at exactly the same Board cursor.
      const projectSnapshots = new Map<string, ReadySnapshot>()
      const projectToday = Effect.fnUntraced(function* (channel: string) {
        const cursor = yield* Effect.option(board.head)
        const atCursor = (item: ReadySnapshot) => Option.contains(cursor, item.cursor)
        const prior = Option.filter(feed, (item) => atCursor(item) && !hidden.has(channel)).pipe(
          Option.orElse(() => Option.filter(Option.fromUndefinedOr(projectSnapshots.get(channel)), atCursor))
        )
        const copy = Option.match(prior, {
          onNone: readyCache,
          onSome: (item) => snapshot(item.cursor, item.cache).cache
        })
        const read = yield* provide(readToday({ channel, cache, parkCache, week }, copy))
        if (Option.isSome(cursor) && read.today.projects.length)
          projectSnapshots.set(channel, { cursor: cursor.value, cache: copy })
        return read
      })
      const project = Effect.fn("PageSource.project")(function* (channel: string, since?: string) {
        const [{ today, statuses, open, settled, times, requests }, failed] = yield* Effect.all(
          [projectToday(channel), board.tasks({ channel, state: "failed", latest: recentSettled })],
          { concurrency: "unbounded" }
        )
        const parks = yield* provide(readParks(open, parkCache))
        const running = yield* launches.all.pipe(
          Effect.map((all) =>
            Option.match(boardUrl, { onNone: () => null, onSome: (url) => openWorkers(all, channel, url).length })
          ),
          Effect.tapError((error) => Effect.logWarning(`${channel}: cannot read its launches: ${error.message}`)),
          Effect.orElseSucceed(() => null)
        )
        const found = today.projects.find((p) => p.channel === channel)
        if (!found) return yield* new NotFound({ what: `project ${channel}` })
        const asks = today.asks.filter((ask) => ask.channel === channel && ask.waitingOn === "owner")
        const from = since ?? dayBefore(today.generatedAt)
        return {
          generatedAt: today.generatedAt,
          since: from,
          project: found,
          asks,
          work: withRequests(
            work(
              [...open, ...settled, ...failed],
              today.generatedAt,
              times,
              from,
              Today.pendingAnswers(today),
              statuses,
              parks
            ),
            requests
          ),
          zone,
          quiet: today.quiet,
          closing: { workers: running, tasks: open.length }
        }
      })

      // The thread holds the task: no need to list the Board to find it.
      const task = Effect.fn("PageSource.task")(function* (asked: string) {
        const notFound = new NotFound({ what: `task #${asked}` })
        const thread = board.thread(asked).pipe(
          Effect.catchIf(
            (error) => error.code === "message_not_found",
            () => notFound
          )
        )
        const [me, whole, served] = yield* Effect.all([board.me, thread, readParts(board, asked)], {
          concurrency: "unbounded"
        })
        // The Board answers a reply's ID with the thread it is in.
        const { id } = whole.message
        if (whole.message.task == null && !Action.isOwners(whole.message, me.principal)) return yield* notFound
        const parts = id === asked ? served : yield* readParts(board, id)
        const summary = summaryOf(whole)
        // Its events tell when it began waiting, who claimed it and how it moved: enough of them to reach back. A task
        // the director could start: which of the tasks it needs are still open.
        const needs = whole.message.task?.needs ?? []
        const block = Today.startBlock(whole.message)
        const startable = needs.length > 0 && Today.startOffered(block)
        const [events, openNeeds, statuses, park, request, partOf] = yield* Effect.all(
          [
            board.threadEvents(id),
            startable ? Actions.openNeeds(board, needs) : Effect.succeed([]),
            board.prStatuses(prKeys([summary, ...parts])),
            Today.isParked(whole.message) ? Park.current(board, whole) : Effect.succeed(null),
            parts.length === 0
              ? Effect.succeedNone
              : Effect.asSome(provide(readRequest(whole, parts, me.principal, { cache, parkCache }))),
            Effect.option(
              Effect.flatMap(Effect.fromOption(Labels.partOf(whole.message.labels)), (of) => board.thread(of))
            )
          ],
          { concurrency: "unbounded" }
        )
        const ask = Today.needsOwner([summary], new Map([[id, timesOf(events)]]))[0]
        // The worker the task's pane was launched as, on this Board. The page is drawn when the database cannot say,
        // without it, and that is logged.
        const launch = yield* launches.ofLabelled(Labels.paneOf(whole.message.labels)).pipe(
          Effect.tapError((error) => Effect.logWarning(`task #${id}: cannot read its launch: ${error.message}`)),
          Effect.orElseSucceed(() => Option.none<Launch>())
        )
        const launchedWorker = launch.pipe(
          Option.filter(Launch.guards.worker),
          Option.filter(
            (launch) => launch.task === id && Option.exists(boardUrl, (url) => launch.env.BOARD_URL === url)
          ),
          Option.map(({ profile }) => profile)
        )
        // A full window may have left earlier workers' claims out: read them, going on from the last read.
        const first = Array.head(events)
        const missing = AskHistory.missingRemoval(whole.message, events)
        let history = Option.none<AskHistory.Earlier>()
        if (Option.isSome(first) && events.length === threadEventLimit) {
          history = yield* AskHistory.earlier(board, id, first.value, Option.fromUndefinedOr(earlier.get(id))).pipe(
            Effect.tap((read) => Effect.sync(() => earlier.set(id, read))),
            Effect.asSome,
            Effect.catch((error) => {
              if (missing) return Effect.fail(error)
              return Effect.as(
                Effect.logWarning(`task #${id}: its earlier claims could not be read (${error.message})`),
                Option.none<AskHistory.Earlier>()
              )
            })
          )
        }
        const now = yield* nowIso
        return taskPage(summary, ask, now, {
          request: Option.map(request, (read) => requestOf(whole, read.threads, { ...read, statuses })),
          partOf: Option.map(partOf, ({ message }) => requestRef(message, me.principal)),
          thread: whole,
          owner: me.principal,
          events: missing ? [...Option.toArray(Option.flatMap(history, (read) => read.removal)), ...events] : events,
          earlierMoves: Option.match(history, { onNone: () => [], onSome: (read) => read.moves }),
          launchedWorker,
          openNeeds,
          statuses,
          park: park?.park ?? null,
          zone,
          jiraSite
        })
      })

      const today = Effect.suspend(() => {
        // Invalidate before starting, so a simultaneous feed read cannot reuse stale eligibility.
        foregroundReads++
        return provide(loadToday({ cache, parkCache, hidden, week }))
      })
      return PageSource.of({
        today,
        watchToday: shared,
        project,
        task,
        file: (id) => board.download(id)
      })
    })
  )
}
