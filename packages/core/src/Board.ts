/**
 * Access to the Board, over the typed client in `@vercel/board`.
 *
 * Reads go through a handle narrowed to `read` with the Board's own `can`.
 * The app's writes each get a handle narrowed to the one channel they write
 * in: a reply needs `read` and `post` there, a new thread with a `wake` label
 * also needs `label`, and closing or opening a project needs `label` for its
 * note. Nothing else is ever granted, so the Board refuses any other write (a
 * task's state).
 */
import { type Board as BoardClient, board as makeBoardClient, type EVENTS_LAST_MAX } from "@vercel/board"
import { Array, Context, Duration, Effect, Layer, Option, Predicate, Queue, Schema, Stream } from "effect"
import { BoardError, FileError, type FileFailure } from "./BoardError.ts"
import {
  BoardEvent,
  ChangeEvent,
  Me,
  Message,
  TaskEvent,
  type TaskState,
  Thread,
  ThreadSummary,
  WakeEvent
} from "./Domain.ts"
import type { NoteState } from "./Labels.ts"
import * as Owner from "./Owner.ts"
import * as Pr from "./Pr.ts"
import { compareCursors } from "./Wake.ts"

export { BoardError, FileError, FileFailure } from "./BoardError.ts"

export interface TasksQuery {
  readonly channel?: string
  readonly state?: "open" | "all" | TaskState
  readonly label?: Readonly<Record<string, string>>
  /** Only the `latest` last active tasks (one read), instead of every match. */
  readonly latest?: number
}

/** What a write may carry: the client ID that makes a retry post nothing new, and for a reply the newest message read. */
export interface WriteOptions {
  readonly id?: string
  readonly after?: string
}

export interface EventsQuery {
  /** Let a snapshot consumer reread before resuming instead of retrying invisibly. */
  readonly endOnRetry?: boolean
  readonly channel?: string
  readonly after?: string
}

/**
 * Which events a wait or a tail takes: one channel, one thread (`re`), labels on the thread's root as the Board's
 * CLI writes them (`wake` for any value, `wake=a|b` for either value), and a mention of one actor.
 */
export interface EventFilters {
  readonly channel?: string
  readonly re?: string
  readonly label?: ReadonlyArray<string>
  /** Messages whose text mentions this actor (`<principal>+<profile>`), in any channel. */
  readonly mentions?: string
}

/** Which of a thread's events `threadEvents` reads. */
export interface ThreadEventsOptions {
  /** The newest this many (100 when not given, the most one read gives). */
  readonly last?: number
  /** Only the events that match this actor's mention filter (`<principal>+<profile>`). */
  readonly mentions?: string
}

/** A page of events after a cursor, and the cursor to read on from. */
export interface EventsPage {
  readonly events: ReadonlyArray<WakeEvent>
  readonly cursor: string
}

/** Who a Board handle acts as: a profile (`<principal>+<profile>`), or `null` for the Board's owner. */
export interface MakeOptions {
  readonly profile?: string | null
}

const pageSize = 500

/** The largest window the Board returns for a thread's newest events. */
export const threadEventLimit: typeof EVENTS_LAST_MAX = 100

const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(ThreadSummary))
const decodeEvent = Schema.decodeUnknownEffect(ChangeEvent)
const decodeWakeEvent = Schema.decodeUnknownEffect(WakeEvent)
const decodeWakeEvents = Schema.decodeUnknownEffect(Schema.Array(WakeEvent))
// An event whose payload is not a task's is still an event: its type and time are read, its payload left out.
const decodeThreadEvents = Schema.decodeUnknownEffect(Schema.Array(Schema.Union([TaskEvent, BoardEvent])))
const decodeThread = Schema.decodeUnknownEffect(Thread)
const decodeMessage = Schema.decodeUnknownEffect(Message)
const decodeMe = Schema.decodeUnknownEffect(Me)

/** What a reply may do: read and post in its thread's channel, nothing else. */
export const replyCan = (channel: string) => ({ [channel]: ["read", "post"] as Array<"read" | "post"> })
/** What a new thread with labels may do: read, post and label in its channel. */
export const postCan = (channel: string) => ({
  [channel]: ["read", "post", "label"] as Array<"read" | "post" | "label">
})

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
const errorCode = (cause: unknown): string | undefined =>
  Predicate.hasProperty(cause, "code") && Predicate.isString(cause.code) ? cause.code : undefined
