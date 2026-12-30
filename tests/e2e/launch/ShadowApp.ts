/**
 * The tested checkout's Board app on free ports and a state of the run's, until the scope closes, and in front of its
 * agents' endpoint a tap the agents are given instead: it passes every request through and keeps, for each MCP tool
 * call, the hash of the token it came with and the tool. A reply that lands on the Board is the MCP's only when the
 * tap saw that agent's token call `reply`: an agent that ran `board reply` in a shell would land one too.
 */
import * as Net from "node:net"
import * as Path from "node:path"
import { tokenHash } from "@orchestration/core/LaunchRecord"
import { Array, Effect, FileSystem, Option, Predicate, Ref, Schedule, Schema, Stream } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { NotYet, Unavailable } from "./Errors.ts"

/** A tool call the tap saw: the token's hash, and the tool. */
export interface Call {
  readonly hash: string
  readonly tool: string
}

export interface ShadowApp {
  /** The url agents are given (BOARD_MCP_URL): the tap's. */
  readonly url: string
  /** The app's own endpoint, behind the tap. */
  readonly endpoint: string
  /** The app's pages and API (`/api/today`, `/api/actions`): the director's side of it. */
  readonly site: string
  /** The tool calls the tap saw, oldest first. */
  readonly calls: Effect.Effect<ReadonlyArray<Call>>
}

/** A listener on a port the kernel picks, closed when the scope closes. */
const listener = Effect.acquireRelease(
  Effect.callback<Net.Server, Unavailable>((resume) => {
    const server = Net.createServer()
    server.on("error", (error) => resume(Effect.fail(new Unavailable({ what: "a free port", cause: error.message }))))
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
  }),
  (server) =>
    Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void))
    })
)

const portOf = (server: Net.Server) =>
  Option.flatMap(Option.fromNullishOr(server.address()), (address) =>
    Predicate.isString(address) ? Option.none() : Option.some(address.port)
  )

/** A port the kernel picks for a listener held open until the scope closes. */
const heldPort = Effect.flatMap(listener, (server) =>
  Effect.fromOption(portOf(server)).pipe(
    Effect.mapError(() => new Unavailable({ what: "a free port", cause: "no port" }))
  )
)

/** Two ports no listener has now, different ones: both are held open while the kernel picks them, then closed. */
export const freePortPair = Effect.scoped(Effect.all([heldPort, heldPort]))

/** The HTTP status `url` answers a bodiless POST with; none when nothing answers. */
export const statusOf = (url: string) =>
  HttpClientRequest.post(url).pipe(
    HttpClient.execute,
    Effect.timeout("1 second"),
    Effect.map((response) => Option.some(response.status)),
    Effect.orElseSucceed(() => Option.none<number>())
  )

const RpcCall = Schema.Struct({
  method: Schema.Literal("tools/call"),
  params: Schema.Struct({ name: Schema.String })
})
const decodeCall = Schema.decodeUnknownOption(Schema.fromJsonString(RpcCall))
const BEARER = "Bearer "

/** The tap in front of `endpoint`, until the scope closes: its url, and the calls it saw. */
const tap = (endpoint: string) =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<ReadonlyArray<Call>>([])
    const context = yield* Effect.context()
    const keep = (authorization: string | null, body: string) =>
      Option.match(Option.all([Option.fromNullishOr(authorization), decodeCall(body)]), {
        onNone: () => {},
        onSome: ([bearer, call]) =>
          Effect.runSyncWith(context)(
            Ref.update(seen, (all) => [
              ...all,
              {
                hash: tokenHash(bearer.startsWith(BEARER) ? bearer.slice(BEARER.length) : bearer),
                tool: call.params.name
              }
            ])
          )
      })
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          idleTimeout: 0,
          fetch: async (request) => {
            const headers = new Headers(request.headers)
            headers.delete("host")
            if (request.method !== "POST")
              return fetch(endpoint, { method: request.method, headers, redirect: "manual" })
            const body = await request.text()
            keep(request.headers.get("authorization"), body)
            return fetch(endpoint, { method: "POST", headers, body, redirect: "manual" })
          }
        })
      ),
      (server) => Effect.promise(() => server.stop(true))
    )
    return { url: `http://127.0.0.1:${server.port}/mcp`, calls: Ref.get(seen) }
  })

/**
 * The app of `checkout` with `env` (the tested commands' environment on the run's state) on two free ports, its log
 * in `log`, up once its endpoint answers 401; and the tap in front of it.
 */
export const start = (checkout: string, env: Readonly<Record<string, string>>, log: string) =>
  Effect.gen(function* () {
    const [appPort, mcpPort] = yield* freePortPair
    const endpoint = `http://127.0.0.1:${mcpPort}/mcp`
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const app = yield* spawner
      .spawn(
        ChildProcess.make(process.execPath, [Path.join(checkout, "apps", "app", "src", "server", "main.ts")], {
          env: { ...env, PORT: String(appPort), MCP_PORT: String(mcpPort) },
          stdin: "ignore",
          forceKillAfter: "5 seconds"
        })
      )
      .pipe(Effect.mapError((error) => new Unavailable({ what: "the shadow app", cause: error.message })))
    // Its output, both streams, into the log as it comes: a full pipe would block the app.
    yield* app.all.pipe(Stream.run(fs.sink(log, { flag: "a" })), Effect.ignore, Effect.forkScoped)
    yield* statusOf(endpoint).pipe(
      Effect.filterOrFail(
        Option.contains(401),
        (status) =>
          new NotYet({
            message: `${endpoint} answers ${Option.match(status, { onNone: () => "nothing", onSome: String })}`
          })
      ),
      Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 120 }),
      Effect.mapError((error) => new Unavailable({ what: "the shadow app", cause: `${error.message} (see ${log})` }))
    )
    const front = yield* tap(endpoint)
    return {
      url: front.url,
      endpoint,
      site: `http://127.0.0.1:${appPort}`,
      calls: front.calls
    } satisfies ShadowApp
  })

/** Whether the tap saw `token` call `tool`. */
export const called = (calls: ReadonlyArray<Call>, token: string, tool: string) =>
  Array.some(calls, (call) => call.hash === tokenHash(token) && call.tool === tool)
