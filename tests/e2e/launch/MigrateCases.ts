/**
 * The state database's migrations: the checkout's own `state migrate` on copies of the live database and of the newest
 * backup a deploy left from an older schema version (both only read). Each must reach the checkout's head with the
 * steps and schema of a database it made itself and with every row of the tables it keeps, and the checkout must read
 * every row back.
 */
import * as Path from "node:path"
import { Array, Effect, Equal, FileSystem, Option, Order, Record, Schema } from "effect"
import { CommandFailed, mismatch, unavailable, undecodable } from "./Errors.ts"
import { type Group, proved, Recorder } from "./Report.ts"
import * as Run from "./Run.ts"
import * as StateDb from "./StateDb.ts"
import { type StateHome, stateHome, World } from "./World.ts"

const group: Group = "state migrations"

/** What the checkout read of a database, through its own `State`: rows per store. */
const Read = Schema.Struct({
  findings: Schema.Finite,
  said: Schema.Finite,
  prs: Schema.Finite,
  owners: Schema.Finite,
  told: Schema.Finite,
  outbox: Schema.Finite,
  listeners: Schema.Finite,
  wakePoints: Schema.Finite,
  bindings: Schema.Finite
})
type Read = typeof Read.Type
const decodeRead = Schema.decodeEffect(Schema.fromJsonString(Read))

/** The table each store of `Read` is kept in: what the checkout reads of it is every row it has. */
const tableOf: Readonly<Record<keyof Read, string>> = {
  findings: "watcher_findings",
  said: "watcher_said",
  prs: "follower_prs",
  owners: "follower_owners",
  told: "follower_told",
  outbox: "follower_outbox",
  listeners: "listeners",
  wakePoints: "wake_points",
  bindings: "bindings"
}

/** The checkout's read of every store, run as `bun -e` in its apps/cli (where its packages resolve). */
const readBack = `
import { State } from "@orchestration/core/State"
import { Effect } from "effect"
const program = Effect.gen(function* () {
  const state = yield* State
  const checks = yield* state.readChecks
  const follower = yield* state.readFollower
  console.log(JSON.stringify({
    findings: checks.seen.length,
    said: checks.panes.length,
    prs: Object.keys(follower.prs).length,
    owners: Object.keys(follower.owners).length,
    told: follower.told.length,
    outbox: follower.outbox.length,
    listeners: (yield* state.wake.listeners).length,
    wakePoints: (yield* state.wake.wakePoints).length,
    bindings: (yield* state.wake.bindings).length
  }))
})
await Effect.runPromise(program.pipe(Effect.provide(State.fromConfig())))
`

const readWords = (read: Read) => Array.map(Record.toEntries(read), ([store, n]) => `${store} ${n}`).join(", ")

/** The table Effect's SQL migrator keeps the applied migrations in. */
const LEDGER = "effect_sql_migrations"
const Step = Schema.Struct({ migration_id: Schema.Finite, name: Schema.String })
const SchemaObject = Schema.Struct({ type: Schema.String, name: Schema.String, sql: Schema.NullOr(Schema.String) })

const Digits = Schema.String.check(Schema.isPattern(/^\d+$/))
const readBackup = Schema.decodeUnknownOption(Schema.TemplateLiteralParser(["state.db.v", Digits, ".bak"]))

/** The newest backup a deploy left in `dir` from before schema version `head`. */
const backupBefore = (dir: string, head: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const names = yield* fs.readDirectory(dir).pipe(unavailable(dir))
    const versions = Array.getSomes(
      Array.map(names, (name) => Option.map(readBackup(name), ([, version]) => Number(version)))
    )
    const older = Array.sort(
      Array.filter(versions, (version) => version < head),
      Order.Number
    )
    return Option.map(Array.last(older), (version) => `state.db.v${version}.bak`)
  })

