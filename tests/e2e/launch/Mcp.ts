/**
 * An MCP client of a Board app's agents' endpoint, as small as the checks need: whether a bearer token is let in (an
 * `initialize`'s HTTP status), one tool call, and the tools a token is shown, each in a session of revision
 * 2025-06-18 (plain JSON answers, a session ID in a header).
 */
import type { LeadInputs } from "@orchestration/agents/LeadSteps"
import { Channel, Profile, RexSessionId } from "@orchestration/core/Ids"
import { TokenWhere } from "@orchestration/core/state/Launches"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { Headers, HttpClient, HttpClientRequest } from "effect/http"
import { leadToken, putToken } from "../../../packages/mcp/test/Tokens.ts"
import { type E2eError, Mismatch, mismatch, Unavailable, undecodable } from "./Errors.ts"
import { World } from "./World.ts"

const REVISION = "2025-06-18"

const Content = Schema.Struct({
  type: Schema.String,
  text: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("")))
})
const Result = Schema.Struct({
  content: Schema.Array(Content).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  isError: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  tools: Schema.Array(Schema.Struct({ name: Schema.String })).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])))
})
const Answered = Schema.Struct({ result: Result })
const Refused = Schema.Struct({ error: Schema.Struct({ code: Schema.Finite, message: Schema.String }) })
/** A JSON-RPC answer: a result, or an error. */
const Answer = Schema.Union([Answered, Refused])
const decodeAnswer = Schema.decodeEffect(Schema.fromJsonString(Answer))
const isRefused = Schema.is(Refused)

/** A tool's result: its text, and whether the server marked it an error (a step's refusal). */
export interface ToolResult {
  readonly refused: boolean
  readonly text: string
}

export interface Client {
  /** The HTTP status of an `initialize` with `token`: 200 let in, 401 refused. */
  readonly status: (token: string) => Effect.Effect<number, E2eError>
  readonly call: (
    token: string,
    tool: string,
    input: Readonly<Record<string, unknown>>
  ) => Effect.Effect<ToolResult, E2eError>
  /** The tools `token`'s agent is shown, by name. */
  readonly tools: (token: string) => Effect.Effect<ReadonlyArray<string>, E2eError>
}

/** A client of the endpoint at `url`. */
export const client = (url: string) =>
  Effect.map(HttpClient.HttpClient, (http): Client => {
    const post = (token: string, body: unknown, session: Option.Option<string>) =>
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeaders({
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": REVISION,
          ...Option.match(session, { onNone: () => ({}), onSome: (id) => ({ "mcp-session-id": id }) })
        }),
        HttpClientRequest.bodyJsonUnsafe(body),
        http.execute,
        Effect.timeout("2 minutes"),
        Effect.mapError((error) => new Unavailable({ what: `MCP ${url}`, cause: error.message }))
      )
    const initialize = (token: string) =>
      post(
        token,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: REVISION, capabilities: {}, clientInfo: { name: "e2e-launch", version: "1" } }
        },
        Option.none()
      )
    /** One request in a new session: its result. */
    const request = (token: string, method: string, params: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const opened = yield* initialize(token)
        if (opened.status !== 200) return yield* new Mismatch({ message: `MCP initialize: HTTP ${opened.status}` })
        const session = Headers.get(opened.headers, "mcp-session-id")
        yield* post(token, { jsonrpc: "2.0", method: "notifications/initialized" }, session)
        const response = yield* post(token, { jsonrpc: "2.0", id: 2, method, params }, session)
        const text = yield* response.text.pipe(
          Effect.mapError((error) => new Unavailable({ what: `MCP ${method}`, cause: error.message }))
        )
        const answer = yield* decodeAnswer(text).pipe(undecodable(`MCP ${method}`))
        if (isRefused(answer))
          return yield* new Mismatch({ message: `MCP ${method}: ${answer.error.code} ${answer.error.message}` })
        return answer.result
      })
    return {
      status: (token) => Effect.map(initialize(token), (response) => response.status),
      call: (token, tool, input) =>
        Effect.map(request(token, "tools/call", { name: tool, arguments: input }), (result): ToolResult => ({
          refused: result.isError,
          text: result.content.map((part) => part.text).join("\n")
        })),
      tools: (token) => Effect.map(request(token, "tools/list", {}), (result) => result.tools.map(({ name }) => name))
    }
  })

/** The run's shadow app's endpoint, as a service. */
export class Mcp extends Context.Service<Mcp, Client>()("e2e/Mcp") {
  static readonly layer = Layer.effect(
    Mcp,
    Effect.flatMap(World, (world) => Effect.map(client(world.app.url), Mcp.of))
  )
}

/** A lead's tool called with `input`: what it said, a refusal a failure. */
export type LeadCall = <T extends keyof typeof LeadInputs>(
  tool: T,
  input: (typeof LeadInputs)[T]["Encoded"]
) => Effect.Effect<string, E2eError>

/**
 * The lead of `channel` without an agent, whose workers open in `session`. Each call has a new token: no launch holds
 * them, so any launch forgets those over five minutes old.
 */
export const leadOf = (channel: string, session: string) =>
  Effect.gen(function* () {
    const world = yield* World
    const mcp = yield* Mcp
    const where = TokenWhere.make({
      profile: Profile.make(`${channel}-lead`),
      channel: Channel.make(channel),
      cwd: world.work,
      path: world.env.PATH ?? "",
      board: world.env.BOARD_URL ?? "",
      rex_session: Option.some(RexSessionId.make(session))
    })
    const call: LeadCall = (tool, input) =>
      Effect.sync(() => putToken(world.state.db, leadToken(where))).pipe(
        Effect.flatMap(({ token }) => mcp.call(token, tool, input)),
        Effect.flatMap(({ refused, text }) => (refused ? mismatch(`${tool} refused: ${text}`) : Effect.succeed(text)))
      )
    return call
  })
