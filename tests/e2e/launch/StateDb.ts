/**
 * Read-only looks into a state database the suite made (never the live one: the migration cases read a copy), through
 * core's `readOnly`: which tables it has, how many rows each, its schema version, and rows decoded with a Schema.
 * And a copy of a database taken whole.
 */

import * as Path from "node:path"
import { readOnly, versionOf } from "@orchestration/core/state/Database"
import { Array, Effect, FileSystem, Option, Schema } from "effect"
import { Unavailable, unavailable, undecodable } from "./Errors.ts"

/** Rows of `sql` with `params`, as SQLite gives them; `Unavailable` when the database cannot be read. */
const query = (file: string, sql: string, params: ReadonlyArray<string>) =>
  Effect.try({
    try: () => readOnly(file, (db) => db.query(sql).all(...params)),
    catch: (cause) => new Unavailable({ what: `${file}: ${sql}`, cause: String(cause) })
  })

/** Rows of `sql` with `params`, decoded with `schema`. */
export const rows = <S extends Schema.Decoder<unknown>>(
  file: string,
  schema: S,
  sql: string,
  ...params: Array<string>
) =>
  Effect.flatMap(query(file, sql, params), (found) =>
    Schema.decodeEffect(Schema.Array(schema))(found).pipe(undecodable(`${file}: ${sql}`))
  )

const Named = Schema.Struct({ name: Schema.String })
const Counted = Schema.Struct({ n: Schema.Finite })

/** Each table's row count, and the schema version (`user_version`). */
export const census = (file: string) =>
  Effect.gen(function* () {
    const names = yield* rows(file, Named, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    const counts = yield* Effect.forEach(names, ({ name }) =>
      Effect.map(
        rows(file, Counted, `SELECT count(*) AS n FROM "${name}"`),
        (counted) => [name, Option.match(Array.head(counted), { onNone: () => 0, onSome: ({ n }) => n })] as const
      )
    )
    const version = yield* Effect.try({
      try: () => versionOf(file),
      catch: (cause) => new Unavailable({ what: `${file}: user_version`, cause: String(cause) })
    })
    return { version, counts: new Map(counts) }
  })

/** `source` copied whole through SQLite (a consistent snapshot, its WAL included) to `to`; `source` only read. */
export const copy = (source: string, to: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const image = yield* Effect.try({
      try: () => readOnly(source, (db) => db.serialize()),
      catch: (cause) => new Unavailable({ what: source, cause: String(cause) })
    })
    yield* fs.makeDirectory(Path.dirname(to), { recursive: true }).pipe(unavailable(to))
    yield* fs.writeFile(to, image).pipe(unavailable(to))
  })