export const all = Effect.gen(function* () {
  const world = yield* World
  const rec = yield* Recorder
  const { version: head } = yield* StateDb.census(world.state.db)
  const liveDir = Path.join(world.settings.liveState, "orchestration")

  /** The steps `db` recorded and the schema they made. */
  const madeOf = (db: string) =>
    Effect.all({
      steps: StateDb.rows(db, Step, `SELECT migration_id, name FROM ${LEDGER} ORDER BY migration_id`),
      schema: StateDb.rows(db, SchemaObject, "SELECT type, name, sql FROM sqlite_master ORDER BY name, type")
    })
  const countOf = (counts: ReadonlyMap<string, number>, table: string) =>
    Option.getOrElse(Option.fromUndefinedOr(counts.get(table)), () => 0)

  /** The checkout's `state migrate` on `on`: the head's version, steps and schema, with every row of the tables kept. */
  const migrate = (on: StateHome) =>
    Effect.gen(function* () {
      const before = yield* StateDb.census(on.db)
      const ran = yield* world.stateCommand(["migrate"], on)
      if (ran.code !== 0)
        return yield* new CommandFailed({ command: "state migrate", code: ran.code, said: Run.printed(ran) })
      const now = yield* StateDb.census(on.db)
      if (now.version !== head) return yield* mismatch(`schema version ${before.version} → ${now.version}, not ${head}`)
      const [made, fresh] = yield* Effect.all([madeOf(on.db), madeOf(world.state.db)])
      if (!Equal.equals(made, fresh))
        return yield* mismatch("its migration steps or its schema differ from a database the checkout made")
      const counts = Array.map([...now.counts], ([table, n]) => `${table} ${before.counts.get(table) ?? "–"}→${n}`)
      const dropped = Array.filter([...before.counts], ([table]) => !now.counts.has(table))
      const gone = Array.map(dropped, ([table, n]) => `${table} ${n}→dropped`)
      const changed = Array.filter(
        [...before.counts],
        ([table, n]) =>
          table !== LEDGER && Option.exists(Option.fromUndefinedOr(now.counts.get(table)), (kept) => kept !== n)
      )
      if (Array.isReadonlyArrayNonEmpty(changed)) return yield* mismatch(`rows changed: ${counts.join(", ")}`)
      return proved(`schema version ${before.version} → ${head}; rows: ${[...counts, ...gone].join(", ")}`)
    })

  /** The checkout's read of every store of `on`: every row of each store's table. */
  const readOf = (on: StateHome) =>
    Effect.gen(function* () {
      const said = yield* Run.run(
        process.execPath,
        ["--cwd", Path.join(world.checkout, "apps", "cli"), "-e", readBack],
        {
          env: { ...world.env, XDG_STATE_HOME: on.home, ORCH_DB: on.db },
          limit: "1 minute"
        }
      )
      if (said.code !== 0)
        return yield* new CommandFailed({ command: "the checkout's read", code: said.code, said: Run.printed(said) })
      const read = yield* decodeRead(said.out.trim()).pipe(undecodable(`the read printed ${said.out}`))
      const { counts } = yield* StateDb.census(on.db)
      const short = Array.filter(
        Record.toEntries(tableOf),
        ([store, table]) => !Option.contains(Record.get(read, store), countOf(counts, table))
      )
      return Array.isReadonlyArrayNonEmpty(short)
        ? yield* mismatch(
            `read ${readWords(read)}; the tables hold ${Array.map(short, ([store, table]) => `${store} ${countOf(counts, table)}`).join(", ")}`
          )
        : proved(readWords(read))
    })

  const backup = yield* backupBefore(liveDir, head)
  yield* Effect.forEach(["state.db", ...Option.toArray(backup)], (name) =>
    Effect.gen(function* () {
      const on = stateHome(Path.join(world.root, `from-${name}`))
      const migrated = yield* rec.check(
        {
          group,
          name: `state migrate on a copy of the live ${name}: the checkout's head, every row of its tables kept`
        },
        Effect.andThen(StateDb.copy(Path.join(liveDir, name), on.db), migrate(on))
      )
      yield* rec.after(
        { step: `the migration of ${name}`, value: migrated },
        { group, name: `the checkout reads every row of the migrated ${name}` },
        () => readOf(on)
      )
    })
  )
})