// The SDK's error carries the HTTP status the Board answered; a failed fetch (no answer) carries none.
const errorStatus = (cause: unknown): number | undefined =>
  Predicate.hasProperty(cause, "status") && Predicate.isNumber(cause.status) && cause.status > 0
    ? cause.status
    : undefined

// A 401 here survived the reconnect: the app's trouble, not the file's. A 404 coded `http_error` carried no Board
// error in its body, so a proxy or a wrong BOARD_URL answered, not the Board.
const fileFailureOf = ({ status, code }: BoardError): FileFailure =>
  status === undefined || status >= 500 || [401, 408, 429].includes(status) || code === "http_error"
    ? "Unavailable"
    : "Missing"

/** How long a download may take, to its last byte, before the Board counts as not answering. */
const downloadTimeout = Duration.seconds(30)

/**
 * How every Board call is made, here and by the CLI's writers (`LeadBoard`): `call` runs one SDK call on the handle in
 * use, which it passes to `f` at each try, a failure as a `BoardError` with the SDK's code. A local Board that restarts signs with a new key,
 * and the SDK keeps its old token until it expires (weeks): with `reconnect`, a refusal ("unauthorized") replaces the
 * handle with a new one, which reads the Board's token again, and the call is made once more. That is safe because a
 * refused call wrote nothing; a call made of several SDK steps must be one a rerun finishes (LeadBoard's `complete`).
 */
export const boardCaller = <C>(first: C, reconnect?: () => C) => {
  const url = Schema.decodeUnknownOption(Schema.URLFromString)(process.env.BOARD_URL)
  const local = Option.exists(url, (value) => ["localhost", "127.0.0.1", "[::1]"].includes(value.hostname))
  let current = first
  let stale = false
  /** One try, with no reconnect, on the handle in use. */
  const attempt = <A>(operation: string, f: (handle: C, signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
      try: (signal) => f(current, signal),
      catch: (cause) => {
        const code = errorCode(cause)
        const status = errorStatus(cause)
        return new BoardError({
          operation,
          message: errorMessage(cause),
          ...(code === undefined ? {} : { code }),
          ...(status === undefined ? {} : { status }),
          cause
        })
      }
    })
  const replace = (connect: () => C) =>
    Effect.try({
      try: () => {
        current = connect()
        stale = false
      },
      catch: (cause) => new BoardError({ operation: "reconnect", message: errorMessage(cause), cause })
    })
  const reconnected = (error: BoardError) =>
    reconnect === undefined
      ? Effect.fail(error)
      : Effect.logWarning(`The Board refused our token (${error.operation}: ${error.message}); reconnecting`).pipe(
          Effect.andThen(replace(reconnect))
        )
  // A restarting local Board can answer before its token file exists. The SDK caches that absence for
  // minutes. On the next request replace only that handle. The failed operation may have written.
  const request = Effect.fnUntraced(function* <A>(
    operation: string,
    f: (handle: C, signal: AbortSignal) => Promise<A>,
    connect: () => C
  ) {
    if (!local) return yield* attempt(operation, f)
    if (stale) yield* replace(connect)
    const used = current
    return yield* attempt(operation, (_, signal) => f(used, signal)).pipe(
      Effect.tapError((error) => {
        if (error.code === "no_project" && used === current) stale = true
        return Effect.void
      })
    )
  })
  const call = <A>(operation: string, f: (handle: C, signal: AbortSignal) => Promise<A>) =>
    reconnect === undefined
      ? attempt(operation, f)
      : request(operation, f, reconnect).pipe(
          Effect.catchIf(
            (error) => error.code === "unauthorized",
            (error) => reconnected(error).pipe(Effect.andThen(request(operation, f, reconnect)))
          )
        )
  return { call, attempt, reconnected, current: () => current }
}

