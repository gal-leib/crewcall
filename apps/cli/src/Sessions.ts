/**
 * What the Stop hook's entry reads before it knows the session is a Board agent (`Agent.ts`), free of Effect: it runs
 * at every turn end of every Claude and Codex session on the machine. The processes above this one (`statOf`,
 * `sessionsAbove`), and the state database's binding of a session `lead.sh join` bound (a lead started by hand has
 * no launch record), read with `bun:sqlite` (`bound`).
 */
import { statOf } from "@orchestration/core/Proc"
import { programs } from "@orchestration/core/Program"
import { field, readOnly } from "@orchestration/core/state/Database"

const commands = new Set<string>(Object.values(programs).map(({ command }) => command))

/**
 * How many agent sessions run above this process, counted from `pid` up. The Stop hook of a session an agent
 * started itself (a `codex exec`, a `claude -p`) runs under two: that session and the agent's.
 */
export const sessionsAbove = (pid = process.ppid, read = statOf): number => {
  let count = 0
  for (let depth = 0; depth < 64 && pid > 1; depth++) {
    const stat = read(pid)
    if (stat === undefined) break
    if (commands.has(stat.name)) count++
    pid = stat.parent
  }
  return count
}

/** What a session's binding holds: the profile it listens as. */
export interface Binding {
  readonly profile: string
}

const sessionId = /^[A-Za-z0-9_-]{1,128}$/

/**
 * The profile a session listens as (the `bindings` row `lead.sh join` left), read with `bun:sqlite`, read only, in one
 * query.
 */
export const bound = (database: string, session: string): Binding | undefined => {
  if (!sessionId.test(session)) return undefined
  let profile: unknown
  try {
    profile = readOnly(database, (db) =>
      field(db.prepare("SELECT profile FROM bindings WHERE agent_session = ?").get(session), "profile")
    )
  } catch {
    return undefined
  }
  return typeof profile === "string" && profile !== "" ? { profile } : undefined
}
