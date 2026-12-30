import { Array, Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"

type Columns = Readonly<Record<string, string | number>>

/** Table names and key columns are defined by State. All row values are bound parameters. */
export const table = <A, E extends Columns>(
  sql: SqlClient.SqlClient,
  name: string,
  keys: ReadonlyArray<keyof E & string>,
  row: Schema.Codec<A, E>
) => {
  const select = sql<E>`SELECT * FROM ${sql(name)} ORDER BY rowid`
  const decode = Schema.decodeUnknownOption(row)
  const read = Effect.gen(function* () {
    const rows = yield* select
    const values = Array.getSomes(rows.map((value) => decode(value)))
    const skipped = rows.length - values.length
    if (skipped > 0) yield* Effect.logWarning(`Skipped ${skipped} invalid rows in ${name}`)
    return values
  })
  const encode = Schema.encodeEffect(row)
  const where = (value: E) => sql.and(keys.map((key) => sql`${sql(key)} = ${value[key]}`))
  const keyOf = (value: E) => JSON.stringify(keys.map((key) => value[key]))

  const replace = Effect.fnUntraced(function* (values: ReadonlyArray<A>) {
    const before = new Map((yield* select).map((value) => [keyOf(value), value]))
    const after = new Map(
      (yield* Effect.forEach(values, (value) => encode(value))).map((value) => [keyOf(value), value])
    )
    for (const [key, value] of after) {
      const previous = before.get(key)
      if (previous === undefined) yield* sql`INSERT INTO ${sql(name)} ${sql.insert(value)}`
      else if (Object.keys(value).some((column) => value[column] !== previous[column]))
        yield* sql`UPDATE ${sql(name)} SET ${sql.update(value, keys)} WHERE ${where(value)}`
    }
    for (const [key, value] of before) if (!after.has(key)) yield* sql`DELETE FROM ${sql(name)} WHERE ${where(value)}`
  })

  return { read, replace }
}
