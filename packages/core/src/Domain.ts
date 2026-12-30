/**
 * The Board as the orchestration flow uses it: messages, tasks and the labels
 * leads and workers put on them. Each schema keeps only the fields the app
 * reads; decoding ignores the rest of what the Board sends.
 */
import type { BoardEventView } from "@vercel/board"
import { Option, Schema, SchemaTransformation } from "effect"

export const MessageId = Schema.String
export type MessageId = typeof MessageId.Type

// A message's labels as the Board stores them. Use the accessors in `Labels`
// to read the ones the orchestration flow defines.
export const Labels = Schema.Record(Schema.String, Schema.String)
export type Labels = typeof Labels.Type

export const Author = Schema.Struct({
  actor: Schema.String,
  principal: Schema.String,
  profile: Schema.NullOr(Schema.String)
})
export type Author = typeof Author.Type

export const TaskState = Schema.Literals(["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"])
export type TaskState = typeof TaskState.Type

export const openTaskStates: ReadonlySet<TaskState> = new Set(["waiting", "ready", "claimed", "blocked"])

const isReadyState = Schema.is(TaskState.pick(["ready"]))
const isClaimedState = Schema.is(TaskState.pick(["claimed"]))
const isBlockedState = Schema.is(TaskState.pick(["blocked"]))
const isWaitingState = Schema.is(TaskState.pick(["waiting"]))
const isCompletedState = Schema.is(TaskState.pick(["completed"]))
/** Whether the task is open and no one holds it. */
export const isReady = (task: { readonly state: TaskState }): boolean => isReadyState(task.state)
/** Whether a worker holds the task. */
export const isClaimed = (task: { readonly state: TaskState }): boolean => isClaimedState(task.state)
/** Whether the task is held (`blocked`). */
export const isBlocked = (task: { readonly state: TaskState }): boolean => isBlockedState(task.state)
/** Whether the Board keeps the task waiting on the tasks it needs. */
export const isWaiting = (task: { readonly state: TaskState }): boolean => isWaitingState(task.state)
export const isCompleted = (task: { readonly state: TaskState }): boolean => isCompletedState(task.state)

// Why a task is held: its kind says what for (`Hold`). The Board takes any lowercase word, and writes `edited` itself.
export const BlockKind = Schema.String
export const Blocked = Schema.Struct({
  kind: Schema.NullOr(BlockKind),
  reason: Schema.String
})
export type Blocked = typeof Blocked.Type

/**
 * What a hold is for: the lead's ask for the director, a worker's submission, a worker's question for its lead, a later task
 * parked on its trigger, or another wait with the Board's kind (`edited`, none, any other). `words` is the reason.
 */
export const Hold = Schema.TaggedUnion({
  Decision: { words: Schema.String },
  Review: { words: Schema.String },
  Question: { words: Schema.String },
  Park: { words: Schema.String },
  Other: { kind: Schema.NullOr(BlockKind), words: Schema.String }
})
export type Hold = typeof Hold.Type

/** A hold with a purpose: what the steps write. */
export type PurposeHold = Exclude<Hold, { readonly _tag: "Other" }>

/** The kinds a hold with a purpose is written with: what it is for, and nothing in its reason. */
export const PurposeKind = Schema.Literals(["decision", "review", "question", "park"])
export type PurposeKind = typeof PurposeKind.Type
const isPurposeKind = Schema.is(PurposeKind)

// Each purpose kind's hold, and back.
const holdOfKind: { readonly [K in PurposeKind]: (words: string) => PurposeHold } = {
  decision: (words) => Hold.cases.Decision.make({ words }),
  review: (words) => Hold.cases.Review.make({ words }),
  question: (words) => Hold.cases.Question.make({ words }),
  park: (words) => Hold.cases.Park.make({ words })
}
const kindOfHold: { readonly [K in PurposeHold["_tag"]]: PurposeKind } = {
  Decision: "decision",
  Review: "review",
  Question: "question",
  Park: "park"
}

/** The block that holds a task for a purpose: its kind and its words. */
export const blockOf = (hold: PurposeHold): { readonly kind: PurposeKind; readonly reason: string } => ({
  kind: kindOfHold[hold._tag],
  reason: hold.words
})

/** The kind a hold is written with: its purpose's kind, or for `Other` the Board's own (or none). */
export const holdKind = (hold: Hold): string | null => (Hold.guards.Other(hold) ? hold.kind : kindOfHold[hold._tag])

/** Whether two holds are for the same purpose, whatever their words. */
export const samePurpose = (a: Hold, b: Hold): boolean => a._tag === b._tag

/**
 * A hold read from the Board's block (a task's, or a `task.blocked` event's), and written back for `tasks block`: its
 * kind is its purpose, its reason only the words.
 */
export const HoldFromBlocked = Blocked.pipe(
  Schema.decodeTo(
    Hold,
    SchemaTransformation.transform({
      decode: ({ kind, reason }): Hold =>
        isPurposeKind(kind) ? holdOfKind[kind](reason) : Hold.cases.Other.make({ kind, words: reason }),
      encode: (hold) => ({ kind: holdKind(hold), reason: hold.words })
    })
  )
)

