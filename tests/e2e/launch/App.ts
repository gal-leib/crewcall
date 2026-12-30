/**
 * The shadow app's API as the director's page reads it: `GET /api/today`, `/api/tasks/:id` (their
 * actions go through the page itself, in Chrome.ts), decoded with core's own schemas: `Today` and `TaskPage`. An ask is its `AskBody`; an answer is an `Action`.
 */

import { TaskPage } from "@orchestration/core/Pages"
import type { Asked, Question } from "@orchestration/core/Question"
import { type Ask, AskBody, Today } from "@orchestration/core/Today"
import { Array, Context, Effect, Layer, Option, Schema } from "effect"
import { HttpClient, type HttpClientResponse } from "effect/http"
import { type E2eError, Mismatch, Unavailable, Undecodable } from "./Errors.ts"
import { World } from "./World.ts"

/** The kinds of ask the app tells apart. */
export type Shape = AskBody["_tag"]

/** A question's options, in words. */
const optionsOf = (question: Question) => Array.map(question.options, ({ name }) => name).join(" | ")
const askedWords = (asked: Asked) =>
  Array.map(asked.questions, (question) => `${question.question} (${optionsOf(question)})`).join("; ")

/** What an ask puts to the director, in words, for evidence: its kind, and its questions, verdict or choice. */
export const bodyWords: (body: AskBody) => string = AskBody.match({
  Decision: ({ asked }) => `Decision: ${askedWords(asked)}`,
  Unread: () => "Unread",
  Review: ({ review }) => `Review: ${review.verdict}`,
  Choice: ({ choice }) => `Choice: ${optionsOf(choice)}`,
  Submission: () => "Submission"
})

/** The Task page's start, when the director can start the task. */
export const startOf = (page: TaskPage) => Option.fromNullishOr(page.start)

export interface AppShape {
  readonly today: Effect.Effect<Today, E2eError>
  readonly task: (id: string) => Effect.Effect<TaskPage, E2eError>
}

/** Decodes a response's JSON text. */
type Decode<A> = (text: string) => Effect.Effect<A, Schema.SchemaError>
const json = <S extends Schema.Codec<unknown, unknown>>(schema: S) => Schema.decodeEffect(Schema.fromJsonString(schema))
const decodeToday: Decode<Today> = json(Today)
const decodeTask: Decode<TaskPage> = json(TaskPage)

/** The shadow app's API, as the director's page reads it. */
export class App extends Context.Service<App, AppShape>()("e2e/App") {
  static readonly layer = Layer.effect(
    App,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const base = (yield* World).app.site
      const read =
        <A>(what: string, decode: Decode<A>) =>
        (response: HttpClientResponse.HttpClientResponse) =>
          response.text.pipe(
            Effect.mapError((error) => new Unavailable({ what, cause: error.message })),
            Effect.flatMap((text): Effect.Effect<A, E2eError> =>
              response.status >= 300
                ? Effect.fail(new Mismatch({ message: `${what}: HTTP ${response.status}: ${text.slice(0, 500)}` }))
                : decode(text).pipe(Effect.mapError((error) => new Undecodable({ what, issue: error.message })))
            )
          )
      const get = <A>(path: string, decode: Decode<A>) =>
        client.get(`${base}${path}`).pipe(
          Effect.timeout("2 minutes"),
          Effect.mapError((error) => new Unavailable({ what: `GET ${path}`, cause: error.message })),
          Effect.flatMap(read(`GET ${path}`, decode))
        )
      return App.of({
        today: get("/api/today", decodeToday),
        task: (id) => get(`/api/tasks/${id}`, decodeTask)
      })
    })
  )
}

/** The ask on `task` in Today's list, when there is one. */
export const askOn = (asks: ReadonlyArray<Ask>, task: string) => Array.findFirst(asks, (ask) => ask.id === task)
