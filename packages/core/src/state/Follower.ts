import { Result, Schema } from "effect"
import * as Pr from "../Pr.ts"

/** A write owed to the Board: kept with the state that caused it, and retried until it is done. */
export interface Pending {
  readonly kind: "reply"
  readonly to: string
  readonly text: string
  readonly key: string
  tries?: number
}

/** What the follower keeps across restarts. */
export interface Kept {
  readonly prs: Record<
    string,
    {
      last?: Pr.PrState
      thread?: string
      changed?: ReadonlyArray<string>
      readAt?: number
      unreadableReads?: number
      /** The status the root shows, without its read time: the root is edited when this changes. */
      shown?: string
      /** The head last read green: its green is told once, though a job runs again on it. */
      green?: string
    }
  >
  /** Each PR key and the tasks that named it at the last sync, its news going to the last one. */
  readonly owners: Record<string, ReadonlyArray<string>>
  /** What it already told a lead once: a label it could not read. */
  readonly told: ReadonlyArray<string>
  /** Writes owed to the Board, in order. */
  readonly outbox: Array<Pending>
}

// Names every field of a PR in `Kept`, and no other (`satisfies`): a field added to `Kept` alone would be dropped at
// every start.
export const StoredPr = Schema.Struct({
  last: Schema.optionalKey(Schema.Unknown),
  thread: Schema.optionalKey(Schema.String),
  changed: Schema.optionalKey(Schema.Array(Schema.String)),
  readAt: Schema.optionalKey(Schema.Finite),
  unreadableReads: Schema.optionalKey(Schema.Int),
  shown: Schema.optionalKey(Schema.String),
  green: Schema.optionalKey(Schema.String)
} satisfies Record<keyof Kept["prs"][string], unknown>)
export const KeptPr = Schema.Struct({ ...StoredPr.fields, last: Schema.optionalKey(Pr.PrState) })

/**
 * A kept PR as stored, its `last` read kept only when it decodes whole. One that does not is dropped alone, named with
 * its key and what is wrong in `dropped`; the entry's thread and the rest are kept, and the next read of it is a first
 * read: it tells its task nothing (what changed meanwhile is lost).
 */
export const prOf = (key: string, entry: typeof StoredPr.Type, dropped: Array<string>): typeof KeptPr.Type => {
  const { last, ...rest } = entry
  if (last === undefined) return rest
  const read = Schema.decodeUnknownResult(Pr.PrState)(last)
  if (Result.isSuccess(read)) return { ...rest, last: read.success }
  dropped.push(
    `${key} last (${read.failure.message
      .split("\n")
      .map((line) => line.trim())
      .join(" ")})`
  )
  return rest
}
