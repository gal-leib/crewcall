/**
 * A pass-through proxy of the run's Board, for the shadow watcher: every request goes on as it came, streams
 * included, and is logged.
 *
 * A task can be armed with a change, made in the moment between two reads a release makes: once the watcher reads
 * the task's events after its park (a request with `re=<task>` that names the park), its next read of the task waits
 * for the change first. That is how a hold changes "while due": after the read that found the task due, before the
 * read right before its unblock (Release.ts), which no step from outside can time.
 */
import * as Crypto from "node:crypto"
import * as Os from "node:os"
import * as Path from "node:path"
import { Array, Clock, Config, Effect, FileSystem, HashMap, Option, Ref, Schema, type Scope } from "effect"
import { type E2eError, Unavailable, unavailable, undecodable } from "./Errors.ts"

/** Where an armed change stands: armed; its park read past; being made; made (what it said); failed (why). */
const Stage = Schema.TaggedUnion({
  Armed: {},
  Polled: {},
  /** Being made, by the read that claimed it. */
  Firing: {},
  Fired: { said: Schema.String },
  Failed: { said: Schema.String }
})
type Stage = typeof Stage.Type

const stageWords = Stage.match({
  Armed: () => "armed",
  Polled: () => "polled",
  Firing: () => "being made",
  Fired: ({ said }) => `made: ${said}`,
  Failed: ({ said }) => `failed: ${said}`
})

interface Armed {
  readonly park: string
  readonly change: Effect.Effect<string, E2eError>
  readonly stage: Stage
}

export interface Proxy {
  /** The Board's url through the proxy. */
  readonly url: string
  /** Makes `change` (which says what it did) before the read of `task` that follows its events after `park`. */
  readonly arm: (task: string, park: string, change: Effect.Effect<string, E2eError>) => Effect.Effect<void>
  /** What the change armed on `task` said once it was made; none while it was not. */
  readonly fired: (task: string) => Effect.Effect<Option.Option<string>, E2eError>
}

const LocalToken = Schema.fromJsonString(Schema.Struct({ url: Schema.String, token: Schema.String }))

/** `url` without the slashes it ends with. */
const trimmed = (url: string): string => (url.endsWith("/") ? trimmed(url.slice(0, -1)) : url)

/**
 * The token `board serve` left for the Board at `board` (where `@vercel/board` finds it, by the url's hash): the
 * proxy's clients send it, since a token is kept by its Board's url and the proxy's is another. Never printed.
 */
export const localToken = (board: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const url = trimmed(board)
    const hash = Crypto.createHash("sha256").update(url).digest("hex").slice(0, 32)
    const config = yield* Config.String("XDG_CONFIG_HOME").pipe(
      Config.withDefault(Path.join(Os.homedir(), ".config")),
      Effect.mapError((error) => new Unavailable({ what: "XDG_CONFIG_HOME", cause: error.message }))
    )
    const file = Path.join(config, "board", "local", `${hash}.json`)
    const text = yield* fs.readFileString(file).pipe(unavailable(`the local token for ${url}`))
    const { token } = yield* Schema.decodeEffect(LocalToken)(text).pipe(undecodable(`the local token for ${url}`))
    return token
  })

/** Whether the request at `url` reads `task`'s events after its park, its change still armed. */
const readsPast = (url: URL, task: string, entry: Armed) =>
  Stage.guards.Armed(entry.stage) &&
  Option.contains(Option.fromNullOr(url.searchParams.get("re")), task) &&
  Array.some([...url.searchParams.values()], (value) => value === entry.park)

