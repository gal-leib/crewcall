/**
 * Which Board agent a Claude or Codex session is, for the listener its Stop hook starts (`wake.sh --hook`). It comes
 * from what started the session, never from the model: the launch of its pane (REX_BLOCK) in the state database,
 * whose launch fixed its Claude session (a Codex launch fixes none: the pane's session is it), never a session the
 * agent started itself; else the binding `lead.sh join` left in the state database, which
 * is how a lead started by hand is known. A session with neither is not a Board agent. Reads the database with
 * `bun:sqlite`. Only a row or binding loads Effect for schema decoding.
 */
import type { SessionAgent } from "@orchestration/core/LaunchRecord"
import { databaseFile, readOnly } from "@orchestration/core/state/Database"
import { bound, sessionsAbove } from "./Sessions.ts"

/** Which Board agent a session is: core's `SessionAgent`, its type only, so this module loads no Effect. */
export type Agent = SessionAgent

export interface Places {
  /** The state database: the launches, the wake registry and the sessions' bindings. */
  readonly database: string
}

export const places = (): Places => ({ database: databaseFile() })

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)

/** The pane's launch in the database, its columns unchecked; undefined when it has none, or the database cannot say. */
const launchRow = (database: string, pane: string): unknown => {
  try {
    return (
      readOnly(database, (db) =>
        db
          .prepare(
            "SELECT profile, role, task, channel, cursor, agent_session, closed_at FROM launches WHERE block = ?"
          )
          .get(pane)
      ) ?? undefined
    )
  } catch {
    return undefined
  }
}

/** The Board agent the session `session` is, or `undefined` for every other session. */
export const agentOf = async (
  session: unknown,
  env: Readonly<Record<string, string | undefined>>,
  at: Places,
  /** Whether this session runs inside another one: a `codex exec` or `claude -p` the agent ran. */
  nested: () => boolean = () => sessionsAbove() > 1
): Promise<Agent | undefined> => {
  const id = str(session)
  const pane = str(env.REX_BLOCK)
  const row = pane === undefined ? undefined : launchRow(at.database, pane)
  if (row !== undefined && !nested()) {
    const { agentOfRow } = await import("./LaunchedAgent.ts")
    const launched = agentOfRow(row, session)
    if (launched !== undefined) return launched
  }
  if (id === undefined) return undefined
  const binding = bound(at.database, id)
  if (binding === undefined) return undefined
  const { boundAgent } = await import("./LaunchedAgent.ts")
  return boundAgent(binding.profile)
}
