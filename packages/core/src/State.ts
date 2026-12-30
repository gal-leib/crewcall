import * as Fs from "node:fs"
import * as Path from "node:path"
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-bun"
import { Cause, Config, Context, DateTime, Effect, HashSet, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { type CheckSnapshot, Key, Said } from "./state/Checks.ts"
import { databaseFile, stateVersion } from "./state/Database.ts"
import { type Kept, KeptPr, prOf, StoredPr } from "./state/Follower.ts"
import { makeLaunches } from "./state/Launches.ts"
import { makeLimits } from "./state/Limits.ts"
import { makeListeners } from "./state/Listeners.ts"
import { migrations } from "./state/Migrations.ts"
import { table } from "./state/Rows.ts"

const Finding = Schema.Struct({
  key: Schema.fromJsonString(Key),
  task: Schema.String,
  seen_at: Schema.DateTimeUtcFromMillis,
  alerted: Schema.BooleanFromBit
})
const WatcherSaid = Schema.Struct({ key: Schema.fromJsonString(Said), task: Schema.String })
const Pr = Schema.Struct({ key: Schema.String, entry: Schema.fromJsonString(KeptPr) })
// Read with `last` apart, so a read GitHub's shape outgrew costs only that read.
const ReadPr = Schema.Struct({ key: Schema.String, entry: Schema.fromJsonString(StoredPr) })
const Owners = Schema.Struct({ key: Schema.String, tasks: Schema.fromJsonString(Schema.Array(Schema.String)) })
const Told = Schema.Struct({ key: Schema.String })
const Outbox = Schema.Struct({
  key: Schema.String,
  kind: Schema.Literal("reply"),
  to_id: Schema.String,
  text: Schema.String,
  tries: Schema.Int
})
const Looked = Schema.Struct({ channel: Schema.String, at: Schema.String })

export class StateError extends Schema.TaggedError<StateError>()("StateError", {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

/** A file operation of the state's, failing as a `StateError` that says what it was doing. */
export const io = <A>(message: string, run: () => A) =>
  Effect.try({ try: run, catch: (cause) => new StateError({ message, cause }) })

/** Opens (with `migrate`, creates) the database file as a private regular file, never through a link. */
export const prepared = (filename: string, migrate: boolean) =>
  Effect.try({
    try: () => {
      if (migrate) Fs.mkdirSync(Path.dirname(filename), { recursive: true, mode: 0o700 })
      const fd = Fs.openSync(
        filename,
        (migrate ? Fs.constants.O_CREAT : 0) | Fs.constants.O_RDWR | Fs.constants.O_NOFOLLOW | Fs.constants.O_NONBLOCK,
        0o600
      )
      try {
        if (!Fs.fstatSync(fd).isFile()) throw new Error("Expected a regular database file")
        Fs.fchmodSync(fd, 0o600)
      } finally {
        Fs.closeSync(fd)
      }
    },
    catch: (cause) => new StateError({ message: `Could not prepare ${filename}`, cause })
  })

/** The environment `state/Database`'s rule reads, through Config. */
const stateEnv = Config.all({
  ORCH_DB: Config.option(Config.String("ORCH_DB")),
  XDG_STATE_HOME: Config.option(Config.String("XDG_STATE_HOME"))
}).pipe(
  Config.map(({ ORCH_DB, XDG_STATE_HOME }) => ({
    ORCH_DB: Option.getOrUndefined(ORCH_DB),
    XDG_STATE_HOME: Option.getOrUndefined(XDG_STATE_HOME)
  }))
)
export const databasePath = Config.map(stateEnv, databaseFile)

/** The database's schema version (`PRAGMA user_version`). */
export const userVersion = (sql: SqlClient.SqlClient) =>
  SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ user_version: Schema.Int }),
    execute: () => sql`PRAGMA user_version`
  })(undefined).pipe(Effect.map(({ user_version }) => user_version))

