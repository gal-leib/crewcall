/**
 * The app's data, from its own API: Today live over SSE, and a project's or
 * a task's page on demand. The Today stream reconnects on its own, so the
 * page keeps the last Today it saw while the server is away.
 */
import { BoardError } from "@orchestration/core/BoardError"
import { LeadAction, LeadState } from "@orchestration/core/LeadState"
import { Levels, Program, Save } from "@orchestration/core/Levels"
import { NotFound, ProjectPage, TaskPage } from "@orchestration/core/Pages"
import { Pane, RexLink } from "@orchestration/core/Pane"
import { Today } from "@orchestration/core/Today"
import { type Cause, Context, Duration, Effect, Equal, Layer, Option, Queue, Schedule, Schema, Stream } from "effect"
import { HttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { AsyncResult } from "effect/reactivity"
import { Command, Query, Router } from "effect/ui"
import { Api, NewProject } from "../api/Api.ts"
import { AppRoute } from "./routes.ts"

/** Every page query, invalidated together after the director acts. */
export const PagesTag = Query.Tag("pages")

/**
 * The asks the director answered from this tab, with when the Board stored each
 * answer. An answer's patch holds only until the stream's next Today, and
 * that one can predate the write: an ask listed with no activity since the
 * answer is hidden. Once a Today has seen the answer (the ask is gone) or
 * something newer (the lead wrote again), the entry is let go and Today is
 * shown as the Board has it.
 */
export class SentAsks extends Context.Service<
  SentAsks,
  {
    record(task: string, at: string): void
    overlay(today: Today): Today
  }
>()("app/SentAsks") {
  static readonly layer = Layer.sync(SentAsks, () => SentAsks.of(sentAsks()))
}

/** The SentAsks service's logic, without the Layer. */
export const sentAsks = () => {
  const sent = new Map<string, string>()
  return {
    record: (task: string, at: string) => {
      sent.set(task, at)
    },
    overlay: (today: Today): Today => {
      if (sent.size === 0) return today
      const listed = new Map(today.asks.map((ask) => [ask.id, ask.lastActivityAt]))
      for (const [task, at] of sent) {
        const activity = listed.get(task)
        if (activity === undefined || activity >= at) sent.delete(task)
      }
      return sent.size === 0 ? today : { ...today, asks: today.asks.filter((ask) => !sent.has(ask.id)) }
    }
  }
}

export class ApiClient extends Context.Service<ApiClient, HttpApiClient.ForApi<typeof Api>>()("app/ApiClient") {
  static readonly layer = Layer.effect(ApiClient, HttpApiClient.make(Api, { baseUrl: globalThis.location?.origin }))
}

/** Whether a page that cannot decode an answer should load again, or was only just loaded: said once in its life. */
export const Unreadable = Context.Reference("app/Unreadable", {
  defaultValue: () => ({ openedAt: Date.now(), reload: Effect.runSync(Queue.unbounded<boolean, Cause.Done>()) })
})

const noteUnreadable = Effect.fnUntraced(function* (error: unknown) {
  if (!Schema.isSchemaError(error)) return
  const { openedAt, reload } = yield* Unreadable
  yield* Queue.offer(reload, Date.now() - openedAt > 60_000)
  yield* Queue.end(reload)
})

const reconnect = Schedule.spaced("2 seconds")

class ConflictingReads extends Schema.TaggedError<ConflictingReads>()("ConflictingReads", {}) {}

class StreamEnded extends Schema.TaggedError<StreamEnded>()("StreamEnded", {}) {}

/**
 * A stream opened again whenever it is lost: on an error, and on a clean
 * end too (a server restart, a proxy's timeout).
 */
export const keepOpen = <A, E, R>(
  stream: Stream.Stream<A, E, R>,
  schedule: Schedule.Schedule<unknown> = reconnect,
  lost: () => Stream.Stream<A> = () => Stream.empty
) =>
  stream.pipe(
    Stream.concat(Stream.fail(new StreamEnded())),
    Stream.tapError((error) => Effect.logWarning("Today stream lost, reconnecting", error)),
    Stream.tapError((error) => noteUnreadable(error)),
    Stream.catch((error) => Stream.concat(lost(), Stream.fail(error))),
    Stream.retry(schedule)
  )

const Snapshot = Schema.Struct({ ...Today.fields, disconnected: Schema.Boolean })

export type Snapshot = typeof Snapshot.Type

const briefSwitch = Duration.seconds(2)

const returns = () => {
  let hiddenAt = performance.now()
  const visible = Stream.fromEventListener(document, "visibilitychange").pipe(
    Stream.map(() => {
      if (document.hidden) hiddenAt = performance.now()
      return { visible: !document.hidden, brief: performance.now() - hiddenAt < Duration.toMillis(briefSwitch) }
    }),
    Stream.filter((event) => event.visible),
    Stream.map((event) => event.brief)
  )
  return Stream.mergeAll(
    [
      visible,
      Stream.fromEventListener<PageTransitionEvent>(window, "pageshow").pipe(
        Stream.filter((event) => event.persisted),
        Stream.map(() => false)
      ),
      Stream.fromEventListener(window, "online").pipe(Stream.map(() => false))
    ],
    { concurrency: "unbounded" }
  )
}

// Match generatedAt's fixed-width UTC ISO wire format for comparison. Real reads
// and older servers omit readAt. Old servers cannot distinguish a tick from a read.
const readAt = (today: Today) => today.readAt ?? today.generatedAt

export const followToday = <FeedError, ReadError>(
  events: Stream.Stream<Today, FeedError>,
  fresh: Effect.Effect<Today, ReadError>,
  briefReturns: Stream.Stream<boolean>,
  sent: ReturnType<typeof sentAsks>,
  retry: Schedule.Schedule<unknown> = Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced("10 seconds")])
) =>
  Stream.suspend(() => {
    let last = Option.none<Today>()
    let lastFromStream = false
    let disputed = false
    let paused = true
    let checking = false
    const lost = () => {
      paused = true
      return Stream.fromIterable(
        Option.toArray(Option.map(last, (today) => ({ ...sent.overlay(today), disconnected: true })))
      )
    }

    const connect = (recover: boolean) =>
      Stream.suspend(() => {
        let healthy = false
        let verified = !recover && Option.isNone(last)
        let firstUpdate = !verified
        const feed = events.pipe(
          Stream.timeout("90 seconds"),
          Stream.map((today, index) => ({ update: Option.some(today), stream: true, replay: index === 0 }))
        )
        const check = Stream.fromEffectSchedule(Effect.void, retry).pipe(
          Stream.takeWhile(() => !verified),
          Stream.mapEffect(() =>
            Effect.acquireUseRelease(
              Effect.sync(() => {
                checking = true
              }),
              () => Effect.option(fresh.pipe(Effect.timeout("5 seconds"))),
              () =>
                Effect.sync(() => {
                  checking = false
                })
            )
          ),
          Stream.takeUntil(Option.isSome),
          Stream.map((update) => ({ update, stream: false, replay: false }))
        )
        const updates = verified ? feed : Stream.merge(feed, check, { haltStrategy: "left" })
        return updates.pipe(
          Stream.flatMap(({ update, stream, replay }) => {
            if (Option.isSome(update)) {
              const today = update.value
              if (stream) healthy = !today.feedLost
              const newer = Option.isNone(last) || readAt(today) > readAt(last.value)
              // Two reads can start in the same millisecond. Arrival order cannot break
              // a tie. Pause and retry, fencing even the disputed read's later ticks.
              if (disputed && !newer) {
                if (!stream) return Stream.fail(new ConflictingReads())
              } else {
                if (
                  Option.isSome(last) &&
                  lastFromStream !== stream &&
                  readAt(today) === readAt(last.value) &&
                  !Equal.equals({ ...today, feedLost: false }, { ...last.value, feedLost: false })
                ) {
                  disputed = true
                  return Stream.fail(new ConflictingReads())
                }
                // A replay can be newer than the tab yet still behind the Board.
                if (!stream || (!replay && healthy && today.readAt === undefined && newer)) verified = true
                if (
                  newer ||
                  Option.exists(
                    last,
                    (old) => stream && readAt(today) === readAt(old) && today.generatedAt >= old.generatedAt
                  )
                ) {
                  last = update
                  lastFromStream = stream
                  disputed = false
                }
              }
            }
            // Publish replay and GET together so page queries rekey only once.
            const waitForRead = firstUpdate && replay && healthy
            firstUpdate = false
            if (waitForRead || Option.isNone(last)) return Stream.empty
            paused = !healthy || !verified
            return Stream.succeed({ ...sent.overlay(last.value), feedLost: !healthy, disconnected: paused })
          })
        )
      })

    const wake = briefReturns.pipe(
      Stream.filter((brief) => !checking && (!brief || paused)),
      Stream.debounce("50 millis")
    )
    return Stream.concat(
      Stream.succeed(false),
      Stream.map(wake, () => true)
    ).pipe(
      Stream.switchMap((recover) => {
        const connection = keepOpen(connect(recover), retry, lost)
        return recover ? Stream.concat(lost(), connection) : connection
      })
    )
  })

