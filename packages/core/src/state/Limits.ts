/**
 * The usage limits agents stopped on, in the `meta` table, one row per agent: its Stop hook writes it when a turn fails
 * on the limit and removes it when one goes well. It outlives the launch: a resumed agent waits for the same
 * reset. The watcher's alert to the director names whom it finds.
 */
import { Effect, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"
import { Profile } from "../Ids.ts"
import { Job } from "./Listeners.ts"

/** A usage limit as the failed turn named it: `weekly limit`, and when it resets, when that could be read. */
export const UsageLimit = Schema.Struct({
  name: Schema.String,
  until: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString)
})
export type UsageLimit = typeof UsageLimit.Type

export const Stopped = Schema.Struct({
  profile: Profile,
  job: Job,
  limit: UsageLimit,
  at: Schema.DateTimeUtcFromString
})
export type Stopped = typeof Stopped.Type

const Row = Schema.Struct({ key: Schema.String, value: Schema.fromJsonString(Stopped) })
const keyOf = (profile: Profile) => `limit/${profile}`

export const makeLimits = (sql: SqlClient.SqlClient) => {
  const put = SqlSchema.void({ Request: Row, execute: (row) => sql`INSERT OR REPLACE INTO meta ${sql.insert(row)}` })
  const all = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Row,
    execute: () => sql`SELECT key, value FROM meta WHERE key GLOB 'limit/*' ORDER BY key`
  })
  return {
    stop: (stopped: Stopped) => put({ key: keyOf(stopped.profile), value: stopped }),
    clear: (profile: Profile) => sql`DELETE FROM meta WHERE key = ${keyOf(profile)}`.pipe(Effect.asVoid),
    stopped: all(undefined).pipe(Effect.map((rows) => rows.map(({ value }) => value)))
  }
}