/** What a block's hold is for (`HoldFromBlocked`); it never fails. */
export const holdOfBlocked = Schema.decodeSync(HoldFromBlocked)

/** What a `task.blocked` event's hold was for, from its payload's kind and reason (`holdOfBlocked`). */
export const holdOfEvent = (
  payload: { readonly kind?: string | null; readonly reason?: string | null } | null | undefined
): Hold => holdOfBlocked({ kind: payload?.kind ?? null, reason: payload?.reason ?? "" })

/** The block that holds a task for `hold`: its purpose's kind and its words (`HoldFromBlocked`). */
export const blockedOf = Schema.encodeSync(HoldFromBlocked)

export const Task = Schema.Struct({
  state: TaskState,
  owner: Schema.NullOr(Schema.String),
  by: Schema.NullOr(Schema.String),
  for: Schema.NullOr(Schema.String),
  // What it is held for, decoded here once from the Board's block (`HoldFromBlocked`): null when it is not held.
  blocked: Schema.NullOr(HoldFromBlocked),
  result: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  needs: Schema.Array(Schema.String),
  // Raised by each claim: a worker's round (WorkerSteps), which a write of an earlier claim no longer matches.
  epoch: Schema.optionalKey(Schema.Finite),
  // Who holds it now, as `<principal>+<profile>`, and until when (an ISO time): a worker's claim.
  claim: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ actor: Schema.String, until: Schema.optionalKey(Schema.String) }))
  )
})
export type Task = typeof Task.Type

/** The profile part of a Board actor ID (`<principal>+<profile>`): after the first `+`, as the Board reads it. */
export const profileOf = (actor: string | null | undefined): string | undefined => {
  if (actor == null) return undefined
  const plus = actor.indexOf("+")
  return plus <= 0 ? undefined : actor.slice(plus + 1) || undefined
}

/** The Board actor ID of `profile` under `principal` (`<principal>+<profile>`): what a mention names, and a filter. */
export const actorOf = (principal: string, profile: string): string => `${principal}+${profile}`

export const mention = (actor: string): string => `@[${actor}]`

/** Whether `profile`'s claim holds the task. Board profiles in claims are lowercase. */
export const claimedBy = (
  task: { readonly claim?: { readonly actor: string } | null } | null | undefined,
  profile: string
): boolean => profileOf(task?.claim?.actor) === profile.toLowerCase()

// Typed data a message carries: a fenced `json#<schema>@<version>` in its
// text, which the Board checked against the schema when it was written.
export const Block = Schema.Struct({
  schema: Schema.String,
  version: Schema.Finite,
  data: Schema.Unknown
})
export type Block = typeof Block.Type

export const Attachment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  type: Schema.String,
  size: Schema.Finite
})
export type Attachment = typeof Attachment.Type

// The Board's index of a message's last post, edit or delete: what an edit names to change the text only as it was
// read. A positive integer, as the Board's API takes it.
export const Revision = Schema.Int.check(Schema.isGreaterThan(0))
export type Revision = typeof Revision.Type

export const Message = Schema.Struct({
  id: MessageId,
  channel: Schema.String,
  text: Schema.String,
  re: Schema.NullOr(MessageId),
  labels: Labels,
  by: Author,
  createdAt: Schema.String,
  editedAt: Schema.NullOr(Schema.String),
  deleted: Schema.Boolean,
  // Grows with each change to the message (its task's state and labels too).
  version: Schema.optionalKey(Schema.Finite),
  // Grows with each edit or delete of its text, and only then: what an edit passes to change it only as read.
  revision: Schema.optionalKey(Revision),
  blocks: Schema.optionalKey(Schema.Array(Block)),
  attachments: Schema.optionalKey(Schema.Array(Attachment)),
  task: Schema.optionalKey(Schema.NullOr(Task))
})
export type Message = typeof Message.Type

/** A task's title: the first line of its text, without `Task:`, starting with a capital. */
export const firstLine = (text: string): string => {
  const line =
    text
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0)
      ?.trim() ?? ""
  const stripped = line.replace(/^#+\s*/, "").replace(/^((task|later|review):\s*)+/i, "")
  const title = `${stripped.charAt(0).toUpperCase()}${stripped.slice(1)}`
  return title.length > 160 ? `${title.slice(0, 159)}…` : title
}

// A thread as `threads` and `tasks.list` answer it: the root, how many
// replies, and the latest one.
export const ThreadSummary = Schema.Struct({
  message: Message,
  replies: Schema.Finite,
  last: Schema.NullOr(Message)
})
export type ThreadSummary = typeof ThreadSummary.Type

// A Board event, reduced to what tells the app something changed.
export const BoardEvent = Schema.Struct({
  cursor: Schema.String,
  type: Schema.String,
  createdAt: Schema.String
})
export type BoardEvent = typeof BoardEvent.Type

export const ChangeEvent = Schema.Struct({
  ...BoardEvent.fields,
  message: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: MessageId, re: Schema.NullOr(MessageId) })))
})
export type ChangeEvent = typeof ChangeEvent.Type

export type EventType = BoardEventView["type"]

