/**
 * Decode a launch row or hand binding only after the hook finds one in SQLite.
 */
import { Profile } from "@orchestration/core/Ids"
import {
  decodeSessionId,
  HookLaunchRow,
  isLaunchedSession,
  SessionAgent,
  sessionAgentOf
} from "@orchestration/core/LaunchRecord"
import { Option, Schema } from "effect"

const decodeRow = Schema.decodeUnknownOption(HookLaunchRow)
const decodeProfile = Schema.decodeUnknownOption(Profile)

/**
 * The agent a `launches` row names, if `session` (the hook's, as it was given) is the one its launch fixed: none for a
 * row of another shape, or a closed launch.
 */
export const agentOfRow = (row: unknown, session: unknown): SessionAgent | undefined => {
  const id = decodeSessionId(session)
  return Option.getOrUndefined(
    decodeRow(row).pipe(
      Option.filter((launch) => Option.isNone(launch.closed_at) && isLaunchedSession(launch.agent_session, id)),
      Option.map((launch) => sessionAgentOf(launch, launch.cursor))
    )
  )
}

/** A session bound by hand, as its binding names its profile: none for a profile the Board would not take. */
export const boundAgent = (profile: string): SessionAgent | undefined =>
  Option.getOrUndefined(Option.map(decodeProfile(profile), (profile) => SessionAgent.cases.Bound.make({ profile })))
