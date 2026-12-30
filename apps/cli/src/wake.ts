/**
 * wake's entry: `scripts/wake.sh` runs this file under the name wake.sh (`wake.sh --help`).
 *
 * `--hook` is Claude Code's and Codex's Stop hook, which runs at the end of every turn of every Claude and Codex
 * session on the machine. So this file loads nothing but what tells whose session it is (Agent.ts: file reads and one
 * `bun:sqlite` query, about 10 ms; a pane with a launch decodes it with its Schema, loading Effect, about 0.1 s more,
 * which its agent's listener loads next anyway), and a session that is no Board agent ends here. Only an agent's hook,
 * and `--stop`, load the listener (Listener.ts, with Effect and the Board client: about 0.3 s): the hook's once the
 * state database is at this checkout's schema version (`migrated`).
 */
import * as Path from "node:path"
import { live } from "@orchestration/agents/Checkout"
import { field, readOnly, stateVersion, versionOf } from "@orchestration/core/state/Database"
import { agentOf, places } from "./Agent.ts"

/** How long the hook waits for deploy to migrate the state database to this checkout's schema version. */
const MIGRATION_WAIT = 10 * 60_000

/** Set in the hook this one runs again from the live release, which does not run it again. */
const RERUN = "WAKE_HOOK_RERUN"

/** Why the database is not at this checkout's version; `other`: it is at another checkout's, maybe the live one's. */
interface Unready {
  readonly why: string
  readonly other: boolean
}

/**
 * Waits until the state database is at this checkout's schema version: a hook newer than the database waits for
 * deploy's migration, never runs it (`state migrate` backs the database up first).
 */
const migrated = async (database: string): Promise<Unready | undefined> => {
  for (const until = Date.now() + MIGRATION_WAIT; ; await Bun.sleep(2000)) {
    let version: number
    try {
      version = versionOf(database)
    } catch (error) {
      return { why: `cannot read ${database}: ${String(error)}`, other: false }
    }
    if (version === stateVersion) return undefined
    if (version > stateVersion || Date.now() > until)
      return { why: `${database} is at schema version ${version}, this checkout's is ${stateVersion}`, other: true }
  }
}

/**
 * Runs the hook again from the live release, with the same input: a deploy migrated the database past this one's
 * version. Its exit status and its wake on stderr are the hook's.
 */
const rerun = (input: string, args: ReadonlyArray<string>): Promise<number> => {
  const entry = Path.join(live, "apps/cli/src/wake.ts")
  return Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", entry, ...args], {
    stdin: new TextEncoder().encode(input),
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, [RERUN]: "1" }
  }).exited
}

// The synchronous hook can warn the director even when Codex refuses every queued message. Count across
// replacement listeners, and clear the warning on the first successful delivery.
const queueStalled = (database: string, profile: string): boolean => {
  try {
    return readOnly(database, (db) => {
      const rows = db
        .prepare(
          `SELECT line FROM wake_log WHERE profile = ? AND line GLOB 'queue*'
        ORDER BY at DESC, id DESC LIMIT 3`
        )
        .all(profile)
      return rows.length === 3 && rows.every((row) => String(field(row, "line")).startsWith("queue failed,"))
    })
  } catch {
    return false
  }
}

const run = async (args: ReadonlyArray<string>): Promise<number> => {
  if (args[0] !== "--hook") return (await import("./Listener.ts")).main(args)
  const mode = args[1]
  if (args.length > 2 || (mode !== undefined && mode !== "--queue" && mode !== "--workers")) {
    process.stderr.write("usage: wake.sh --hook [--workers | --queue]\n")
    return 1
  }
  const text = process.stdin.isTTY ? "{}" : await Bun.stdin.text().catch(() => "{}")
  let input: { readonly session_id?: unknown; readonly hook_event_name?: unknown; readonly agent_id?: unknown } = {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === "object" && parsed !== null) input = parsed
  } catch {}
  const at = places()
  // A subagent's failure: the session's own turn goes on, or has its listener.
  if (input.hook_event_name === "StopFailure" && input.agent_id !== undefined) return 0
  const agent = await agentOf(input.session_id, process.env, at)
  if (agent === undefined) return 0
  // Codex runs both entries. Keep the synchronous one off the lead's wait, even during a migration.
  if (mode) {
    const { SessionAgent } = await import("@orchestration/core/LaunchRecord")
    if (mode === "--workers" && !SessionAgent.guards.Worker(agent)) {
      if (queueStalled(at.database, agent.profile)) {
        const systemMessage = `Board wakes stalled for ${agent.profile}. Check bun run state log ${agent.profile} and read the Board directly until delivery recovers.`
        process.stdout.write(JSON.stringify({ systemMessage }) + "\n")
      }
      if (SessionAgent.guards.Lead(agent)) return 0
    }
    if (mode === "--queue" && SessionAgent.guards.Worker(agent)) return 0
  }
  const unready = await migrated(at.database)
  if (unready !== undefined) {
    if (unready.other && process.env[RERUN] === undefined) return rerun(text, args)
    process.stderr.write(`wake.sh --hook: not listening as ${agent.profile}: ${unready.why}\n`)
    return 0
  }
  const session = typeof input.session_id === "string" ? input.session_id : undefined
  return (await import("./Listener.ts")).hook(agent, at, session, mode, input)
}

await run(process.argv.slice(2)).then(
  (status) => process.exit(status),
  (error) => {
    process.stderr.write(`${error}\n`)
    process.exit(1)
  }
)