export class Board extends Context.Service<
  Board,
  {
    /** Every task matching the query, oldest first, across all pages. */
    tasks(query: TasksQuery): Effect.Effect<ReadonlyArray<ThreadSummary>, BoardError>
    /** The projects' state notes, or one channel's: the thread roots labelled `state=current`, or a closed one's. */
    stateNotes(channel?: string, state?: NoteState): Effect.Effect<ReadonlyArray<Message>, BoardError>
    /** Whether anything was ever posted in the channel. */
    hasThreads(channel: string): Effect.Effect<boolean, BoardError>
    /** Moves a project's note from one state to the other; refused when it is not in `from`. */
    relabel(channel: string, id: string, from: NoteState, to: NoteState): Effect.Effect<void, BoardError>
    /** Each PR's status from its PR thread's root in `prs` (pr-status), by key; a PR with none is left out. */
    prStatuses(keys: Iterable<string>): Effect.Effect<ReadonlyMap<string, Owner.PrStatus>, BoardError>
    /**
     * The Board's event feed from `after` (the current head by default). When a restarted local Board refuses the
     * cached token, it reconnects and goes on from the last event it gave.
     */
    events(query?: EventsQuery): Stream.Stream<ChangeEvent, BoardError>
    /** The feed of the events that `filters` take, whole (who did it, and the message), as `events` reconnects. */
    tail(filters: EventFilters, after?: string): Stream.Stream<WakeEvent, BoardError>
    /**
     * The first event after `after` that `filters` take, or none when `timeout` (`'30s'`, `'15m'`) runs out first.
     * An unreachable Board is tried again until then; a refusal fails at once.
     */
    wait(
      filters: EventFilters,
      options: { readonly after: string; readonly timeout: string }
    ): Effect.Effect<WakeEvent | undefined, BoardError>
    /** The events `filters` take after `after`, one page, without waiting. */
    poll(filters: EventFilters, after: string): Effect.Effect<EventsPage, BoardError>
    /** The feed's head now: start `events` from it to miss nothing that happens after. */
    readonly head: Effect.Effect<string, BoardError>
    /**
     * A thread's newest events (at most `last`; 100 when not given, the most one read gives), oldest first: when
     * its task was claimed, blocked, completed and so on, and by whom where the Board says. Every reader of a task's
     * `ask=owner` history takes the same 100, so the page and the server's check agree. With `mentions`, only those
     * that match that actor's mention filter.
     */
    threadEvents(id: string, options?: ThreadEventsOptions): Effect.Effect<ReadonlyArray<TaskEvent>, BoardError>
    /** The app's own post with this client ID, or null when it has none. */
    posted(id: string): Effect.Effect<Message | null, BoardError>
    /** Who the app writes as. */
    readonly me: Effect.Effect<Me, BoardError>
    /** One whole thread, from any message in it. */
    thread(id: string): Effect.Effect<Thread, BoardError>
    /**
     * The threads with a message by `actor` whose text holds `text`: every
     * page back to `since`.
     */
    threadsBy(actor: string, text: string, since: string): Effect.Effect<ReadonlyArray<ThreadSummary>, BoardError>
    /** A file attached to a message: its bytes and its type; a failure says whether it is missing or the Board is down. */
    download(id: string): Effect.Effect<{ readonly bytes: Uint8Array; readonly type: string }, FileError>
    /** A reply in the thread of `id`, in `channel` (the thread's own); with `after`, only while that is its newest message. */
    reply(channel: string, id: string, text: string, options?: WriteOptions): Effect.Effect<Message, BoardError>
    /** A new thread in `channel`, with labels on its root. */
    post(
      channel: string,
      text: string,
      labels: Readonly<Record<string, string>>,
      options?: WriteOptions
    ): Effect.Effect<Message, BoardError>
  }
