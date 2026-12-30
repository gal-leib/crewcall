/**
 * The names a launch, its record, its token and the Stop hook pass around, each with its format, defined once: a
 * Board ID, a profile, a channel, the Board's cursor, an agent's session and a token's hash. Schemas only: a module
 * free of Effect (the Stop hook's entry) takes their types with `import type`.
 */
import { Schema, Struct } from "effect"
import { programs } from "./Program.ts"

/** The program an agent runs in. */
export const Runtime = Schema.Literals(Struct.keys(programs))
export type Runtime = typeof Runtime.Type

/** A task's or a message's ID on the Board: the same task is always the same string, so the same step's key. */
export const BoardId = Schema.String.check(
  Schema.isPattern(/^[1-9]\d*$/u, { expected: "a Board ID, without #: 4254" })
).pipe(Schema.brand("BoardId"))
export type BoardId = typeof BoardId.Type
export const isBoardId = Schema.is(BoardId)

/** The Board's longest profile: it refuses a longer one only at its first claim or post, in a pane already open. */
export const PROFILE_MAX = 32

/** A profile a launch gives a pane: one the Board takes, `PROFILE_MAX` characters at most. */
export const Profile = Schema.NonEmptyString.check(
  Schema.makeFilter(
    (profile: string) =>
      profile.length <= PROFILE_MAX ||
      `profile ${profile} is ${profile.length} characters; the Board takes ${PROFILE_MAX} at most`,
    undefined,
    true
  )
).pipe(Schema.brand("Profile"))
export type Profile = typeof Profile.Type

/** A lead's Board profile. The worker launcher reserves the `-lead` suffix for leads. */
export const LeadProfile = Profile.check(Schema.isPattern(/^[a-z0-9][a-z0-9/-]*-lead$/u))
export const isLeadProfile = Schema.is(LeadProfile)

/** A channel's name: a lowercase letter first, or a path (a DM). */
export const Channel = Schema.String.check(
  Schema.makeFilter(
    (channel: string) => channel.includes("/") || ("a" <= channel.charAt(0) && channel.charAt(0) <= "z") || "channel?"
  )
).pipe(Schema.brand("Channel"))
export type Channel = typeof Channel.Type

/** Where the Board's log stands, as the Board gives it: a listener reads on from it. Opaque, never empty. */
export const Cursor = Schema.NonEmptyString.pipe(Schema.brand("Cursor"))
export type Cursor = typeof Cursor.Type

/** The ID of an agent's session: a UUID, as each program makes them and a launch fixes one (`--session-id`). */
export const SessionId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("SessionId"))
export type SessionId = typeof SessionId.Type

/** A Rex session's ID, as Rex names the session a pane is in. Opaque, never empty. */
export const RexSessionId = Schema.NonEmptyString.pipe(Schema.brand("RexSessionId"))
export type RexSessionId = typeof RexSessionId.Type

/** An MCP token's SHA-256, in hex: all that is kept of it, and the name of its handoff file. */
export const TokenHash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).pipe(Schema.brand("TokenHash"))
export type TokenHash = typeof TokenHash.Type

/** A new project's channel as its name gives it ("Toy shop" is `toy-shop`); its lead is `<channel>-lead`. */
export const channelNamed = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 20)
    .replace(/-+$/, "")
