/**
 * The wake registry's tables: `listeners` (each profile's newest listener), `wake_points` (what that listener listened
 * to and where it stopped, which the next one goes on from), `bindings` (the profile a Claude or Codex session listens
 * as, for a lead started by hand) and `wake_log` (what each listener did). A row does not say whether its process still
 * runs: `/proc` does.
 */
import { DateTime, Effect, Option, Schema } from "effect"
import { type SqlClient, SqlSchema, type Statement } from "effect/sql"
import { isRunning } from "../Proc.ts"

/** What an agent's listener listens to: a lead's channels, or a worker's task. */
export const Job = Schema.TaggedUnion({
  Lead: { channels: Schema.Array(Schema.String) },
  Worker: { task: Schema.String }
})
export type Job = typeof Job.Type

/** Where a profile's newest listener stopped: what it listened to, and the cursor it goes on from. */
export const Again = Schema.Struct({ job: Job, cursor: Schema.String })
export type Again = typeof Again.Type

/**
 * A profile's registered listener: its pid, when it started (clock ticks since boot, from `/proc/<pid>/stat`) and the
 * boot it started in, which together name one process for good.
 */
export const Listener = Schema.Struct({
  profile: Schema.String,
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  started: Schema.String,
  boot: Schema.String,
  by_hook: Schema.BooleanFromBit,
  /** The Claude or Codex session it listens for. */
  agent_session: Schema.NullOr(Schema.String),
  /** Its pane: REX_BLOCK. */
  pane: Schema.NullOr(Schema.String),
  /** Stopped by `wake.sh --stop`. */
  cancelled: Schema.BooleanFromBit,
  registered_at: Schema.String
})
export type Listener = typeof Listener.Type

/** Whether it is a Stop hook's, running in `pane` for its conversation `session`. */
export const listensIn = (row: Listener, pane: string, session: string) =>
  row.by_hook && !row.cancelled && row.pane === pane && row.agent_session === session && isRunning(row)

const JobJson = Schema.fromJsonString(Job)
const PointRow = Schema.Struct({
  profile: Schema.String,
  job: Schema.NullOr(JobJson),
  cursor: Schema.NullOr(Schema.String),
  failing: Schema.Int,
  at: Schema.String
})

/** A profile's wake point: where its newest listener stopped (none before one did), and how often it told of failing. */
export interface WakePoint {
  readonly profile: string
  readonly again: Option.Option<Again>
  /** How many times its listeners told their agent that their wait only fails. */
  readonly failing: number
  /** When `again` was written. */
  readonly at: string
}

const pointOf = ({ profile, job, cursor, failing, at }: typeof PointRow.Type): WakePoint => ({
  profile,
  again: job === null || cursor === null ? Option.none() : Option.some({ job, cursor }),
  failing,
  at
})

export const Binding = Schema.Struct({
  agent_session: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  profile: Schema.String,
  bound_at: Schema.String
})

export const LogLine = Schema.Struct({ pid: Schema.Int, at: Schema.String, line: Schema.String })
export type LogLine = typeof LogLine.Type

const Profile = Schema.String

const now = Effect.map(DateTime.now, DateTime.formatIso)

