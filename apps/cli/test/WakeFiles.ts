/** What the CLI's tests start wake listeners with, the launches launch.sh records, and the wake registry the listeners keep. */
import { Database } from "bun:sqlite"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { programs } from "@orchestration/agents/Programs"
import { BoardId, Channel, Cursor, Profile, SessionId } from "@orchestration/core/Ids"
import { Pane, type Runtime } from "@orchestration/core/LaunchRecord"
import { State } from "@orchestration/core/State"
import { Launch } from "@orchestration/core/state/Launches"
import { DateTime, Effect, Option, Schema } from "effect"
import { until } from "../../../packages/core/test/LocalBoard.ts"
import { type Again, Registry } from "../src/Registry.ts"

export { migrate } from "../../../packages/core/test/LaunchRows.ts"

/** The wake CLI's entry. */
export const WAKE = Path.join(import.meta.dir, "../src/wake.ts")

/** The script the Stop hook runs it by. */
export const WAKE_SH = Path.join(import.meta.dir, "../../../scripts/wake.sh")

/** The shim scripts/wake.sh is: it runs this CLI under the name wake.sh. */
export const writeShim = (dir: string) => {
  const shim = Path.join(dir, "wake-shim.sh")
  Fs.writeFileSync(shim, `#!/bin/bash\nexec -a wake.sh "${process.execPath}" "${WAKE}" "$@"\n`, { mode: 0o755 })
  return shim
}

/** What a test says of a launch: its profile, and what differs from a Claude agent's in proj. */
interface Given {
  readonly profile: string
  readonly channel?: string
  readonly runtime?: Runtime
  /** The Board's cursor when the pane opened. */
  readonly cursor?: string
  /** When the pane was closed: open without. */
  readonly closed?: DateTime.Utc
}

/** A launch of the pane `block` with the Claude `session` (its `--session-id`), as `given` says it differs. */
const launchOf = (block: Pane, session: string, given: Given) => {
  const runtime = given.runtime ?? "claude"
  return {
    block,
    profile: Profile.make(given.profile),
    channel: Channel.make(given.channel ?? "proj"),
    runtime,
    rex_session: Option.none(),
    agent_session: programs[runtime].fixesSession ? Option.some(SessionId.make(session)) : Option.none<SessionId>(),
    title: given.profile,
    cwd: "/work",
    argv: [runtime],
    env: {},
    cursor: Option.map(Option.fromUndefinedOr(given.cursor), (cursor) => Cursor.make(cursor)),
    token_hash: Option.none(),
    resume: Option.none(),
    opened_at: DateTime.nowUnsafe(),
    model: Option.none(),
    cli: [],
    profile_version: Option.none(),
    closing_at: Option.none(),
    closed_at: Option.fromUndefinedOr(given.closed)
  }
}

/** What a test makes a launch of: the pane, and the Claude session its command line fixes. */
export type Launched = (block: Pane, session: string) => Launch

/** A worker's launch, on task 1 unless `given` says. */
export const workerLaunch =
  (given: Given & { readonly task?: string }): Launched =>
  (block, session) =>
    Launch.cases.worker.make({
      ...launchOf(block, session, given),
      role: "worker",
      task: BoardId.make(given.task ?? "1")
    })

/** A lead's launch. */
export const leadLaunch =
  (given: Given): Launched =>
  (block, session) =>
    Launch.cases.lead.make({ ...launchOf(block, session, given), role: "lead" })

/**
 * The launch of `pane`, opened with `session`, in the migrated state database `file`, as launch.sh records it: it
 * replaces the pane's launch, and the profile's open one elsewhere.
 */
export const writeLaunch = (file: string, pane: string, session: string, launched: Launched) => {
  const row = Schema.encodeSync(Launch)(launched(Schema.decodeUnknownSync(Pane)(pane), session))
  const columns = Object.keys(row)
  const db = new Database(file)
  try {
    db.run("PRAGMA busy_timeout = 5000")
    db.prepare(
      `INSERT OR REPLACE INTO launches (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
    ).run(...Object.values(row))
  } finally {
    db.close()
  }
}

/** Runs `effect` on the state database `file`. */
export const onState =
  (file: string) =>
  <A, E>(effect: Effect.Effect<A, E, State>): Promise<A> =>
    Effect.runPromise(effect.pipe(Effect.provide(State.layer(file))))

/** Runs `f` on the wake registry's tables in the state database `file`. */
export const onWake =
  (file: string) =>
  <A, E>(f: (wake: State["Service"]["wake"]) => Effect.Effect<A, E>): Promise<A> =>
    onState(file)(Effect.flatMap(Effect.service(State), ({ wake }) => f(wake)))

/** A database at `file` whose schema version is `version`, and nothing else. */
export const atVersion = (file: string, version: number) => {
  const db = new Database(file)
  db.run(`PRAGMA user_version = ${version}`)
  db.close()
}

/** A profile's wake registry, as the test reads and writes it: in the database `file`. */
export const registryIn = (file: string) => (profile: string) => {
  const registry = new Registry(profile)
  const run = onState(file)
  return {
    again: async () => Option.getOrUndefined(await run(registry.again())),
    listener: async () => Option.getOrUndefined(await run(registry.listener())),
    listening: () => run(registry.listening()),
    current: async () => Option.getOrUndefined(await run(registry.current()))?.pid,
    told: () => run(registry.told()),
    cancel: () => run(registry.cancel()),
    /** Binds `session` to the profile, whose next listener starts from `from`, as `lead.sh join` does. */
    join: (session: string, from: Again) => run(Effect.andThen(registry.bind(session), registry.handOver(from)))
  }
}

/** Waits until the listener `pid` listens as `profile` from its cursor on: what is posted from now on wakes it. */
export const untilListening = (file: string, profile: string, pid: number) =>
  until(`${pid} listens as ${profile}`, async () =>
    (await logRows(file, profile)).some((row) => row.pid === pid && row.line.startsWith("listening: "))
  )

/** What a profile's listeners logged in the state database `file`. */
export const logRows = (file: string, profile: string) => onWake(file)((tables) => tables.log(profile))

/** `logRows`, a line each. */
export const listenerLog = async (file: string, profile: string) =>
  (await logRows(file, profile)).map(({ at, pid, line }) => `${at} ${pid} ${line}`).join("\n")