// An open page reads again with each new Today, and keeps what it shows until that read succeeds.
const readPagesAgain = Effect.suspend(() =>
  Effect.all([GetProject.invalidate(), GetTask.invalidate()], { discard: true })
)

export class TodayLive extends Query.StreamService<TodayLive>()("app/TodayLive", {
  success: Snapshot
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      const sent = yield* SentAsks
      return () =>
        followToday(Stream.unwrap(client.pages.todayEvents()), client.pages.today(), returns(), sent).pipe(
          Stream.tap(({ disconnected }) => (disconnected ? Effect.void : readPagesAgain)),
          Stream.orDie
        )
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

// What a page shows when its load fails: missing, or the Board unreachable.
export const LoadError = Schema.Union([NotFound, BoardError])

const isLoadError = Schema.is(LoadError)

// A defect here would take the whole page down: any other error (the server away, a response that does not decode) is
// a failed read of the Board too.
export const asLoadError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError(noteUnreadable),
    Effect.mapError((error) =>
      isLoadError(error)
        ? error
        : new BoardError({ operation: "read", message: "no answer from the app server", cause: error })
    )
  )

/** Whether the Board has no such thing, rather than being out of reach. */
export const isMissing = (result: AsyncResult.AsyncResult<unknown, typeof LoadError.Type>) =>
  Option.exists(AsyncResult.error(result), Schema.is(NotFound))

const unread = (result: AsyncResult.AsyncResult<unknown, typeof LoadError.Type>) =>
  Option.exists(AsyncResult.error(result), Schema.is(BoardError))

/** A page whose read failed says so and reads again, unless what it asked for does not exist. */
export const tryAgain = (result: AsyncResult.AsyncResult<unknown, typeof LoadError.Type>) =>
  unread(result) ? "2 seconds" : undefined

/** What a page shows of a read: while a failed one is tried again, what it read last, if anything. */
export const lastRead = <A>(result: AsyncResult.AsyncResult<A, typeof LoadError.Type>) =>
  AsyncResult.isFailure(result) && unread(result) ? Option.getOrElse(result.previousSuccess, () => result) : result

export class GetProject extends Query.Service<GetProject>()("app/GetProject", {
  // `since`: where "since you last looked" starts; null for the last day.
  args: { channel: Schema.String, since: Schema.NullOr(Schema.String) },
  success: ProjectPage,
  error: LoadError,
  staleTime: "10 seconds",
  refetchInterval: tryAgain,
  tags: [PagesTag]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      return ({ channel, since }) =>
        client.pages.project({ params: { channel }, query: since === null ? {} : { since } }).pipe(asLoadError)
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

export class GetTask extends Query.Service<GetTask>()("app/GetTask", {
  args: { id: Schema.String },
  success: TaskPage,
  error: LoadError,
  staleTime: "10 seconds",
  refetchInterval: tryAgain,
  tags: [PagesTag]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      return ({ id }) => client.pages.task({ params: { id } }).pipe(asLoadError)
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

/** The text of a file on the Board, none when it is not text. A file never changes, so it is read once. */
export class GetFileText extends Query.Service<GetFileText>()("app/GetFileText", {
  args: { href: Schema.String },
  success: Schema.Option(Schema.String),
  error: LoadError,
  staleTime: "1 hour",
  refetchInterval: tryAgain
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return ({ href }) =>
        Effect.gen(function* () {
          const response = yield* client.get(href)
          if (response.status === 404) return yield* new NotFound({ what: "file" })
          if (response.status !== 200)
            return yield* new BoardError({ operation: "file", message: `status ${response.status}` })
          // The server says which files are text.
          if (!response.headers["content-type"]?.startsWith("text/")) return Option.none()
          const text = yield* response.text
          return Option.some(text)
        }).pipe(asLoadError)
    })
  )
}

/**
 * The link to the Rex tab a worker's pane is in, read when the page opens and when the director comes back to it. Without
 * `PagesTag`, which would run `rex` again with each new Today.
 */
export class GetRexLink extends Query.Service<GetRexLink>()("app/GetRexLink", {
  args: { pane: Pane },
  success: Schema.Option(RexLink),
  error: LoadError,
  staleTime: "10 seconds",
  refetchInterval: tryAgain
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      return ({ pane }) => client.pages.rexLink({ params: { pane } }).pipe(asLoadError)
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

/**
 * The director opened a project's page: the server keeps the time, for all their
 * devices, and answers when they last opened it (null the first time). The
 * page's "Since you last looked" starts there.
 */
export class LookProject extends Command.Service<LookProject>()("app/LookProject", {
  args: { channel: Schema.String },
  success: Schema.NullOr(Schema.String),
  error: Schema.String
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      return ({ channel }) =>
        client.pages.looked({ params: { channel }, payload: {} }).pipe(
          Effect.map((looked) => looked.previous),
          Effect.mapError(() => "the app server did not record the visit")
        )
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

/** What each level of difficulty runs on. */
export class GetLevels extends Query.Service<GetLevels>()("app/GetLevels", {
  success: Levels,
  error: LoadError,
  staleTime: "10 seconds",
  refetchInterval: tryAgain
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      return () => client.models.levels().pipe(asLoadError)
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

/** The models each program lists. */
export class GetPrograms extends Query.Service<GetPrograms>()("app/GetPrograms", {
  success: Schema.Array(Program),
  error: LoadError,
  staleTime: "5 minutes",
  refetchInterval: tryAgain
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      return () => client.models.programs().pipe(asLoadError)
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

/** Saves the levels, one save after another: each is made on what the one before it left. */
export class SaveLevels extends Command.Service<SaveLevels>()("app/SaveLevels", {
  args: { save: Save },
  success: Levels,
  error: LoadError,
  mode: "queue",
  optimistic: ({ save }) => [GetLevels.patch({}, () => save.levels)]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      return ({ save }) => client.models.save({ payload: save }).pipe(asLoadError)
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

/** The repos a new project may start in. */
export class GetFolders extends Query.Service<GetFolders>()("app/GetFolders", {
  success: Schema.Array(Schema.String),
  error: LoadError,
  staleTime: "1 minute",
  refetchInterval: tryAgain
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      return () => client.pages.folders().pipe(asLoadError)
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

const leadArgs = { channel: Schema.String, lead: Schema.String }

/** How a project's lead is. Read again and again: Rex says it, and no Board event tells of a change. */
export class GetLead extends Query.Service<GetLead>()("app/GetLead", {
  args: leadArgs,
  success: LeadState,
  error: LoadError,
  staleTime: "2 seconds",
  refetchInterval: () => "5 seconds",
  tags: [PagesTag]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      return (params) => client.pages.lead({ params }).pipe(asLoadError)
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

const failureWords = (error: typeof LoadError.Type) => (Schema.is(BoardError)(error) ? error.message : "not found")

/** A write command's end as a page's message: its failure's words, or none. */
export const settled = <M>(changed: (failed: Option.Option<string>) => M) =>
  Command.match({
    onSuccess: () => changed(Option.none()),
    onFailure: (error: typeof LoadError.Type) => changed(Option.some(failureWords(error)))
  })

export class ChangeProject extends Command.Service<ChangeProject>()("app/ChangeProject", {
  args: { channel: Schema.String, open: Schema.Boolean, shown: Schema.String },
  success: Schema.Void,
  error: LoadError,
  invalidates: () => [PagesTag]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      const router = yield* Router.Router
      return ({ channel, ...payload }) =>
        client.actions.changeProject({ params: { channel }, payload }).pipe(
          asLoadError,
          // A closed project has no page to stay on.
          Effect.tap(() => (payload.open ? Effect.void : router.navigate(AppRoute.Projects.href())))
        )
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

export class CreateProject extends Command.Service<CreateProject>()("app/CreateProject", {
  args: NewProject.fields,
  success: Schema.Struct({ channel: Schema.String }),
  error: LoadError,
  invalidates: () => [PagesTag]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      const router = yield* Router.Router
      return (payload) =>
        client.actions.createProject({ payload }).pipe(
          asLoadError,
          Effect.tap(({ channel }) => router.navigate(AppRoute.Project.href({ params: { channel } })))
        )
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

export class ChangeLead extends Command.Service<ChangeLead>()("app/ChangeLead", {
  args: { ...leadArgs, action: LeadAction },
  success: LeadState,
  error: LoadError,
  invalidates: () => [PagesTag]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      return ({ action, ...params }) => client.actions.changeLead({ params, payload: action }).pipe(asLoadError)
    })
  ).pipe(Layer.provide(ApiClient.layer))
}
