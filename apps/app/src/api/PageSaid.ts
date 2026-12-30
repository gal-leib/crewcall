/**
 * What an attached HTML page's frame tells the File page: an address it asked for that its file does not carry, or a
 * link the director tapped. The server's script in the page says it, and the page's own scripts can say it too: it is only words
 * to show, never a reason to act.
 */
import { Schema } from "effect"

export const PageSaid = Schema.TaggedUnion({
  Missing: { address: Schema.String },
  Link: { address: Schema.String }
})
export type PageSaid = typeof PageSaid.Type