>()("@orchestration/core/Board") {
  /**
   * A Board service over the deployment's handle. Reads use it narrowed to
   * `read`; each write narrows it to the one channel it writes in.
   */
  static readonly make = (
    first: BoardClient,
    reconnect?: () => BoardClient,
    options: MakeOptions = {}
  ): Board["Service"] => {
    const profile = options.profile ?? null
    // The handle in use, and its read-only narrowing: replaced together when the Board stops taking its token.
    const handles = (base: BoardClient) => ({ base, reader: base.as(profile, { can: ["read"] }) })
    const { call, attempt, reconnected, current } = boardCaller(
      handles(first),
      reconnect === undefined ? undefined : () => handles(reconnect())
    )

    const decodeFailed = (operation: string) => (cause: Schema.SchemaError) =>
      new BoardError({ operation, message: cause.message, cause })

    const tasks = Effect.fn("Board.tasks")(function* (query: TasksQuery) {
      const filters = {
        ...(query.channel === undefined ? {} : { channel: query.channel }),
        ...(query.state === undefined ? {} : { state: query.state }),
        ...(query.label === undefined ? {} : { label: { ...query.label } })
      }
      if (query.latest !== undefined) {
        const limit = query.latest
        const page = yield* call("tasks", ({ reader }) => reader.tasks.list({ ...filters, latest: true, limit }))
        return yield* decodeThreads(page.tasks).pipe(Effect.mapError(decodeFailed("tasks")))
      }
      const all: Array<ThreadSummary> = []
      let after: string | undefined
      while (true) {
        const page = yield* call("tasks", ({ reader }) =>
          reader.tasks.list({
            ...filters,
            ...(after === undefined ? {} : { after }),
            limit: pageSize
          })
        )
        const threads = yield* decodeThreads(page.tasks).pipe(Effect.mapError(decodeFailed("tasks")))
        all.push(...threads)
        if (page.tasks.length < pageSize) return all
        after = page.cursor
      }
    })

    const stateNotes = Effect.fn("Board.stateNotes")(function* (channel?: string, state: NoteState = "current") {
      const notes: Array<Message> = []
      let before: string | undefined
      while (true) {
        const page = yield* call("stateNotes", ({ reader }) =>
          reader.threads({
            label: { state },
            ...(channel === undefined ? {} : { channel }),
            limit: pageSize,
            ...(before === undefined ? {} : { before })
          })
        )
        const threads = yield* decodeThreads(page.threads).pipe(Effect.mapError(decodeFailed("stateNotes")))
        notes.push(...threads.map((thread) => thread.message))
        if (!page.older) return notes
        before = page.older
      }
    })

    const hasThreads = Effect.fn("Board.hasThreads")(function* (channel: string) {
      const page = yield* call("hasThreads", ({ reader }) => reader.threads({ channel, limit: 1 }))
      return page.threads.length > 0
    })

    const prStatuses = Effect.fn("Board.prStatuses")(function* (keys: Iterable<string>) {
      const found = yield* Effect.forEach(
        new Set(keys),
        (key) =>
          call("prStatuses", ({ reader }) =>
            reader.threads({ channel: Pr.channel, label: { pr: key }, limit: 1 })
          ).pipe(
            Effect.flatMap((page) => decodeThreads(page.threads).pipe(Effect.mapError(decodeFailed("prStatuses")))),
            Effect.map((threads) =>
              threads[0] === undefined
                ? []
                : Option.toArray(Owner.statusOf(threads[0].message)).map((status) => [key, status] as const)
            )
          ),
        { concurrency: 8 }
      )
      return new Map(found.flat())
    })

    // The client's feed is an async generator that long-polls, and reconnects itself when the connection drops;
    // abort its signal when the stream's scope closes, so no request outlives it. A refusal of the token ends the
    // generator: reconnect and open a new one from the last event given, unless the new one is refused too.
    const feed = <A extends { readonly cursor: string }>(
      query: EventFilters & { readonly after?: string; readonly endOnRetry?: boolean },
      decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>
    ) =>
      Stream.callback<A, BoardError>(
        Effect.fnUntraced(function* (queue) {
          const controller = yield* Effect.acquireRelease(
            Effect.sync(() => new AbortController()),
            (controller) => Effect.sync(() => controller.abort())
          )
          let after = query.after
          let fresh = false // reconnected, and nothing read since
          const open = () =>
            current().reader.events(
              { ...filtersOf(query), ...(after === undefined ? {} : { after }) },
              {
                signal: controller.signal,
                onState: (state) => {
                  if (query.endOnRetry && state === "retrying") Queue.endUnsafe(queue)
                }
              }
            )
          const pump = Effect.fnUntraced(function* (events: ReturnType<typeof open>) {
            while (true) {
              const next = yield* attempt("events", () => events.next())
              if (next.done) return
              const event = yield* decode(next.value).pipe(Effect.mapError(decodeFailed("events")))
              after = event.cursor
              fresh = false
              yield* Queue.offer(queue, event)
            }
          })
          yield* Effect.gen(function* () {
            while (true) {
              const refused = yield* pump(open()).pipe(
                Effect.as(undefined),
                Effect.catchIf(
                  (error) => error.code === "unauthorized" && reconnect !== undefined && !fresh,
                  (error) => Effect.succeed(error)
                )
              )
              if (refused === undefined) return yield* Queue.end(queue)
              yield* reconnected(refused)
              fresh = true
            }
          }).pipe(
            Effect.catch((error) => Queue.fail(queue, error)),
            Effect.forkScoped
          )
        })
      )

    const events = (query: EventsQuery = {}) => feed(query, decodeEvent)

    const tail = (filters: EventFilters, after?: string) =>
      feed({ ...filters, ...(after === undefined ? {} : { after }) }, decodeWakeEvent)

    const filtersOf = (filters: EventFilters) => ({
      ...(filters.channel === undefined ? {} : { channel: filters.channel }),
      ...(filters.re === undefined ? {} : { re: filters.re }),
      ...(filters.label === undefined ? {} : { label: [...filters.label] }),
      ...(filters.mentions === undefined ? {} : { mentions: filters.mentions })
    })

    const wait = Effect.fn("Board.wait")(function* (
      filters: EventFilters,
      options: { readonly after: string; readonly timeout: string }
    ) {
      const found = yield* call("wait", ({ reader }, signal) =>
        reader.wait({ ...filtersOf(filters), after: options.after }, { timeout: options.timeout, signal })
      )
      if (found === null) return undefined
      return yield* decodeWakeEvent(found).pipe(Effect.mapError(decodeFailed("wait")))
    })

    const poll = Effect.fn("Board.poll")(function* (filters: EventFilters, after: string) {
      const page = yield* call("poll", ({ reader }) => reader.poll({ ...filtersOf(filters), after, wait: 0 }))
      const events = yield* decodeWakeEvents(page.events).pipe(Effect.mapError(decodeFailed("poll")))
      return { events, cursor: page.cursor }
    })

    const head = call("head", ({ reader }) => reader.poll({ last: 1 })).pipe(Effect.map((page) => page.cursor))

    const threadEvents = Effect.fn("Board.threadEvents")(function* (id: string, options: ThreadEventsOptions = {}) {
      const { last = threadEventLimit, mentions } = options
      const page = yield* call("threadEvents", ({ reader }) =>
        reader.poll({ re: id, last, ...(mentions === undefined ? {} : { mentions }) })
      )
      return yield* decodeThreadEvents(page.events).pipe(Effect.mapError(decodeFailed("threadEvents")))
    })

    const posted = Effect.fn("Board.posted")(function* (id: string) {
      const found = yield* call("posted", ({ reader }) => reader.posted(id)).pipe(
        Effect.map((message): unknown => message),
        Effect.catchIf(
          (error) => error.code === "post_not_found",
          () => Effect.succeed(null)
        )
      )
      if (found === null) return null
      return yield* decodeMessage(found).pipe(Effect.mapError(decodeFailed("posted")))
    })

    const me = call("me", ({ reader }) => reader.me()).pipe(
      Effect.flatMap(decodeMe),
      Effect.mapError((e) => (e._tag === "BoardError" ? e : decodeFailed("me")(e)))
    )

    const thread = Effect.fn("Board.thread")(function* (id: string) {
      const view = yield* call("thread", ({ reader }) => reader.thread(id))
      return yield* decodeThread(view).pipe(Effect.mapError(decodeFailed("thread")))
    })

    // Threads come newest activity first, a page at a time: read on until a
    // page reaches back past `since`, or there is no older page.
    const threadsBy = Effect.fn("Board.threadsBy")(function* (actor: string, text: string, since: string) {
      const all: Array<ThreadSummary> = []
      let before: string | undefined
      while (true) {
        const page = yield* call("threadsBy", ({ reader }) =>
          reader.threads({
            by: actor,
            text,
            limit: 100,
            ...(before === undefined ? {} : { before })
          })
        )
        const threads = yield* decodeThreads(page.threads).pipe(Effect.mapError(decodeFailed("threadsBy")))
        all.push(...threads)
        const reachedSince = Option.exists(
          Array.last(threads),
          ({ last, message }) => (last?.createdAt ?? message.createdAt) < since
        )
        if (!page.older || reachedSince) return all
        before = page.older
      }
    })

    // The SDK throws for a non-2xx answer before it returns one, so a response here is the file. The timeout aborts
    // the request (its signal) and makes a Board that holds the connection without answering Unavailable.
    const download = Effect.fn("Board.download")(function* (id: string) {
      return yield* call("download", async ({ reader }, signal) => {
        const response = await reader.download(id, { signal })
        return {
          bytes: new Uint8Array(await response.arrayBuffer()),
          type: response.headers.get("content-type") ?? "application/octet-stream"
        }
      }).pipe(
        Effect.timeoutOrElse({
          duration: downloadTimeout,
          orElse: () =>
            Effect.fail(
              new BoardError({ operation: "download", message: `no answer in ${Duration.format(downloadTimeout)}` })
            )
        }),
        Effect.mapError((error) => new FileError({ id, reason: fileFailureOf(error), message: error.message }))
      )
    })

    const write = (options: WriteOptions) => ({
      ...(options.id === undefined ? {} : { id: options.id }),
      noSync: true
    })

    const reply = Effect.fn("Board.reply")(function* (
      channel: string,
      id: string,
      text: string,
      options: WriteOptions = {}
    ) {
      // The writer is narrowed from the handle in use at each try: a retry after a refusal takes the new one.
      const message = yield* call("reply", ({ base }) =>
        base
          .as(profile, { can: replyCan(channel) })
          .reply(id, { text, ...write(options), ...(options.after === undefined ? {} : { after: options.after }) })
      )
      return yield* decodeMessage(message).pipe(Effect.mapError(decodeFailed("reply")))
    })

    const post = Effect.fn("Board.post")(function* (
      channel: string,
      text: string,
      labels: Readonly<Record<string, string>>,
      options: WriteOptions = {}
    ) {
      const message = yield* call("post", ({ base }) =>
        base.as(profile, { can: postCan(channel) }).post(channel, { text, labels: { ...labels }, ...write(options) })
      )
      return yield* decodeMessage(message).pipe(Effect.mapError(decodeFailed("post")))
    })

    const relabel = Effect.fn("Board.relabel")(function* (channel: string, id: string, from: NoteState, to: NoteState) {
      yield* call("relabel", ({ base }) =>
        base
          .as(profile, { can: { [channel]: ["read", "label"] } })
          .label(id, { set: { state: to }, if: { state: from } })
      )
    })

    return Board.of({
      tasks,
      stateNotes,
      hasThreads,
      relabel,
      prStatuses,
      events,
      tail,
      wait,
      poll,
      head,
      threadEvents,
      posted,
      me,
      thread,
      threadsBy,
      download,
      reply,
      post
    })
  }

  /**
   * The Board that `BOARD_URL` names (or the team's), with the credentials
   * `@vercel/board` finds, written to as its owner (no profile).
   */
  static readonly layer = Layer.sync(Board, () => {
    const connect = () => makeBoardClient().as(null)
    return Board.make(connect(), connect)
  })

  /**
   * The same Board, read and written as `profile` (`<principal>+<profile>`): a lead's or a worker's wake listener
   * waits as its own profile, and the watcher writes its alerts as `monitor`.
   */
  static readonly layerAs = (profile: string) =>
    Layer.sync(Board, () => {
      const connect = () => makeBoardClient().as(profile)
      return Board.make(connect(), connect, { profile })
    })
}