/** What the wake rules make of an event type. */
export type EventUse = "post" | "mention" | "hold" | "unhold" | "need met" | "hold change" | "lead news" | "end"

/** Every Board event type once, typed both ways: one an upgrade adds, renames or drops fails here until routed. */
const routing = {
  "actor.seen": [],
  "channel.created": [],
  "channel.renamed": [],
  "labels.changed": [],
  "message.deleted": [],
  "message.edited": ["mention"],
  "message.files_synced": [],
  "message.linked": [],
  "message.posted": ["post", "mention"],
  "message.sync_failed": [],
  "message.synced": [],
  "reaction.added": [],
  "reaction.removed": [],
  "task.assigned": ["lead news"],
  "task.blocked": ["hold", "hold change", "lead news"],
  "task.canceled": ["lead news", "end"],
  "task.claimed": ["hold change"],
  "task.completed": ["lead news", "end"],
  "task.created": [],
  "task.expired": ["hold change", "lead news"],
  "task.failed": ["lead news", "end"],
  "task.needs_changed": ["lead news"],
  "task.ready": ["need met", "hold change"],
  "task.released": ["hold change", "lead news"],
  "task.renewed": [],
  "task.reopened": ["hold change", "lead news"],
  "task.unblocked": ["unhold", "hold change", "lead news"],
  "thread.synced": []
} as const satisfies Record<EventType, ReadonlyArray<EventUse>>

const uses: ReadonlyMap<string, ReadonlyArray<EventUse>> = new Map(Object.entries(routing))

/** Whether an event's type has any of `wanted`; a type this client does not know has none. */
export const isUse =
  (...wanted: ReadonlyArray<EventUse>) =>
  (event: Pick<BoardEvent, "type">): boolean =>
    Option.exists(Option.fromUndefinedOr(uses.get(event.type)), (all) => all.some((use) => wanted.includes(use)))

/** The events that can deliver a mention. Other events can match the Board's message filter too. */
export const isMentionEvent = isUse("mention")
/** The events that give a task back to be worked on: its hold lifted, or its needs met. */
export const isGivenBack = isUse("unhold", "need met")
/** The event that holds a task: its payload carries the hold as it was set then (`holdOfEvent`). */
export const isBlockedEvent = isUse("hold")

// A Board event as the wake listeners and the watcher read it: who did it, and the message it is about (for a
// task's event, its root as it stands after the change; for a post, the new message). Every part is optional, as
// the Board sends none of it for some event types.
export const WakeEvent = Schema.Struct({
  ...BoardEvent.fields,
  payload: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        by: Schema.optionalKey(
          Schema.NullOr(Schema.Struct({ profile: Schema.optionalKey(Schema.NullOr(Schema.String)) }))
        ),
        set: Schema.optionalKey(Schema.NullOr(Labels)),
        unset: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
        // A `task.blocked` event's hold, as it was set then.
        kind: Schema.optionalKey(Schema.NullOr(Schema.String)),
        reason: Schema.optionalKey(Schema.NullOr(Schema.String))
      })
    )
  ),
  message: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        id: MessageId,
        channel: Schema.String,
        re: Schema.NullOr(MessageId),
        text: Schema.optionalKey(Schema.String),
        labels: Schema.optionalKey(Labels),
        by: Schema.optionalKey(Schema.Struct({ principal: Schema.String, profile: Schema.NullOr(Schema.String) })),
        createdAt: Schema.optionalKey(Schema.String),
        blocks: Schema.optionalKey(Schema.Array(Block)),
        task: Schema.optionalKey(Schema.NullOr(Task))
      })
    )
  )
})
export type WakeEvent = typeof WakeEvent.Type

// A task's event in its thread, with what the Board says of it: who did it
// (`task.claimed` names the worker), why a task was blocked, and for `labels.changed` the labels taken off. The
// Board reads the labels an event set back as they are now (one set and since taken off is not listed), so only
// `unset` tells what happened then.
export const TaskEvent = Schema.Struct({
  ...BoardEvent.fields,
  payload: Schema.optionalKey(
    Schema.Struct({
      by: Schema.optionalKey(Schema.NullOr(Schema.Struct({ profile: Schema.NullOr(Schema.String) }))),
      kind: Schema.optionalKey(Schema.NullOr(Schema.String)),
      reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
      set: Schema.optionalKey(Schema.NullOr(Labels)),
      unset: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String)))
    })
  )
})
export type TaskEvent = typeof TaskEvent.Type

/** As long as ask=owner is on, the Board includes its set in the event. */
export const setsOwnerAsk = (event: TaskEvent): boolean =>
  event.type === "labels.changed" && event.payload?.set?.ask === "owner"

// One whole thread: the root and its replies, oldest first.
export const Thread = Schema.Struct({
  message: Message,
  replies: Schema.Array(Message)
})
export type Thread = typeof Thread.Type

// Who the app writes as: the Board's owner, as its principal (no profile).
export const Me = Schema.Struct({
  actor: Schema.String,
  principal: Schema.String,
  profile: Schema.NullOr(Schema.String)
})
export type Me = typeof Me.Type
