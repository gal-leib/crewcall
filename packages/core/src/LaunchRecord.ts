/**
 * What a launch is made of (a pane, a role, a runtime, the pane's environment), which the state database's rows share
 * (`state/Launches.ts`).
 */
import * as Crypto from "node:crypto"
import { Option, Schema } from "effect"
import { BoardId, Channel, Cursor, Profile, Runtime, SessionId, TokenHash } from "./Ids.ts"

export { isPane, Pane } from "./Pane.ts"
export { Runtime }

/** A lead, on its channel: its rows name no task. */
export const leadFields = { role: Schema.Literal("lead"), profile: Profile, channel: Channel }

/** A worker, on its task in its task's channel. */
export const workerFields = {
  role: Schema.Literal("worker"),
  profile: Profile,
  channel: Channel,
  task: BoardId
}

/** Who a launch starts: a lead or a worker, the role naming which, as its rows hold it. */
// Keyed by `role`, not `_tag` (`Schema.TaggedUnion`'s key): the rows a launch wrote say `role`. So are the other
// role-keyed unions here.
export const Agent = Schema.Union([Schema.Struct(leadFields), Schema.Struct(workerFields)]).pipe(
  Schema.toTaggedUnion("role")
)
export type Agent = typeof Agent.Type

/** Who a row names, and nothing else of it. */
export const agentOf: (agent: Agent) => Agent = Agent.match({
  lead: ({ role, profile, channel }) => ({ role, profile, channel }),
  worker: ({ role, profile, channel, task }) => ({ role, profile, channel, task })
})

/** What an agent is: the role its rows name. */
export const Role = Schema.Union([leadFields.role, workerFields.role])
export type Role = typeof Role.Type

/** The environment the pane's program started with: the Board it was launched on is its `BOARD_URL`. */
export const LaunchEnv = Schema.Record(Schema.String, Schema.String)

/** A session's ID as a hook is given it: none for one that is no session's. */
export const decodeSessionId = Schema.decodeUnknownOption(SessionId)

/**
 * Which Board agent a session is, as its Stop hook's listener takes it (apps/cli's `Agent.ts`): a launch's lead on its
 * channel or worker on its task, with the Board's cursor when the pane opened (where its first listener starts), or a
 * session bound by hand (`lead.sh join`), whose last listener says what it listens to.
 */
export const SessionAgent = Schema.TaggedUnion({
  Lead: { profile: Profile, channel: Channel, since: Schema.Option(Cursor) },
  Worker: { profile: Profile, task: BoardId, since: Schema.Option(Cursor) },
  Bound: { profile: Profile }
})
export type SessionAgent = typeof SessionAgent.Type

/** The agent a launch of `agent` makes a session, its first listener starting at `since`. */
export const sessionAgentOf = (agent: Agent, since: Option.Option<Cursor>): SessionAgent =>
  Agent.match(agent, {
    lead: ({ profile, channel }) => SessionAgent.cases.Lead.make({ profile, channel, since }),
    worker: ({ profile, task }) => SessionAgent.cases.Worker.make({ profile, task, since })
  })

/**
 * Whether `session` may be the one a launch fixed (`fixed`): it is, or either is unknown (a Codex launch fixes none).
 * A later session in the same pane, or one the agent started itself, is someone else.
 */
export const isLaunchedSession = (fixed: Option.Option<SessionId>, session: Option.Option<SessionId>): boolean =>
  Option.match(Option.all([fixed, session]), { onNone: () => true, onSome: ([a, b]) => a === b })

/** The columns of a `launches` row that say whether it is still a session's: `state/Launches.ts` spreads them too. */
export const launchedFields = {
  /** The Board's cursor before the pane opened, when it gave one. */
  cursor: Schema.OptionFromNullOr(Cursor),
  /** The Claude session its command line fixed; none for Codex. */
  agent_session: Schema.OptionFromNullOr(SessionId),
  /** When the pane was closed: a closed launch names no one. */
  closed_at: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString)
}
/**
 * The columns of a `launches` row (`state/Launches.ts`) the Stop hook reads (`Agent.ts`): who the launch is, and what
 * says whether it is still the session's. Here rather than beside `Launch`, so the hook loads no SQL module.
 */
export const HookLaunchRow = Schema.Union([
  Schema.Struct({ ...leadFields, ...launchedFields }),
  Schema.Struct({ ...workerFields, ...launchedFields })
]).pipe(Schema.toTaggedUnion("role"))
export type HookLaunchRow = typeof HookLaunchRow.Type

/** A token's SHA-256 in hex: what the database keeps of it, and the name of its handoff file. */
export const tokenHash = (token: string): TokenHash =>
  TokenHash.make(Crypto.createHash("sha256").update(token).digest("hex"))
