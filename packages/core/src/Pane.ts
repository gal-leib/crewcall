/** A Rex pane, as Rex, the Board's `pane=` label and a launch name it: `block:<id>`. Free of Node, for the browser. */
import { Schema } from "effect"

export const Pane = Schema.TemplateLiteral(["block:", Schema.String])
export type Pane = typeof Pane.Type
export const isPane: (value: unknown) => value is Pane = Schema.is(Pane)

const uuid = Schema.String.check(Schema.isUUID())

/**
 * The link that opens a tab in Rex's Mac and iPhone apps, as their Copy Tab Link writes it: two UUIDs and nothing
 * else. Rex has no link to a pane.
 */
export const RexLink = Schema.TemplateLiteral(["rex://session/session:", uuid, "?window_id=window:", uuid])
export type RexLink = typeof RexLink.Type
