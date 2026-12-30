/**
 * The app writes the director's action in an `owner-action` block, with their words beside it and a mention that wakes
 * the lead. Only the lead changes the task's state.
 */
import { Array, Option, Schema } from "effect"
import type { Message } from "./Domain.ts"
import { Runtime } from "./Ids.ts"
import * as Owner from "./Owner.ts"
import { runtimeName } from "./Owner.ts"

export { Runtime, runtimeName }

const Text = Schema.String
const Note = Schema.NullOr(Schema.String)

export const Action = Schema.TaggedUnion({
  Decision: { option: Schema.String, note: Note },
  // One option per question, in the questions' order.
  Decisions: { options: Schema.Array(Schema.String), note: Note },
  DecisionInWords: { text: Text },
  QuestionFirst: { text: Text },
  Accept: { option: Schema.NullOr(Schema.String), note: Note },
  SendBack: { text: Text },
  NoteFromOwner: { text: Text },
  Start: {
    runtime: Schema.NullOr(Runtime),
    note: Note
  }
})
export type Start = Extract<Action, { readonly _tag: "Start" }>
export type Action = typeof Action.Type

/** An action and the actor its last line mentions (`<principal>+<lead>`), if any. */
export interface ActionReply {
  readonly action: Action
  readonly mention: string | null
}

// --- The block -------------------------------------------------------------

/** The director's words as the block keeps them: trimmed, and none when there are none. */
const said = (words: string | null): { readonly words?: string } => {
  const trimmed = words?.trim() ?? ""
  return trimmed.length === 0 ? {} : { words: trimmed }
}

// Each action's block, shaped and not checked (`Owner.unchecked`): `Actions.validate` holds what the app sends to the
// block's limits (an action's words, which it needs, are never empty), and the Board refuses a block outside them.
const shaped = Owner.unchecked
const toBlock: {
  readonly [K in Action["_tag"]]: (action: Extract<Action, { readonly _tag: K }>) => Owner.OwnerAction
} = {
  Decision: (a) => Owner.OwnerAction.cases.decision.make({ option: a.option, ...said(a.note) }, shaped),
  Decisions: (a) => Owner.OwnerAction.cases.decisions.make({ options: a.options, ...said(a.note) }, shaped),
  DecisionInWords: (a) => Owner.OwnerAction.cases["in-my-words"].make({ words: a.text.trim() }, shaped),
  QuestionFirst: (a) => Owner.OwnerAction.cases["question-before"].make({ words: a.text.trim() }, shaped),
  Accept: (a) =>
    Owner.OwnerAction.cases["review-accepted"].make(
      {
        ...(a.option === null ? {} : { option: a.option }),
        ...said(a.note)
      },
      shaped
    ),
  SendBack: (a) => Owner.OwnerAction.cases["review-send-back"].make({ words: a.text.trim() }, shaped),
  NoteFromOwner: (a) => Owner.OwnerAction.cases.note.make({ words: a.text.trim() }, shaped),
  Start: (a) =>
    Owner.OwnerAction.cases.start.make(
      {
        ...(a.runtime === null ? {} : { runtime: a.runtime }),
        ...said(a.note)
      },
      shaped
    )
}

export const blockOf = (action: Action): Owner.OwnerAction => Action.match(action, toBlock)

export const fromBlock = (block: Owner.OwnerAction): Action =>
  Owner.OwnerAction.match(block, {
    decision: (b) => Action.cases.Decision.make({ option: b.option, note: b.words ?? null }),
    decisions: (b) => Action.cases.Decisions.make({ options: b.options, note: b.words ?? null }),
    "in-my-words": (b) => Action.cases.DecisionInWords.make({ text: b.words }),
    "question-before": (b) => Action.cases.QuestionFirst.make({ text: b.words }),
    "review-accepted": (b) => Action.cases.Accept.make({ option: b.option ?? null, note: b.words ?? null }),
    "review-send-back": (b) => Action.cases.SendBack.make({ text: b.words }),
    note: (b) => Action.cases.NoteFromOwner.make({ text: b.words }),
    start: (b) => Action.cases.Start.make({ runtime: b.runtime ?? null, note: b.words ?? null })
  })

/** The director's words in an action, as the block keeps them: its note or its text, trimmed; null when there are none. */
export const wordsOf = (action: Action): string | null => blockOf(action).words ?? null

/** The parts of a message joined as paragraphs, the missing ones left out. */
export const paragraphs = (...parts: ReadonlyArray<string | null | undefined>): string =>
  parts.filter((part): part is string => part != null).join("\n\n")

/**
 * The reply's text: the block, the director's words, and the lead's mention. The block goes first, so a fence their words leave
 * open cannot swallow it, and one their words hold comes after it, where `of` does not take it.
 */
export const format = (reply: ActionReply): string => {
  const block = blockOf(reply.action)
  return paragraphs(
    Owner.block(Owner.names.action, block, Owner.actionVersionOf(block)),
    block.words,
    reply.mention === null ? null : `@[${reply.mention}]`
  )
}

/**
 * The action a message carries in its `owner-action` block; null when it carries none. It does not ask who wrote it:
 * `ownersOf` does.
 */
export const of = (message: { readonly blocks?: Message["blocks"] | undefined }): Action | null => {
  // Only the first action fence counts. Later fences can be examples pasted into a note.
  const first = Array.findFirst(message.blocks ?? [], (block) => block.schema === Owner.names.action)
  return Option.getOrNull(Option.map(Owner.actionOf({ blocks: Option.toArray(first) }), fromBlock))
}

/** Whether the director wrote a message themselves. As a thread that is no task it is a request, with its own page. */
export const isOwners = ({ by }: Message, owner: string): boolean => by.principal === owner && by.profile === null

/** The director's action in a message of theirs, the app's: written as the Board's owner (`owner`), with no profile. */
export const ownersOf = (message: Message, owner: string): Action | null =>
  !message.deleted && isOwners(message, owner) ? of(message) : null

/** The words of the director's note (`NoteFromOwner`) in a message of theirs; null when it is none. */
export const ownersNote = (message: Message, owner: string): string | null => {
  const action = ownersOf(message, owner)
  return Action.guards.NoteFromOwner(action) ? action.text : null
}

// --- The label -------------------------------------------------------------

/** What the director did, as the app labels it above their words. */
export const label = (action: Action): string =>
  Action.match(action, {
    Decision: (a) => `Decision: ${a.option}`,
    Decisions: (a) => ["Decisions:", ...a.options.map((option, i) => `${i + 1}. ${option}`)].join("\n"),
    DecisionInWords: () => "Decision, in my words:",
    QuestionFirst: () => "Question before deciding:",
    Accept: (a) => (a.option === null ? "Review: accepted" : `Review: accepted (${a.option})`),
    SendBack: () => "Review: send back",
    NoteFromOwner: () => "Note to the lead:",
    Start: (a) => (a.runtime === null ? "Start it" : `Start it (on ${runtimeName[a.runtime]})`)
  })

/** The action as the app shows it in a thread: its label, then the director's words. */
export const shown = (action: Action): string => paragraphs(label(action), wordsOf(action))

/** Whether the action settles the ask (a question before deciding, or a note, does not). */
export const settles = (action: Action): boolean => !Action.isAnyOf(["QuestionFirst", "NoteFromOwner"])(action)
