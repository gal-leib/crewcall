/**
 * The state database's copy before a migration raises its schema version, and putting it back: `state migrate` copies
 * the database before it migrates, and a rollback across the migration restores it, since the older release refuses a database newer than its own schema.
 */
import * as Fs from "node:fs"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Effect, Layer, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { databasePath, io, prepared, StateError, userVersion } from "../State.ts"
import { stateVersion } from "./Database.ts"

/** No database to work on yet. */
export class NoDatabase extends Schema.TaggedError<NoDatabase>()("NoDatabase", {
  file: Schema.String
}) {}

/** A client on the database as it is, whatever its version (`State` refuses one this checkout did not migrate). */
export const rawClient = Layer.unwrap(
  Effect.gen(function* () {
    const file = yield* databasePath
    if (!Fs.existsSync(file)) return yield* new NoDatabase({ file })
    return SqliteClient.layer({ filename: file, create: false }).pipe(
      Layer.provide(Layer.effectDiscard(prepared(file, false)))
    )
  })
)

/**
 * Copies the database beside itself (`state.db.v<version>.bak`, 0600) when this checkout's migrations would raise its
 * schema version: one consistent file, the WAL's committed pages included (`VACUUM INTO`), taken while writers run.
 * The copy's path, or none when no migration is due.
 */
export const backup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const version = yield* userVersion(sql)
  if (version >= stateVersion) return Option.none<string>()
  const target = `${yield* databasePath}.v${version}.bak`
  // VACUUM INTO writes only into a file that is missing or empty: an empty one made 0600 keeps the copy private.
  yield* io(`cannot prepare ${target}`, () => {
    Fs.rmSync(target, { force: true })
    Fs.closeSync(Fs.openSync(target, Fs.constants.O_CREAT | Fs.constants.O_EXCL | Fs.constants.O_WRONLY, 0o600))
  })
  yield* sql`VACUUM INTO ${target}`
  return Option.some(target)
})

/**
 * Puts a backup in the database's place, with no WAL beside it. Run with every writer stopped: a process that still
 * has the database open goes on writing to the file it replaced, and its writes are lost.
 */
export const restore = (backupFile: string) =>
  Effect.gen(function* () {
    const file = yield* databasePath
    if (!Fs.existsSync(backupFile)) return yield* new StateError({ message: `no backup at ${backupFile}`, cause: null })
    const temp = `${file}.restore.${process.pid}`
    yield* io(`cannot restore ${backupFile} to ${file}`, () => {
      Fs.copyFileSync(backupFile, temp)
      Fs.chmodSync(temp, 0o600)
      Fs.rmSync(`${file}-wal`, { force: true })
      Fs.rmSync(`${file}-shm`, { force: true })
      Fs.renameSync(temp, file)
    })
    return file
  })