const make = Effect.fnUntraced(function* (migrate: boolean) {
  const sql = yield* SqlClient.SqlClient
  yield* sql`PRAGMA foreign_keys = ON`
  if (migrate) yield* SqliteMigrator.run({ loader: migrations })

  const user_version = yield* userVersion(sql)
  if (user_version !== stateVersion) {
    return yield* new StateError({
      message: `State schema version ${user_version}; expected ${stateVersion}. Use the matching checkout to run bun run state migrate.`,
      cause: null
    })
  }

  const findings = table(sql, "watcher_findings", ["key"], Finding)
  const said = table(sql, "watcher_said", ["key"], WatcherSaid)
  const prs = table(sql, "follower_prs", ["key"], Pr)
  const readPrs = table(sql, "follower_prs", ["key"], ReadPr).read
  const owners = table(sql, "follower_owners", ["key"], Owners)
  const told = table(sql, "follower_told", ["key"], Told)
  const outbox = table(sql, "follower_outbox", ["key"], Outbox)

  const readChecks = sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* findings.read
      return {
        seen: rows.map(({ key, seen_at }) => ({ key, at: seen_at })),
        alerted: rows.filter(({ alerted }) => alerted).map(({ key }) => key),
        panes: (yield* said.read).map(({ key }) => key)
      }
    })
  )

  const writeChecks = Effect.fnUntraced(function* (snapshot: typeof CheckSnapshot.Type) {
    const alerted = HashSet.fromIterable(snapshot.alerted)
    yield* findings.replace(
      snapshot.seen.map(({ key, at }) => ({ key, task: key.task, seen_at: at, alerted: HashSet.has(alerted, key) }))
    )
    yield* said.replace(snapshot.panes.map((key) => ({ key, task: key.task })))
  })

  const readFollower = sql.withTransaction(
    Effect.gen(function* () {
      const dropped: Array<string> = []
      const snapshot: Kept = {
        prs: Object.fromEntries((yield* readPrs).map(({ key, entry }) => [key, prOf(key, entry, dropped)])),
        owners: Object.fromEntries((yield* owners.read).map(({ key, tasks }) => [key, tasks])),
        told: (yield* told.read).map(({ key }) => key),
        // The integer primary key gives enqueue order. Updating retry counts keeps that order.
        outbox: (yield* outbox.read).map(({ to_id, ...entry }) => ({ ...entry, to: to_id }))
      }
      if (dropped.length > 0) yield* Effect.logWarning(`Kept without what no longer decodes: ${dropped.join(", ")}`)
      return snapshot
    })
  )

  const writeFollower = Effect.fnUntraced(function* (snapshot: Kept) {
    yield* prs.replace(Object.entries(snapshot.prs).map(([key, entry]) => ({ key, entry })))
    yield* owners.replace(Object.entries(snapshot.owners).map(([key, tasks]) => ({ key, tasks })))
    yield* told.replace(snapshot.told.map((key) => ({ key })))
    yield* outbox.replace(
      snapshot.outbox.map(({ to, tries, ...entry }) => ({ ...entry, to_id: to, tries: tries ?? 0 }))
    )
  })

  const findLook = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Looked,
    execute: (channel) => sql`SELECT channel, at FROM last_looked WHERE channel = ${channel}`
  })
  const look = (channel: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const previous = Option.getOrNull(Option.map(yield* findLook(channel), ({ at }) => at))
        const at = DateTime.formatIso(yield* DateTime.now)
        yield* sql`INSERT INTO last_looked (channel, at) VALUES (${channel}, ${at})
          ON CONFLICT (channel) DO UPDATE SET at = excluded.at`
        return { previous, at }
      })
    )

  return {
    readChecks,
    saveChecks: (snapshot: typeof CheckSnapshot.Type) => sql.withTransaction(writeChecks(snapshot)),
    readFollower,
    saveFollower: (snapshot: Kept) => sql.withTransaction(writeFollower(snapshot)),
    look,
    /** The wake registry: listeners, wake points, session bindings and the listeners' log. */
    wake: makeListeners(sql),
    /** Who stopped on a usage limit. */
    limits: makeLimits(sql),
    /** The launches: each pane a launch opened, the live MCP tokens, and who is starting a task. */
    launches: makeLaunches(sql)
  }
})

export class State extends Context.Service<State, Effect.Success<ReturnType<typeof make>>>()(
  "@orchestration/core/State"
) {
  static readonly layer = (filename: string, migrate = false) =>
    Layer.effect(State, make(migrate)).pipe(
      Layer.provide(SqliteClient.layer({ filename, create: false })),
      Layer.provide(Layer.effectDiscard(prepared(filename, migrate)))
    )

  static readonly fromConfig = (migrate = false) =>
    Layer.unwrap(databasePath.pipe(Effect.map((file) => State.layer(file, migrate))))

  /** A database of no rows, in memory. */
  static readonly memory = Layer.effect(State, make(true)).pipe(
    Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
  )

  /**
   * The database for a run that only reads it (a review copy of the app): one it cannot open (none
   * there, or another checkout's version) reads as empty, and is said, so the run starts as it did before it read
   * the launches.
   */
  static readonly forReading = State.fromConfig().pipe(
    Layer.catchCause((cause) =>
      Layer.unwrap(
        Effect.logWarning(`cannot open the state database, so no launch is known: ${Cause.pretty(cause)}`).pipe(
          Effect.as(State.memory)
        )
      )
    )
  )
}
