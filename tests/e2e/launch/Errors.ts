/** What can go wrong in a run, each with its data. */
import { Effect, Schema } from "effect"

/** The checkout does not do what the check says it does. */
export class Mismatch extends Schema.TaggedError<Mismatch>()("Mismatch", {
  message: Schema.String
}) {}

/** A condition the suite waits for does not hold yet: the one failure `Agents.poll` tries again. */
export class NotYet extends Schema.TaggedError<NotYet>()("NotYet", {
  message: Schema.String
}) {}

/** A wait ran past its limit: what it waited for, the limit, and what the last attempt said. */
export class TimedOut extends Schema.TaggedError<TimedOut>()("TimedOut", {
  what: Schema.String,
  limit: Schema.String,
  last: Schema.String
}) {
  override get message() {
    return `${this.what}: not within ${this.limit} (last: ${this.last})`
  }
}

/** A command the suite needed ran and exited otherwise than it must. */
export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", {
  command: Schema.String,
  code: Schema.Finite,
  said: Schema.String
}) {
  override get message() {
    return `${this.command} exited ${this.code}: ${this.said}`
  }
}

/** Something the suite reads (a command's JSON, a file, a row) is not of the shape it reads it with. */
export class Undecodable extends Schema.TaggedError<Undecodable>()("Undecodable", {
  what: Schema.String,
  issue: Schema.String
}) {
  override get message() {
    return `${this.what}: ${this.issue}`
  }
}

/** The suite could not do a step at all: start a process, read a file, reach an endpoint. */
export class Unavailable extends Schema.TaggedError<Unavailable>()("Unavailable", {
  what: Schema.String,
  cause: Schema.String
}) {
  override get message() {
    return `${this.what}: ${this.cause}`
  }
}

export type E2eError = Mismatch | NotYet | TimedOut | CommandFailed | Undecodable | Unavailable

export const mismatch = (message: string) => Effect.fail(new Mismatch({ message }))

/** `effect`'s error as `Undecodable` about `what`. */
export const undecodable =
  (what: string) =>
  <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, (error) => new Undecodable({ what, issue: error.message }))

/** `effect`'s error as `Unavailable` about `what`. */
export const unavailable =
  (what: string) =>
  <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, (error) => new Unavailable({ what, cause: error.message }))