export const makeListeners = (sql: SqlClient.SqlClient) => {
  const findListener = SqlSchema.findOneOption({
    Request: Profile,
    Result: Listener,
    execute: (profile) => sql`SELECT * FROM listeners WHERE profile = ${profile}`
  })
  const allListeners = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Listener,
    execute: () => sql`SELECT * FROM listeners ORDER BY profile`
  })
  const putListener = SqlSchema.void({
    Request: Listener,
    execute: (row) => sql`INSERT OR REPLACE INTO listeners ${sql.insert(row)}`
  })
  const findPoint = SqlSchema.findOneOption({
    Request: Profile,
    Result: PointRow,
    execute: (profile) => sql`SELECT profile, job, cursor, failing, at FROM wake_points WHERE profile = ${profile}`
  })
  const allPoints = SqlSchema.findAll({
    Request: Schema.Void,
    Result: PointRow,
    execute: () => sql`SELECT profile, job, cursor, failing, at FROM wake_points ORDER BY profile`
  })
  const encodeJob = Schema.encodeEffect(JobJson)
  const allBindings = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Binding,
    execute: () => sql`SELECT * FROM bindings ORDER BY profile`
  })
  const putBinding = SqlSchema.void({
    Request: Binding,
    execute: (row) => sql`INSERT INTO bindings ${sql.insert(row)}`
  })
  const logOf = SqlSchema.findAll({
    Request: Profile,
    Result: LogLine,
    execute: (profile) => sql`SELECT pid, at, line FROM wake_log WHERE profile = ${profile} ORDER BY id`
  })
  /** Whether `pid` is `profile`'s registered listener: the condition of every write a replaced listener must not make. */
  const registered = (profile: string, pid: number) =>
    sql`EXISTS (SELECT 1 FROM listeners WHERE profile = ${profile} AND pid = ${pid})`
  /** Writes `again` as `profile`'s wake point when `when` holds; whether it did. */
  const putPoint = Effect.fnUntraced(function* (profile: string, again: Again, when: Statement.Fragment) {
    const job = yield* encodeJob(again.job)
    const at = yield* now
    const rows = yield* sql`INSERT INTO wake_points (profile, job, cursor, at)
      SELECT ${profile}, ${job}, ${again.cursor}, ${at} WHERE ${when}
      ON CONFLICT (profile) DO UPDATE SET job = excluded.job, cursor = excluded.cursor, at = excluded.at
      RETURNING profile`
    return rows.length > 0
  })

  return {
    /** Runs `effect` as one write transaction (BEGIN IMMEDIATE): what it reads stays true until it commits. */
    transaction: sql.withTransaction,

    /** The profile's registered listener, live or not. */
    listener: findListener,
    listeners: allListeners(undefined),

    /**
     * Registers `listener` as its profile's, and gives the one it replaces. Rows from another boot go first: their
     * pids name nothing now.
     */
    register: (listener: Listener) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM listeners WHERE boot <> ${listener.boot}`
          const old = yield* findListener(listener.profile)
          yield* putListener(listener)
          return old
        })
      ),

    /** Removes the registration only while it still names `pid`: a newer listener may already own it. */
    unregister: (profile: string, pid: number) =>
      sql`DELETE FROM listeners WHERE profile = ${profile} AND pid = ${pid}`.pipe(Effect.asVoid),

    /** Marks `pid`, while it is the profile's listener, as stopped by `wake.sh --stop`. */
    cancel: (profile: string, pid: number) =>
      sql`UPDATE listeners SET cancelled = 1 WHERE profile = ${profile} AND pid = ${pid}`.pipe(Effect.asVoid),

    wakePoint: (profile: string) => findPoint(profile).pipe(Effect.map(Option.map(pointOf))),
    wakePoints: allPoints(undefined).pipe(Effect.map((rows) => rows.map(pointOf))),

    /** Records where `pid` stopped, while it is still the profile's listener: a replaced one leaves it. */
    remember: (profile: string, pid: number, again: Again) => putPoint(profile, again, registered(profile, pid)),

    /** Records where the profile's next listener starts, whoever listens now (`lead.sh join`). */
    handOver: (profile: string, again: Again) => putPoint(profile, again, sql.literal("1")).pipe(Effect.asVoid),

    /** Sets how often the profile's listeners told of failing, while `pid` is still its listener; 0 forgets it. */
    setFailing: Effect.fnUntraced(function* (profile: string, pid: number, failing: number) {
      const at = yield* now
      yield* sql`INSERT INTO wake_points (profile, failing, at)
        SELECT ${profile}, ${failing}, ${at} WHERE ${registered(profile, pid)}
        ON CONFLICT (profile) DO UPDATE SET failing = excluded.failing`
    }),

    /** Counts one more telling of failing, while `pid` is still the profile's listener. */
    failed: Effect.fnUntraced(function* (profile: string, pid: number) {
      const at = yield* now
      yield* sql`INSERT INTO wake_points (profile, failing, at)
        SELECT ${profile}, 1, ${at} WHERE ${registered(profile, pid)}
        ON CONFLICT (profile) DO UPDATE SET failing = wake_points.failing + 1`
    }),

    /** Binds a Claude or Codex session to `profile`: one session per profile, so a newer one takes it over. */
    bind: (session: string, profile: string) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM bindings WHERE agent_session = ${session} OR profile = ${profile}`
          yield* putBinding({ agent_session: session, profile, bound_at: yield* now })
        })
      ),

    /** The profile a session listens as. */
    bindings: allBindings(undefined),

    /** Forgets a session's binding: it stopped listening on purpose (`wake.sh --stop`). */
    unbind: (session: string) => sql`DELETE FROM bindings WHERE agent_session = ${session}`.pipe(Effect.asVoid),

    /** Adds a line to what `pid`, the profile's listener, did. */
    note: Effect.fnUntraced(function* (profile: string, pid: number, line: string) {
      const at = yield* now
      yield* sql`INSERT INTO wake_log (profile, pid, at, line) VALUES (${profile}, ${pid}, ${at}, ${line})`
    }),
    log: logOf,

    /** Forgets every log line from before `before`. */
    prune: (before: DateTime.Utc) =>
      sql`DELETE FROM wake_log WHERE at < ${DateTime.formatIso(before)}`.pipe(Effect.asVoid)
  }
}
