import { Schema } from "effect"

export const Key = Schema.TaggedUnion({
  Unheard: { task: Schema.String, who: Schema.String, ref: Schema.String },
  // A write with no profile, alerted as NO PROFILE. The tag is in saved state.
  Owner: { task: Schema.String, message: Schema.String }
})
export type Key = typeof Key.Type

const StuckCause = Schema.Literals(["step", "busy"])

// The retired silence alerts remain decodable in SQLite.
export const Said = Schema.TaggedUnion({
  Unheard: Key.cases.Unheard.fields,
  Owner: Key.cases.Owner.fields,
  Blocked: { task: Schema.String },
  Crashed: { task: Schema.String, launch: Schema.OptionFromOptionalKey(Schema.String) },
  Idle: { task: Schema.String },
  Stuck: { task: Schema.String, cause: StuckCause, since: Schema.DateTimeUtcFromMillis }
})
export type Said = typeof Said.Type

const Seen = Schema.Struct({ key: Key, at: Schema.DateTimeUtcFromMillis })

export const CheckSnapshot = Schema.Struct({
  seen: Schema.Array(Seen),
  alerted: Schema.Array(Key),
  panes: Schema.Array(Said)
})