/**
 * The events `filters` take after `after`, through `upTo` when there is one, oldest first, page by page as they are
 * asked for. A filtered page can hold no match and still move on through the Board's log, so it is read on until its
 * cursor reaches `upTo` or stops moving.
 */
export const eventsAfter = (
  board: Pick<Board["Service"], "poll">,
  filters: EventFilters,
  after: string,
  upTo: Option.Option<string>
): Stream.Stream<WakeEvent, BoardError> => {
  const reached = (cursor: string) => Option.exists(upTo, (end) => compareCursors(cursor, end) >= 0)
  if (reached(after)) return Stream.empty
  return Stream.paginate(after, (at) =>
    board
      .poll(filters, at)
      .pipe(
        Effect.map(
          ({ events, cursor }) =>
            [events, cursor === at || reached(cursor) ? Option.none<string>() : Option.some(cursor)] as const
        )
      )
  ).pipe(Stream.takeWhile((event) => !Option.exists(upTo, (end) => compareCursors(event.cursor, end) > 0)))
}

/** `eventsAfter`, collected from the Board in context. */
export const eventsThrough = Effect.fn("Board.eventsThrough")(function* (
  filters: EventFilters,
  after: string,
  upTo: string
) {
  const board = yield* Board
  return yield* Stream.runCollect(eventsAfter(board, filters, after, Option.some(upTo)))
})