/** The proxy for the Board at `board`, until the scope closes; each request it saw goes to `log`. */
export const make = (
  board: string,
  log: string
): Effect.Effect<Proxy, Unavailable, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const upstream = new URL(board)
    const armed = yield* Ref.make(HashMap.empty<string, Armed>())
    const context = yield* Effect.context()
    const note = (line: string) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.ignore(fs.writeFileString(log, `${new Date(now).toISOString()} ${line}\n`, { flag: "a" }))
      )
    const setStage = (task: string, stage: Stage) =>
      Ref.update(
        armed,
        HashMap.modify(task, (entry) => ({ ...entry, stage }))
      )

    /** Marks a change polled when this request reads its task's events after its park. */
    const polled = (url: URL) =>
      Effect.flatMap(Ref.get(armed), (all) =>
        Effect.forEach(
          Array.filter([...all], ([task, entry]) => readsPast(url, task, entry)),
          ([task]) => setStage(task, Stage.cases.Polled.make({})),
          { discard: true }
        )
      )

    /** Makes the change on the task this request reads, once its events were read after its park. */
    /** The change due before this read of its task, claimed at once so no other read makes it too. */
    const claimDue = (url: URL) =>
      Ref.modify(armed, (all): readonly [Option.Option<readonly [string, Armed]>, HashMap.HashMap<string, Armed>] =>
        Option.match(
          Array.findFirst(
            [...all],
            ([task, entry]) => Stage.guards.Polled(entry.stage) && url.pathname.endsWith(`/messages/${task}`)
          ),
          {
            onNone: () => [Option.none(), all],
            onSome: ([task, entry]) => [
              Option.some([task, entry] as const),
              HashMap.set(all, task, { ...entry, stage: Stage.cases.Firing.make({}) })
            ]
          }
        )
      )

    /** Makes the change on the task this request reads, once its events were read after its park. */
    const changeBefore = (url: URL) =>
      Effect.flatMap(
        claimDue(url),
        Option.match({
          onNone: () => Effect.void,
          onSome: ([task, entry]) =>
            entry.change.pipe(
              Effect.match({
                onFailure: (error): Stage => Stage.cases.Failed.make({ said: error.message }),
                onSuccess: (said): Stage => Stage.cases.Fired.make({ said })
              }),
              Effect.tap((stage) => setStage(task, stage)),
              Effect.flatMap((stage) => note(`CHANGE #${task} ${stageWords(stage)}`))
            )
        })
      )

    const forward = (request: Request, url: URL) => {
      const headers = new Headers(request.headers)
      headers.delete("host")
      return Effect.tryPromise({
        try: () =>
          fetch(new URL(`${url.pathname}${url.search}`, upstream.origin), {
            method: request.method,
            headers,
            redirect: "manual",
            ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: request.body })
          }),
        catch: (cause) => new Unavailable({ what: `the Board, for ${url.pathname}`, cause: String(cause) })
      }).pipe(
        // The Board unreachable: the watcher sees a bad gateway, as from any proxy, and the log says why.
        Effect.catch((error) =>
          Effect.as(note(`FAILED ${error.message}`), new Response(error.message, { status: 502 }))
        )
      )
    }

    const handle = (request: Request) =>
      Effect.gen(function* () {
        const url = new URL(request.url)
        yield* note(`${request.method} ${url.pathname}${url.search}`)
        yield* polled(url)
        yield* changeBefore(url)
        return yield* forward(request, url)
      })

    const server = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            // The watcher's feeds are long-lived streams.
            idleTimeout: 0,
            fetch: (request) => Effect.runPromiseWith(context)(handle(request))
          }),
        catch: (cause) => new Unavailable({ what: "the Board proxy", cause: String(cause) })
      }),
      (server) => Effect.promise(() => server.stop(true))
    )

    return {
      url: `http://127.0.0.1:${server.port}${upstream.pathname}`,
      arm: (task, park, change) => {
        const entry: Armed = { park, change, stage: Stage.cases.Armed.make({}) }
        return Ref.update(armed, HashMap.set(task, entry))
      },
      fired: (task) =>
        Effect.flatMap(Ref.get(armed), (all) =>
          Option.match(HashMap.get(all, task), {
            onNone: () => Effect.succeedNone,
            onSome: ({ stage }) =>
              Stage.match(stage, {
                Armed: () => Effect.succeedNone,
                Polled: () => Effect.succeedNone,
                Firing: () => Effect.succeedNone,
                Fired: ({ said }) => Effect.succeedSome(said),
                // The change is the suite's own Board step: its failure is the suite's.
                Failed: ({ said }) => Effect.fail(new Unavailable({ what: `the change on #${task}`, cause: said }))
              })
          })
        )
    } satisfies Proxy
  })
