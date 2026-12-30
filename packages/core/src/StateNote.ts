/**
 * A project's state note: the `state=current` message its lead rewrites in place when the project's direction or
 * what is stuck changes. `read` takes it from the note's `owner-note` block (`Owner`), the text around the block being
 * the lead's own notes. A note without the block is FreeText: the lead's working note, not written for the director. What the
 * Board already says (whether the project waits on the director, what is worked on, what landed) is not in the note: `Today`
 * reads it from the tasks.
 */
import { Option, Schema } from "effect"
import type { Message } from "./Domain.ts"
import * as Owner from "./Owner.ts"

export const StateWord = Schema.Literals(["Waiting on you", "Stuck", "Moving", "Quiet"])
export type StateWord = typeof StateWord.Type

export const StructuredNote = Schema.Struct({
  direction: Schema.String,
  stuck: Schema.Array(Schema.String),
  next: Schema.NullOr(Schema.String),
  leadNotes: Schema.NullOr(Schema.String)
})
export type StructuredNote = typeof StructuredNote.Type

export const NoteBody = Schema.TaggedUnion({
  Structured: StructuredNote.fields,
  // One its lead left untouched too long to speak for the project (`isStale`).
  Old: StructuredNote.fields,
  FreeText: {
    text: Schema.String
  }
})
export type NoteBody = typeof NoteBody.Type

/** A state note: its block when it carries one, else free text. */
export const read = (message: Pick<Message, "text" | "blocks">): NoteBody =>
  Option.match(Owner.noteOf(message), {
    onNone: () => NoteBody.cases.FreeText.make({ text: message.text }),
    onSome: (note) => {
      const around = Owner.prose(message.text)
        .replace(/^#{1,6}\s*lead notes\s*\n/i, "")
        .trim()
      return NoteBody.cases.Structured.make({
        direction: note.direction,
        stuck: [...note.stuck],
        next: note.next ?? null,
        leadNotes: around.length === 0 ? null : around
      })
    }
  })

/** A sentence's first part, and what follows it: the line the app shows, and the rest. */
export const splitHeadline = (headline: string): { lead: string; rest: string | null } => {
  const found = /^(.+?[.!?])\s+(\S.*)$/.exec(headline.trim())
  return found?.[1] && found[2] ? { lead: found[1], rest: found[2] } : { lead: headline.trim(), rest: null }
}
