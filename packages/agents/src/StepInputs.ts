/**
 * What the Board steps' input Schemas share (LeadSteps.ts, WorkerSteps.ts). A check JSON Schema cannot say for every
 * client, one across fields above all, stays out of it (`rule`), so a tool's input stays a plain object, which every
 * MCP client takes; the description says the rule, and decoding enforces it.
 */
import { BoardError } from "@orchestration/core"
import { BoardId, isBoardId, Profile, PROFILE_MAX } from "@orchestration/core/Ids"
import { Effect, Iterable, Predicate, Schema } from "effect"
import { CliError } from "effect/cli"
import type { GitHubError } from "./GitHub.ts"

export { isLeadProfile, LeadProfile } from "@orchestration/core/Ids"
export { keysOf } from "@orchestration/core/PostKey"
export { BoardId, isBoardId, Profile }

/**
 * An error's sentence with what caused it: `message`, then the cause's own message. A cause that says nothing (a
 * typed error with no message of its own, as the state database's `ProfileOpen`) adds nothing.
 */
export const withCause = (message: string, cause: unknown): string =>
  Predicate.isError(cause) && cause.message !== "" ? `${message}: ${cause.message}` : message

/** A step's refusal, lead's or worker's: lead.sh prints its sentence, and the MCP endpoint answers it as an error. */
export class LeadError extends Schema.TaggedError<LeadError>()("LeadError", {
  message: Schema.String,
  /** What failed under it, when something did: a read of the state database, say. */
  cause: Schema.optionalKey(Schema.Defect())
}) {
  override get [CliError.userMessage]() {
    return withCause(this.message, this.cause)
  }
}

export const fromGitHub = ({ message, cause }: GitHubError): LeadError =>
  new LeadError(cause === undefined ? { message } : { message, cause })

export const refuse = (message: string) => Effect.fail(new LeadError({ message }))

/** A Board failure, as an agent reads it: each step maps its Board calls' errors with this, once. */
export const fromBoard = <A, E, R>(self: Effect.Effect<A, E | BoardError, R>): Effect.Effect<A, E | LeadError, R> =>
  Effect.mapError(self, (error) =>
    error instanceof BoardError
      ? new LeadError({ message: `the Board refused ${error.operation}: ${error.message}` })
      : error
  )

/** No input: `Tool.EmptyParams`, without loading all of `effect/ai` on every lead.sh command. */
export const NoInput = Schema.Record(Schema.String, Schema.Never)

/** Words, never blank. */
const nonBlankText = Schema.makeFilter((text: string) => text.trim().length > 0, {
  expected: "nonblank words",
  toJsonSchema: () => ({ minLength: 1 })
})
export const Words = Schema.String.check(nonBlankText)

/** A check made when decoding and left out of the JSON Schema (`[{}, true]`: looser, never wrong). */
export const rule = <T>(holds: (input: T) => boolean, expected: string) =>
  Schema.makeFilter(holds, { expected, toJsonSchema: () => [{}, true] })

/** What `WorkerProfile` takes, in words: its description, and its refusal. */
export const workerProfileRule =
  "<project>-<slug>: lowercase words joined by single hyphens, starting with a letter, 32 characters at most, " +
  "no task number as its last word, not ending in -lead"

const letter = (c: string) => c >= "a" && c <= "z"
const digit = (c: string) => c >= "0" && c <= "9"

/**
 * A worker's profile, as `launch.sh worker` takes it and the Board then accepts: `<project>-<slug>`, lowercase words
 * joined by single hyphens, a letter first, no task number as its last word, and 32 characters at most (the Board's
 * profile rule), and never a lead's (`-lead`). `launch.sh worker` checks its profile with this, so a start can check
 * it before its first write.
 */
export const WorkerProfile = Profile.check(
  Schema.makeFilter(
    (profile: string) => {
      const words = profile.split("-")
      const malformed =
        "Expected a worker's profile, <project>-<slug>: lowercase words joined by single hyphens, a letter first"
      if (!letter(profile.charAt(0)) || words.length < 2) return malformed
      if (words.some((word) => !word || Iterable.some(word, (c) => !letter(c) && !digit(c)))) return malformed
      const last = words.at(-1) ?? ""
      if (!Iterable.some(last, letter)) return "Expected a worker's profile with no task number as its last word"
      if (last === "lead") return "Expected a worker's profile, not a lead's"
      return true
    },
    { toJsonSchema: () => ({ maxLength: PROFILE_MAX }) }
  )
).annotate({ description: `the worker's profile, ${workerProfileRule}: proj-lease-research` })
export type WorkerProfile = typeof WorkerProfile.Type

/** Exactly one of two optional fields. */
export const oneOf = <K extends string>(a: K, b: K) =>
  rule<Partial<Record<K, unknown>>>(
    (input) => (input[a] === undefined) !== (input[b] === undefined),
    `${a} or ${b}, not both`
  )
