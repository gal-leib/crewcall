/**
 * An action as the page sends it and what comes back. Apart from `Actions.ts`, whose Board client and `node:crypto`
 * would land in the browser's bundle.
 */
import { Schema, Struct } from "effect"
import * as ActionText from "./Action.ts"
import { AskVersion } from "./Question.ts"
import * as Today from "./Today.ts"

const UnversionedAction = Schema.Union(Object.values(Struct.omit(ActionText.Action.cases, ["Decisions"])))

const RequestTarget = {
  // On a note about a task: whether the page showed it completed.
  fromCompleted: Schema.optionalKey(Schema.Boolean),
  id: Schema.String,
  task: Schema.NullOr(Schema.String),
  channel: Schema.String,
  seen: Schema.NullOr(Schema.String)
}

/**
 * What the page sends: the action, the task it answers or is about (none for
 * Tell the lead), a client ID made once per action, and the task's last
 * activity as the director saw it (null when the page did not show one).
 */
export const SendAction = Schema.Union([
  Schema.Struct({ ...RequestTarget, action: UnversionedAction, responseVersion: Today.ResponseVersion }),
  // A note or a start answers no ask. An answer without a version is refused (`eligible`).
  Schema.Struct({ ...RequestTarget, action: UnversionedAction }),
  Schema.Struct({
    ...RequestTarget,
    action: ActionText.Action.cases.Decisions,
    askVersion: AskVersion,
    responseVersion: Schema.optionalKey(Today.ResponseVersion)
  })
])
export type SendAction = typeof SendAction.Type

/** What the Board stored: the message's ID, when, and where. */
export const Sent = Schema.Struct({
  id: Schema.String,
  channel: Schema.String,
  re: Schema.NullOr(Schema.String),
  text: Schema.String,
  at: Schema.String
})
export type Sent = typeof Sent.Type

/** An action the app will not send, as written: say why. */
export class ActionRejected extends Schema.TaggedError<ActionRejected>()(
  "ActionRejected",
  { message: Schema.String },
  { httpApiStatus: 400 }
) {}

/** An action the Board has moved past since the director looked: read the page again before acting. */
export class ActionStale extends Schema.TaggedError<ActionStale>()(
  "ActionStale",
  { message: Schema.String, busy: Schema.optionalKey(Schema.Boolean) },
  { httpApiStatus: 409 }
) {}
