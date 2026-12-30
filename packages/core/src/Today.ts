/**
 * The Today page's model: what needs the director, what got done, and each
 * project's state note. Built by pure functions over what the Board answers,
 * so it is tested on fixtures without a Board.
 */
import { Array, Effect, Option, Order, Schema } from "effect"
import * as Action from "./Action.ts"
import { Attachment, filesOf } from "./Attachments.ts"
import {
  firstLine,
  Hold,
  holdKind,
  isClaimed,
  isGivenBack,
  isWaiting,
  type Message,
  MessageId,
  openTaskStates,
  profileOf,
  type TaskEvent,
  TaskState,
  type Thread,
  type ThreadSummary
} from "./Domain.ts"
import * as Labels from "./Labels.ts"
import * as Owner from "./Owner.ts"
import * as Pr from "./Pr.ts"
import { Asked, AskVersion, isAsk, Question, readAsked, readReview, Review } from "./Question.ts"
import * as StateNote from "./StateNote.ts"
import * as Steps from "./Steps.ts"
import { resultOf, taskText } from "./TaskText.ts"
import { defaultWeek, isStale, type Week } from "./Time.ts"
import { compareCursors, watchers } from "./Wake.ts"

// Who the item waits on. `owner` items are the director's; `lead` items are reviews a
// worker submitted that the lead has not passed on to the director yet.
export const WaitingOn = Schema.Literals(["owner", "lead"])
export type WaitingOn = typeof WaitingOn.Type

export const AskKind = Schema.Literals(["decision", "review"])
export type AskKind = typeof AskKind.Type

// Something behind an ask: a Board task (shown in the app) or a page outside.
export const Link = Schema.Struct({
  label: Schema.String,
  task: Schema.NullOr(Schema.String),
  href: Schema.NullOr(Schema.String)
})
export type Link = typeof Link.Type

/**
 * What an ask puts to the director:
 *
 * - `Decision`: the lead's questions in `owner-question` blocks (one, or up to 3 put as one ask).
 * - `Unread`: a decision whose questions the app could not read (it has not read the thread, or the lead asked in
 *   words): its title and reason alone, and the director answers in their words.
 * - `Review`: a worker's submission with the lead's verdict block, and when the lead posted it.
 * - `Choice`: a worker's submission the lead put to the director as a question, with no verdict block: the director accepts by an option.
 * - `Submission`: a worker's submission with no verdict of the lead's read: it waits on the lead, or the app has not
 *   read the thread. The director can still accept it or send it back.
 */
export const AskBody = Schema.TaggedUnion({
  Decision: { asked: Asked },
  Unread: {},
  Review: { review: Review, at: Schema.String },
  Choice: { choice: Question },
  Submission: {}
})
export type AskBody = typeof AskBody.Type

/** Whether an ask is a decision: its questions, or one the app could not read. */
export const asksDecision = AskBody.isAnyOf(["Decision", "Unread"])

/** Whether an ask is a review: a worker's submission, with the lead's verdict, the lead's question, or neither. */
export const asksReview = AskBody.isAnyOf(["Review", "Choice", "Submission"])

export const askKind = (body: AskBody): AskKind => (asksReview(body) ? "review" : "decision")

/** A decision's questions, when the app read them. */
export const askedIn = (body: AskBody): Option.Option<Asked> =>
  AskBody.guards.Decision(body) ? Option.some(body.asked) : Option.none()

/** The questions an ask is answered by a pick on: a decision's, or a review's one choice of a way to accept it. */
export const questionsIn = (body: AskBody): ReadonlyArray<Question> =>
  AskBody.match(body, {
    Decision: ({ asked }) => asked.questions,
    Unread: () => [],
    Review: ({ review }) => (review.choice === null ? [] : [review.choice]),
    Choice: ({ choice }) => [choice],
    Submission: () => []
  })

/** A review's verdict, when the app read the lead's. */
export const verdictIn = (body: AskBody): Option.Option<Review> =>
  AskBody.guards.Review(body) ? Option.some(body.review) : Option.none()

export const ResponseVersion = Schema.Struct({ source: AskVersion, context: Schema.String })
export const sameResponse = Schema.toEquivalence(ResponseVersion)

export const PrCard = Schema.Struct({ ref: Pr.Ref, status: Owner.PrStatus })
export type PrCard = typeof PrCard.Type

/** The statuses of the PRs a task names that the follower has read, in label order. */
export const statusesOf = (labels: Message["labels"], statuses: ReadonlyMap<string, Owner.PrStatus> | undefined) =>
  Pr.refsOf(labels).prs.flatMap((ref) =>
    Option.toArray(Option.map(Option.fromUndefinedOr(statuses?.get(ref.key)), (status) => ({ ref, status })))
  )

/** A request of the director's, as what serves it names it. */
export const RequestRef = Schema.Struct({ id: Schema.String, title: Schema.String })
export type RequestRef = typeof RequestRef.Type

// Not started: no worker yet, or waiting on another task. Held: stopped on a question or a decision. Up next:
// the later tasks that are ready, wait only on work in progress, or are due within a day. Ongoing:
// what repeats. In the rail's order.
const groups = ["working", "ongoing", "review", "held", "notStarted", "done", "upNext", "later"] as const
export const WorkGroupKind = Schema.Literals(groups)
export type WorkGroupKind = typeof WorkGroupKind.Type

/** What a request's parts come to: the open questions for the director, and where each other part stands, in the rail's order. */
export const PartCounts = Schema.Struct({
  asks: Schema.Finite,
  states: Schema.Array(Schema.Literals([...WorkGroupKind.literals, "failed"]))
})
export type PartCounts = typeof PartCounts.Type

/** A request as the one line that stands for its open tasks. */
export type RequestLine = RequestRef & { readonly parts: PartCounts }

export const Ask = Schema.Struct({
  id: Schema.String,
  channel: Schema.String,
  title: Schema.String,
  reason: Schema.NullOr(Schema.String),
  body: AskBody,
  waitingOn: WaitingOn,
  state: TaskState,
  lead: Schema.String,
  // The request its task is a part of.
  request: Schema.OptionFromOptionalKey(RequestRef),
  replies: Schema.Finite,
  // When it started waiting on the director (or on the lead).
  since: Schema.String,
  lastActivityAt: Schema.String,
  responseVersion: Schema.OptionFromOptionalKey(ResponseVersion),
  // The director's last word on it: their question, with the lead's newest words since (none in a bare new ask), or the
  // answer it came back after.
  word: Schema.OptionFromOptionalKey(
    Schema.Struct({
      action: Action.Action,
      at: Schema.String,
      reply: Schema.OptionFromOptionalKey(
        Schema.Struct({ text: Schema.OptionFromOptionalKey(Schema.String), at: Schema.String })
      )
    })
  ),
  // On a review: up to two pictures of the submission (before and after), and its PRs as the follower last read them.
  pictures: Schema.Array(Attachment),
  prs: Schema.Array(PrCard),
  links: Schema.Array(Link)
})
export type Ask = typeof Ask.Type

/** The director's action from the app that waits for its lead, and when they took it. */
export const PendingAnswer = Schema.Struct({ id: MessageId, action: Action.Action, at: Schema.String })
export type PendingAnswer = typeof PendingAnswer.Type

export const Project = Schema.Struct({
  channel: Schema.String,
  lead: Schema.NullOr(Schema.String),
  noteId: Schema.String,
  shown: Schema.String,
  noteUpdatedAt: Schema.String,
  note: StateNote.NoteBody,
  // From the Board (`stateOf`): what the director must do first.
  // The wire words stay: a tab open across a deploy reads only these.
  state: StateNote.StateWord.transform(["waiting", "stuck", "moving", "quiet"]),
  // A second state that is true as well ("also Stuck").
  also: Schema.NullOr(Schema.Literal("Stuck").transform("stuck")),
  asks: Schema.Finite,
  // Open tasks that are not parked, and parked (`later=1`) or repeating ones.
  active: Schema.Finite,
  ready: Schema.Array(
    Schema.Struct({
      id: MessageId,
      title: Schema.String,
      needs: Schema.Array(MessageId),
      lastActivityAt: Schema.String,
      previouslyClaimed: Schema.Boolean
    })
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  parked: Schema.Finite
})
export type Project = typeof Project.Type

// A PR an open task names that has gone quiet for a working day (the follower's pr-status says since when
// and on whom): the director decides whether someone is pinged.
export const QuietPr = Schema.Struct({
  ref: Pr.Ref,
  url: Schema.String,
  title: Schema.String,
  task: Schema.String,
  taskTitle: Schema.String,
  channel: Schema.String,
  since: Schema.String,
  on: Schema.Array(Schema.String),
  what: Owner.QuietWhat
})
export type QuietPr = typeof QuietPr.Type

const work = { id: Schema.String, channel: Schema.String, title: Schema.String, at: Schema.String }
const Assignment = Schema.Struct({
  ...work,
  // Who has it: its worker, or its lead while the director's answer waits on them.
  worker: Schema.OptionFromOptionalKey(Schema.String),
  answer: Schema.OptionFromOptionalKey(Action.Action),
  // Its worker's steps while one is under way, and its last words.
  steps: Schema.OptionFromOptionalKey(Steps.Steps),
  said: Schema.OptionFromOptionalKey(Schema.String),
  // Set on a request's line.
  parts: Schema.optionalKey(PartCounts)
})
const Completion = Schema.Struct({ ...work, result: Schema.OptionFromNullOr(Schema.String) })

/** A closed project: its note says `state=closed-project`, and Today leaves its channel out. */
const ClosedProject = Schema.Struct({
  channel: Schema.String,
  // The director's asks that went off Today with it.
  questions: Schema.Finite,
  shown: Schema.String
})

export const Today = Schema.Struct({
  feedLost: Schema.Boolean,
  // A clock tick advances generatedAt without another Board read.
  readAt: Schema.optionalKey(Schema.String),
  assigned: Schema.Array(Assignment),
  completed: Schema.Array(Completion),
  generatedAt: Schema.String,
  // The director's name, which Today greets them by (`OWNER_NAME`), when it is set.
  ownerName: Schema.OptionFromOptionalKey(Schema.String),
  asks: Schema.Array(Ask),
  pending: Schema.Array(PendingAnswer),
  projects: Schema.Array(Project),
  closed: Schema.optionalKey(Schema.Array(ClosedProject)),
  quiet: Schema.Array(QuietPr)
})
export type Today = typeof Today.Type
export { firstLine }

/** Words without their case and punctuation, to tell whether one line repeats another. */
export const plain = (words: string): string =>
  words
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim()

/** When the thread last changed: its newest reply, else the root's edit or creation. */
export const lastActivity = (thread: ThreadSummary): string =>
  thread.last?.createdAt ?? thread.message.editedAt ?? thread.message.createdAt

/**
 * When the Board saw a task change, from its thread's events: when it last
 * began waiting (blocked, or labelled), and when it completed. Read by the
 * live source; tests and sample pages leave it out.
 */
export interface TaskTimes extends Partial<AskTimes> {
  readonly waitingSince: string | null
  readonly completedAt: string | null
  readonly claimedAt?: string | null
}

/** When a task's `ask=owner` label last changed hands, from its thread's events (`askTimes`). */
export interface AskTimes {
  /**
   * `ask=owner` came off at this time and went on again after it: a new ask, even when the lead wrote no question
   * with it (a label set by hand). An answer of the director's older than this was to an earlier ask.
   */
  readonly reasked: string | null
  /** When `ask=owner` last came off, for a task that no longer has it. */
  readonly unasked: string | null
}

/**
 * Whether a task still waits on the director: open, not deleted, and labelled
 * `ask=owner`. The director's list and their pending answers both use this one rule; a
 * review the lead has not labelled for them waits on the lead.
 */
export const waitsOnOwner = (root: Message): boolean => {
  const task = root.task
  return task != null && openTaskStates.has(task.state) && !root.deleted && Labels.isAskOwner(root.labels)
}

/** Whether a task is held for review: a worker's submission (its `blocked` hold). */
export const isReview = (root: Message): boolean => Hold.guards.Review(root.task?.blocked)

const waitsOnApproval = Hold.isAnyOf(["Decision", "Review"])

/** Whether a hold waits on an approval: the lead's decision for the director, or a worker's submission for review. */
export const isApproval = (hold: Hold | null | undefined): boolean => hold != null && waitsOnApproval(hold)

/** Whether the director's list counts a task (`needsOwner`): waiting on them (`ask=owner`), or held for an approval. */
const onOwnersList = (message: Message, hold: Hold | null | undefined = message.task?.blocked): boolean =>
  Labels.isAskOwner(message.labels) || isApproval(hold)

/** Whether an ask is a review or a decision: a review is a worker's submission (`isReview`). */
export const kindOf = (root: Message): AskKind => (isReview(root) ? "review" : "decision")

/** An ask's lead, as `Labels.leadOf` reads it from its root. */
export const leadOf = (root: Message): string => Labels.leadOf(root.channel, root.labels)

/**
 * What needs the director: open tasks labelled `ask=owner`, plus reviews awaiting
 * approval. A review is the director's only once the lead has labelled it
 * `ask=owner`; until then it is listed as waiting on the lead. The director's items
 * come first, each group oldest activity first.
 */
export const needsOwner = (
  tasks: ReadonlyArray<ThreadSummary>,
  times: ReadonlyMap<string, TaskTimes> = new Map(),
  requests: ReadonlyMap<string, RequestRef> = new Map()
): Array<Ask> => {
  const asks: Array<Ask> = []
  for (const thread of tasks) {
    const { message } = thread
    const task = message.task
    if (!task || !openTaskStates.has(task.state) || message.deleted) continue
    const askOwner = Labels.isAskOwner(message.labels)
    const hold = task.blocked
    if (!onOwnersList(message, hold)) continue
    asks.push({
      id: message.id,
      channel: message.channel,
      title: taskText(message).title,
      reason: hold?.words ?? null,
      body: isReview(message) ? AskBody.cases.Submission.make({}) : AskBody.cases.Unread.make({}),
      waitingOn: askOwner ? "owner" : "lead",
      state: task.state,
      lead: leadOf(message),
      request: Option.flatMapNullishOr(Labels.partOf(message.labels), (id) => requests.get(id)),
      replies: thread.replies,
      // When it began waiting, as the Board's events say; its creation otherwise.
      since: times.get(message.id)?.waitingSince ?? message.createdAt,
      lastActivityAt: lastActivity(thread),
      responseVersion: Option.none(),
      pictures: [],
      prs: [],
      word: Option.none(),
      links: []
    })
  }
  const rank = (ask: Ask) => (ask.waitingOn === "owner" ? 0 : 1)
  return asks.sort((a, b) => rank(a) - rank(b) || a.lastActivityAt.localeCompare(b.lastActivityAt))
}

/** When a task completed, as the Board's events say; its last activity when they were not read. */
export const completedAt = (thread: ThreadSummary, times: ReadonlyMap<string, TaskTimes> | undefined) =>
  times === undefined
    ? Option.some(lastActivity(thread))
    : Option.fromNullishOr(times.get(thread.message.id)?.completedAt)

const noteUpdatedAt = (note: Message) => note.editedAt ?? note.createdAt

/** The lead a state note names: its `wake` label, else the profile that wrote it. */
export const noteLead = (note: Message) => Option.fromNullishOr(Labels.wake(note.labels) ?? note.by.profile)

/** A note's ID and version: a Close or Open again of a page that showed an older one does nothing. */
export const shownNote = (note: Message) => `${note.id}@${note.version ?? 0}`

/** Each channel's state note: its newest, not deleted. */
export const currentNotes = (
  notes: ReadonlyArray<Message>,
  state: Labels.NoteState = "current"
): Map<string, Message> => {
  const byChannel = new Map<string, Message>()
  for (const note of notes) {
    if (note.deleted || note.re !== null || note.labels.state !== state) continue
    const seen = byChannel.get(note.channel)
    if (!seen || noteUpdatedAt(note) > noteUpdatedAt(seen)) byChannel.set(note.channel, note)
  }
  return byChannel
}

/**
 * A project's state, from the Board and the lead's word on what is stuck: Waiting on you while the director has an ask in it,
 * Stuck while the note names something stuck, Moving while a task is open and not parked, Quiet else. Stuck is the
 * second state of a project that waits on the director.
 */
export const stateOf = (project: {
  readonly asks: number
  readonly stuck: boolean
  readonly active: number
}): Pick<Project, "state" | "also"> => {
  if (project.asks > 0) return { state: "waiting", also: project.stuck ? "stuck" : null }
  if (project.stuck) return { state: "stuck", also: null }
  return { state: project.active > 0 ? "moving" : "quiet", also: null }
}

/**
 * The projects: one per channel with a `state=current` note at a thread's root, the newest note when a channel has
 * several. A note untouched for three days (`isStale`) is `Old`: the Board's own words stand in for it.
 * `open` counts each channel's active
 * and parked tasks. Its state is the Board's (`stateOf`). Sorted by channel.
 */
export const projects = (
  now: string,
  notes: ReadonlyArray<Message>,
  asks: ReadonlyArray<Ask>,
  open: ReadonlyArray<ThreadSummary> = [],
  readyIds: ReadonlySet<MessageId> = new Set(),
  starting: ReadonlySet<MessageId> = new Set()
): Array<Project> => {
  return Array.fromIterable(currentNotes(notes).values())
    .map((note): Project => {
      const written = StateNote.read(note)
      const body =
        StateNote.NoteBody.guards.Structured(written) && isStale(noteUpdatedAt(note), now)
          ? StateNote.NoteBody.cases.Old.make({ ...written, _tag: "Old" })
          : written
      const ownerAsks = asks.filter((ask) => ask.channel === note.channel && ask.waitingOn === "owner").length
      const tasks = open.filter(
        (thread) =>
          thread.message.channel === note.channel &&
          thread.message.task != null &&
          openTaskStates.has(thread.message.task.state)
      )
      // As the project page counts Later: an ask or a review there is active.
      const ready = tasks
        .filter(({ message }) => readyIds.has(message.id))
        .map((thread) => {
          const { message } = thread
          return {
            id: message.id,
            title: taskText(message).title,
            needs: message.task?.needs ?? [],
            lastActivityAt: lastActivity(thread),
            previouslyClaimed: previouslyClaimed(message)
          }
        })
      const parked = tasks.filter(
        ({ message }) =>
          !readyIds.has(message.id) && !starting.has(message.id) && (isLaterWork(message) || isOngoing(message))
      ).length
      const active = tasks.length - parked
      const stuck = StateNote.NoteBody.guards.Structured(body) && body.stuck.length > 0
      return {
        channel: note.channel,
        lead: Option.getOrNull(noteLead(note)),
        noteId: note.id,
        shown: shownNote(note),
        noteUpdatedAt: noteUpdatedAt(note),
        note: body,
        ...stateOf({ asks: ownerAsks, stuck, active }),
        asks: ownerAsks,
        active,
        ready,
        parked
      }
    })
    .sort((a, b) => a.channel.localeCompare(b.channel))
}

// --- The director's answers, read back from the Board --------------------------------

/** The director's newest action in a thread other than a note: a reply by the director (no profile) that carries one. */
export const latestAction = (
  thread: Thread,
  owner: string
): { readonly action: Action.Action; readonly at: string; readonly id: string } | null => {
  for (const reply of [...thread.replies].reverse()) {
    const action = Action.ownersOf(reply, owner)
    if (action !== null && !Action.Action.guards.NoteFromOwner(action))
      return { action, at: reply.createdAt, id: reply.id }
  }
  return null
}

/** The director's newest start and their reply's ID. Only sending the task back ends it: their other words are the lead's to judge. */
export const latestStart = (thread: Thread, owner: string) =>
  Array.findLast(thread.replies, (reply) => {
    const action = Action.ownersOf(reply, owner)
    if (Action.Action.guards.Start(action))
      return Option.some(Option.some({ start: action, at: reply.createdAt, id: reply.id }))
    return Action.Action.guards.SendBack(action) ? Option.some(Option.none()) : Option.none()
  }).pipe(Option.flatten)

const byLead = (thread: Thread, reply: Message) => !reply.deleted && reply.by.profile === leadOf(thread.message)

/** The lead's replies in a thread after `at`. */
export const leadRepliesAfter = (thread: Thread, at: string): Array<Message> =>
  thread.replies.filter((reply) => reply.createdAt > at && byLead(thread, reply))

export const removesAsk = (event: TaskEvent) =>
  event.type === "labels.changed" && event.payload?.unset?.includes("ask") === true

/**
 * A task's `ask=owner` times from its thread's events, oldest first. The Board
 * lists what an event set as the labels are now, so one that put `ask=owner` on shows nothing once it is off again.
 * Each time it came off ended an ask, so with it on now the newest ask began after the last time, and with it off,
 * after the time before the last.
 */
export const askTimes = (events: ReadonlyArray<TaskEvent>, root: Message): AskTimes => {
  const offs = events.filter(removesAsk)
  const on = Labels.isAskOwner(root.labels)
  return {
    reasked: (on ? offs.at(-1) : offs.at(-2))?.createdAt ?? null,
    unasked: on ? null : (offs.at(-1)?.createdAt ?? null)
  }
}

/** The lead's newest ask in a thread: its newest reply with an `owner-question` or `owner-review` block. */
export const newestAsk = (thread: Thread): Option.Option<Message> =>
  Array.findLast(thread.replies, (reply) => byLead(thread, reply) && isAsk(reply))

/**
 * When the lead last put the ask to the director: its newest question or verdict in the thread, or `ask=owner` going on
 * again (`times.reasked`), whichever is later.
 */
const askedAt = (
  thread: Thread,
  times?: Partial<AskTimes>,
  ask: Option.Option<Message> = newestAsk(thread)
): string | null =>
  [
    ...Option.toArray(Option.map(ask, ({ createdAt }) => createdAt)),
    ...Option.toArray(Option.fromNullishOr(times?.reasked))
  ]
    .sort()
    .at(-1) ?? null

/**
 * The director's answer to the ask as it stands: an answer belongs to the newest ask before it. Their newest action,
 * unless the lead put the ask to them again after it: then that action answered an earlier ask (a task is put to them
 * once per stage), and the newest one has no answer yet.
 */
export const answerOf = (thread: Thread, owner: string, times?: Partial<AskTimes>): ReturnType<typeof latestAction> => {
  const latest = latestAction(thread, owner)
  if (latest === null) return null
  const asked = askedAt(thread, times)
  return asked !== null && asked > latest.at ? null : latest
}

/** Whether `answer` decides an ask: it settles it, and is not a start, which is no ask's answer. */
export const decisive = (answer: ReturnType<typeof latestAction>): answer is NonNullable<typeof answer> =>
  answer !== null && Action.settles(answer.action) && !Action.Action.guards.Start(answer.action)

/**
 * The director's newest note on a task (an action of kind `note`) written after the lead's newest question or verdict there: their word
 * on that ask, which a lead may take as their answer. An ask with no question in the thread (a label set by hand) has
 * no start to tell a later note from an earlier one, so no note answers it.
 */
export const noteOn = (
  thread: Thread,
  owner: string,
  times?: Partial<AskTimes>
): { readonly text: string; readonly at: string; readonly id: string } | null => {
  const ask = newestAsk(thread)
  const asked = Option.isSome(ask) ? askedAt(thread, times, ask) : null
  if (asked === null) return null
  for (const reply of [...thread.replies].reverse()) {
    if (reply.createdAt <= asked) return null
    const text = Action.ownersNote(reply, owner)
    if (text !== null) return { text, at: reply.createdAt, id: reply.id }
  }
  return null
}

// --- How a lead closes an ask with no answer of the director's in the app: the `ask-closure@1` block of its reply, which
// the lead's steps write (`answered` on their words at the terminal or on their note, `withdraw`) ---

/** Text as a markdown quote, every line of it. */
const quoted = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
    .join("\n")

/**
 * The lead's reply that closes an ask: its `ask-closure@1` block, then for whoever reads the thread how it closed
 * (the director's words at the terminal quoted whole, the note of theirs it took, or why it took the ask back), and what the lead
 * did. The block goes first, so a fence their words leave open cannot swallow it.
 */
export const closureReply = (closure: Owner.AskClosure, did?: string): string =>
  Action.paragraphs(
    Owner.block(Owner.names.closure, closure),
    Owner.AskClosure.match(closure, {
      terminal: (c) => `Answered at the terminal:\n\n${quoted(c.words)}`,
      note: (c) => `Answered in note #${c.note}.`,
      withdrawn: (c) => `Ask withdrawn: ${c.why}`
    }),
    did
  )

/**
 * Whether the lead acted on the director's answer. Always once the task no
 * longer waits on the director (unblocked, completed, canceled, or no longer
 * `ask=owner`). A decisive answer is taken only then: an acknowledgement ("Got
 * it, starting on A") written before the lead drops `ask=owner` does not take
 * it, and a new question of the lead's makes it an earlier ask's answer, which
 * `answerOf` no longer returns. A start answers no ask (`pendingStart`).
 */
export const leadActed = (thread: Thread, action: Action.Action): boolean =>
  !waitsOnOwner(thread.message) || Action.Action.guards.Start(action)

// --- The director's start: one rule for the server, the Task page, the watcher and launch_worker ---------

/**
 * Whether a task is parked: held on a park, or a later task waiting on the tasks it needs
 * (`park` with `after`).
 */
export const isParked = (message: Message): boolean => {
  if (message.task?.state === "waiting") return Labels.isLater(message.labels)
  const hold = message.task?.blocked
  // A later task held with no purpose (no kind, or the Board's own `edited`) is still parked.
  return (
    Hold.guards.Park(hold) ||
    (Hold.guards.Other(hold) && (hold.kind === null || hold.kind === "edited") && Labels.isLater(message.labels))
  )
}

// Claim history survives a release or crash. It says nothing about whether that worker is still listening.
export const previouslyClaimed = (message: Message) => (message.task?.epoch ?? 0) > 0
// A ready task can be claimed or parked again before label cleanup runs.
export const clearLater = (root: Message, state: "ready" | "claimed") => ({
  unset: ["later"],
  if: { "board.task": state, later: "1", pane: Labels.pane(root.labels) ?? null }
})

/** Whether a worker was launched on a ready task: it has yet to claim it, or let it go. */
export const isLaunched = (message: Message) => message.task?.state === "ready" && !!Labels.pane(message.labels)

export const isPaused = (message: Message) => previouslyClaimed(message) && !onOwnersList(message) && isParked(message)

/** Whether an open task is a job or watch that repeats, unless the director's list counts it or a worker has it. */
export const isOngoing = (message: Message): boolean =>
  Labels.isRepeating(message.labels) &&
  message.task?.state !== "claimed" &&
  !Hold.guards.Question(message.task?.blocked) &&
  !isLaunched(message) &&
  !onOwnersList(message)

/**
 * Whether a task belongs in Later: ready with a later label, or parked (`isParked`) without the label. Never
 * one the director's list counts (`onOwnersList`), whatever its labels.
 */
export const isLaterWork = (message: Message): boolean => {
  if (onOwnersList(message) || previouslyClaimed(message)) return false
  return (Labels.isLater(message.labels) && message.task?.state === "ready") || isParked(message)
}

/** A lead's park: its reply that carries it, and what it waits for. */
export interface ParkAt {
  readonly message: Message
  readonly park: Owner.Park
}

/** The `park@1`s its lead posted in a task's thread, oldest first. */
const parks = (thread: Thread): ReadonlyArray<ParkAt> =>
  thread.replies.flatMap((message) =>
    byLead(thread, message) ? Option.toArray(Owner.parkOf(message)).map((park) => ({ message, park })) : []
  )

/** The newest `park@1` its lead posted in a task's thread: what it waits for since the lead last parked it. */
export const latestPark = (thread: Thread): ParkAt | null => parks(thread).at(-1) ?? null

/**
 * An event after a park message that ends the park: its hold lifted or its needs met (`Park.current`). The watcher
 * does not release a park the task moved on from, and the same words parked again are a new park.
 */
export const movedOn = isGivenBack

/** A park's `until` (`2026-12-04T18:45:00Z`) as milliseconds, or NaN when it names no real time. */
export const untilTime = (iso: string): number => (Schema.is(Owner.Until)(iso) ? Date.parse(iso) : Number.NaN)

/** `2026-12-04T18:45:00Z` as people read it: `2026-12-04 18:45 UTC`, with its seconds when it has some. */
export const utcWords = (iso: string): string =>
  `${iso.slice(0, 10)} ${iso.slice(11, iso.slice(17, 19) === "00" ? 16 : 19)} UTC`

/** A hold in words, `kind: words` (its words cut at `max`), as the lead reads it back to set it again. */
export const holdWords = (hold: Hold | null | undefined, max?: number) =>
  `${(hold && holdKind(hold)) ?? "blocked"}: ${max === undefined ? hold?.words : hold?.words.slice(0, max)}`

/** What a park waits for, in words: "oven check, until 2026-12-04 18:45 UTC", "step 2 lands, after #4246". */
export const parkWords = (park: Owner.Park): string =>
  park.until !== undefined
    ? `${park.when}, until ${utcWords(park.until)}`
    : park.after !== undefined
      ? `${park.when}, after ${taskRefs(park.after)}`
      : park.when

/** Why the director cannot start a task now: the Task page shows the button, off, only for `Needs`. */
export const StartBlock = Schema.TaggedUnion({
  Closed: {},
  Claimed: {},
  Launched: {},
  Yours: {},
  Review: {},
  Held: { question: Schema.Boolean },
  Repeats: {},
  Needs: { ids: Schema.Array(Schema.String) }
})
export type StartBlock = typeof StartBlock.Type

/**
 * Why the director cannot start the task now, or none when they can: an open task, later or not, that no worker holds, that is
 * not theirs to answer, not in review, held on nothing but its trigger, and, unless it is parked, waits on no unfinished
 * task. `open` is the
 * needed tasks not completed, when read; a task the Board still has waiting waits on its needs either way, as the
 * Board lets it go only once they complete. A parked task (a later task, `park` with `after`) starts past its
 * needs: `launch_worker` clears them.
 */
export const startBlock = (root: Message, open: ReadonlyArray<string> = []): Option.Option<StartBlock> => {
  const { cases } = StartBlock
  const task = root.task
  if (task == null || root.deleted || !openTaskStates.has(task.state)) return Option.some(cases.Closed.make({}))
  if (isClaimed(task)) return Option.some(cases.Claimed.make({}))
  if (waitsOnOwner(root)) return Option.some(cases.Yours.make({}))
  const hold = task.blocked
  if (isApproval(hold)) return Option.some(cases.Review.make({}))
  if (isOngoing(root)) return Option.some(cases.Repeats.make({}))
  if (isPaused(root) || (isLaunched(root) && previouslyClaimed(root)))
    return Option.some(cases.Held.make({ question: false }))
  if (isLaunched(root)) return Option.some(cases.Launched.make({}))
  if (isParked(root)) return Option.none()
  if (hold !== null) return Option.some(cases.Held.make({ question: Hold.guards.Question(hold) }))
  const ids = open.length > 0 ? open : isWaiting(task) ? task.needs : []
  return Array.isReadonlyArrayNonEmpty(ids) ? Option.some(cases.Needs.make({ ids })) : Option.none()
}

/** Whether the start button shows: the director may start the task now, or once the tasks it needs complete. */
export const startOffered = (block: Option.Option<StartBlock>): boolean =>
  Option.match(block, { onNone: () => true, onSome: StartBlock.guards.Needs })

/** The unfinished tasks a start waits on, when that is all that holds it back. */
export const startWaitsOn = (block: Option.Option<StartBlock>): ReadonlyArray<string> =>
  Option.match(Option.filter(block, StartBlock.guards.Needs), { onNone: () => [], onSome: ({ ids }) => ids })

/** The reply that records the launch for the director's start of ID `start`. */
export const launchFor = (thread: Thread, start: MessageId) =>
  Array.findFirst(thread.replies, (reply) => reply.labels[Labels.start] === start)

/** The director's start while its worker is still to be launched, whatever the lead or they wrote since; none while a hold stops it. */
export const pendingStart = (thread: Thread, owner: string) =>
  Option.filter(
    latestStart(thread, owner),
    (start) => Option.isNone(startBlock(thread.message)) && Option.isNone(launchFor(thread, start.id))
  )

/** The director's word on a task as the pages show it: their start still to be launched, else their answer to the ask, which a question is not. */
export const wordOf = (thread: Thread, owner: string, times?: Partial<AskTimes>) =>
  pendingStart(thread, owner).pipe(
    Option.map(({ start, at }) => ({ action: start, at, pending: true })),
    Option.orElse(() =>
      Option.fromNullOr(answerOf(thread, owner, times)).pipe(
        Option.filter(({ action }) => Action.settles(action)),
        Option.map(({ action, at }) => ({ action, at, pending: !leadActed(thread, action) }))
      )
    )
  )

/** "It waits on #1, #2". */
export const waitsOn = (ids: ReadonlyArray<string>): string => `It waits on ${taskRefs(ids)}`

/** Task IDs as people read them: "#1, #2". */
export const taskRefs = (ids: ReadonlyArray<string>): string => ids.map((id) => `#${id}`).join(", ")

const versionOf = ({ id, editedAt, revision }: Message, reasked: string | null): AskVersion => ({
  message: id,
  revision: Option.fromUndefinedOr(revision),
  editedAt: Option.fromNullOr(editedAt),
  reasked: Option.fromNullOr(reasked)
})

/** The lead's newest `owner-question` block, its questions, from its own replies or the task's text. */
export const leadAsked = (thread: Thread, reasked: string | null = null): Option.Option<Asked> => {
  const read = (message: Message) =>
    Option.map(readAsked(message), (asked): Asked => ({ ...asked, version: versionOf(message, reasked) }))
  return Array.findLast(thread.replies, (reply) => (byLead(thread, reply) ? read(reply) : Option.none())).pipe(
    Option.orElse(() => read(thread.message))
  )
}

/** The first question of the lead's newest ask. */
export const leadQuestion = (thread: Thread): Option.Option<Question> =>
  Option.flatMap(leadAsked(thread), (asked) => Array.head(asked.questions))

/** The lead's newest verdict on a review it passed to the director, from its own replies, and when the lead wrote it. */
const leadVerdict = (thread: Thread) =>
  Array.findLast(thread.replies, (reply) =>
    byLead(thread, reply)
      ? Option.map(readReview(reply), (review) => ({ review, at: reply.createdAt, reply }))
      : Option.none()
  )

/** Whether a message is the director's question before deciding, which changes nothing they were asked. */
export const isQuestion = (message: Message) =>
  message.by.profile === null && Action.Action.guards.QuestionFirst(Action.of(message))

// A review can display an older verdict even when a newer question exists.
// Unstructured submissions and written answers also depend on the surrounding thread, but for the director's own questions.
export const responseVersion = (thread: Thread, reasked: string | null): typeof ResponseVersion.Type => {
  const verdict = kindOf(thread.message) === "review" ? leadVerdict(thread) : Option.none()
  const source = Option.match(verdict, {
    onSome: ({ reply }) => versionOf(reply, reasked),
    onNone: () =>
      Option.match(leadAsked(thread, reasked), {
        onSome: (asked) => asked.version,
        onNone: () => versionOf(thread.message, reasked)
      })
  })
  const replies = thread.replies.filter((reply) => !reply.deleted && !isQuestion(reply))
  return {
    source,
    context: [thread.message, ...replies].map((m) => [m.id, m.revision, m.editedAt].join("/")).join("|")
  }
}

/** The choice the director has in a thread now: a review's from the lead's verdict, a decision's from its question. */
export const choiceOf = (thread: Thread): Option.Option<Question> =>
  kindOf(thread.message) === "review"
    ? leadVerdict(thread).pipe(
        Option.flatMap(({ review }) => Option.fromNullishOr(review.choice)),
        Option.orElse(() => leadQuestion(thread))
      )
    : leadQuestion(thread)

/**
 * The answer the ask came back after: the last thing the director decided in the thread, once an ask came after it
 * (until then it is their answer to the ask).
 */
const lastDecided = (thread: Thread, owner: string, times: Partial<AskTimes>) =>
  Array.findLast(thread.replies, (reply) => {
    const action = Action.ownersOf(reply, owner)
    const answer = action && { id: reply.id, action, at: reply.createdAt }
    return decisive(answer) ? Option.some(answer) : Option.none()
  }).pipe(Option.filter(({ id }) => answerOf(thread, owner, times)?.id !== id))

// A question goes with the ask it was about: once that closed, the next ask starts without it.
const lastWord = (thread: Thread, owner: string, times: Partial<AskTimes>): Ask["word"] =>
  Option.fromNullOr(latestAction(thread, owner)).pipe(
    Option.filter(({ action, at }) => Action.Action.guards.QuestionFirst(action) && at > (times.reasked ?? "")),
    Option.map(({ action, at }) => ({
      action,
      at,
      reply: Array.findLast(leadRepliesAfter(thread, at), (reply) => {
        const text = Option.liftPredicate(Owner.prose(reply.text), (words) => words !== "")
        return Option.isSome(text) || isAsk(reply) ? Option.some({ text, at: reply.createdAt }) : Option.none()
      })
    })),
    Option.orElse(() =>
      Option.map(lastDecided(thread, owner, times), ({ action, at }) => ({ action, at, reply: Option.none() }))
    )
  )

/** Whether a profile on a task is a worker's: not its lead's, nor one that only watches. */
export const isWorkerProfile = (profile: string | null | undefined, lead: string | null): profile is string =>
  profile != null && profile !== lead && !watchers.has(profile)

/**
 * The first two pictures of the submission: the worker's last posts in a row, so none from before the lead's or the
 * director's word in between, nor from before `since`.
 */
const picturesOf = (thread: Thread, since: Option.Option<string>): ReadonlyArray<Attachment> => {
  const lead = leadOf(thread.message)
  const isWorkers = ({ by }: Message) => isWorkerProfile(by.profile, lead)
  const isWatchers = ({ by }: Message) => Option.exists(Option.fromNullishOr(by.profile), (name) => watchers.has(name))
  const newestFirst = thread.replies.filter((post) => !post.deleted && !isWatchers(post)).toReversed()
  const submission = Array.takeWhile(
    Array.dropWhile(newestFirst, (post) => !isWorkers(post)),
    isWorkers
  )
  return Array.findFirst(submission, (post) => {
    if (Option.exists(since, (at) => post.createdAt <= at)) return Option.none()
    const pictures = filesOf(post).filter(({ kind }) => kind === "image")
    return pictures.length === 0 ? Option.none() : Option.some(pictures.slice(0, 2))
  }).pipe(Option.getOrElse(() => []))
}

/** What a review's card shows of the submission beside the lead's verdict. */
const resultIn = (thread: Thread, read: ThreadRead) => {
  const sentBack = Option.flatMap(read.owner, (owner) => lastDecided(thread, owner, read.times)).pipe(
    Option.filter(({ action }) => Action.Action.guards.SendBack(action))
  )
  return {
    pictures: picturesOf(
      thread,
      Option.map(sentBack, ({ at }) => at)
    ),
    prs: statusesOf(thread.message.labels, read.statuses)
  }
}

/** What an ask is read with beside its thread: when it was asked again, the director's principal, the PRs' statuses. */
interface ThreadRead {
  readonly times: Partial<AskTimes>
  readonly owner: Option.Option<string>
  readonly statuses: ReadonlyMap<string, Owner.PrStatus>
}

/**
 * An ask with what the app could read from its thread: the lead's question,
 * or its review's choice. It waits on the director from the lead's question when that
 * is newer than the Board's block: a task its worker blocked, which the lead
 * then put to the director, has waited on them since the lead asked.
 */
export const withThread = (found: Ask, thread: Thread | undefined, read: ThreadRead): Ask => {
  if (thread === undefined) return found
  const reasked = read.times.reasked ?? null
  const ask = Option.match(
    Option.filter(newestAsk(thread), ({ createdAt }) => createdAt > found.since),
    { onNone: () => found, onSome: ({ createdAt }) => ({ ...found, since: createdAt }) }
  )
  return {
    ...ask,
    ...(asksReview(ask.body) ? resultIn(thread, read) : {}),
    word: Option.flatMap(read.owner, (owner) => lastWord(thread, owner, read.times)),
    responseVersion: Option.some(responseVersion(thread, reasked)),
    body: asksReview(ask.body)
      ? Option.match(leadVerdict(thread), {
          onNone: () =>
            Option.match(leadQuestion(thread), {
              onNone: () => AskBody.cases.Submission.make({}),
              onSome: (choice) => AskBody.cases.Choice.make({ choice })
            }),
          onSome: ({ review, at }) => AskBody.cases.Review.make({ review, at })
        })
      : Option.match(leadAsked(thread, reasked), {
          onNone: () => AskBody.cases.Unread.make({}),
          onSome: (asked) => AskBody.cases.Decision.make({ asked })
        })
  }
}

/**
 * The PRs quiet for a working day, longest first: each PR an open task names, by its PR thread's status. A PR is
 * listed once, under the first task that names it.
 */
export const quietPrs = (
  open: ReadonlyArray<ThreadSummary>,
  statuses: ReadonlyMap<string, Owner.PrStatus>,
  now: string,
  week: Week
): Array<QuietPr> => {
  const found = new Map<string, QuietPr>()
  for (const { message } of open) {
    if (message.deleted || message.task == null || !openTaskStates.has(message.task.state)) continue
    for (const ref of Pr.refsOf(message.labels).prs) {
      const status = statuses.get(ref.key)
      if (found.has(ref.key) || status === undefined || status.quiet === null || status.state !== "open") continue
      if (!Pr.overdue(status.quiet.since, now, week)) continue
      found.set(ref.key, {
        ref,
        url: status.url,
        title: status.title,
        task: message.id,
        taskTitle: taskText(message).title,
        channel: message.channel,
        since: status.quiet.since,
        on: status.quiet.on,
        what: status.quiet.what
      })
    }
  }
  return [...found.values()].sort((a, b) => a.since.localeCompare(b.since))
}

/**
 * Today from the Board's answers. `threads` are the whole threads of the director's
 * open asks and of the tasks they acted on, and `owner` the principal the app
 * writes as. An ask the director answered leaves their list until the lead acts; one
 * they only asked about stays. Their
 * answer is the one to the newest ask (`answerOf`).
 */
export const make = (options: {
  readonly now: string
  readonly readyIds?: ReadonlySet<MessageId>
  readonly open: ReadonlyArray<ThreadSummary>
  readonly notes: ReadonlyArray<Message>
  readonly settled?: ReadonlyArray<ThreadSummary>
  readonly threads?: ReadonlyArray<Thread>
  readonly owner?: string
  readonly times?: ReadonlyMap<string, TaskTimes>
  /** The line of each request with open parts, by the ID its parts name and by each part's. */
  readonly requests?: ReadonlyMap<string, RequestLine>
  /** The PR threads' statuses, by PR key, for the quiet PRs. */
  readonly statuses?: ReadonlyMap<string, Owner.PrStatus>
  /** The Board's week, whose working days a quiet PR's wait counts (the default when not given). */
  readonly week?: Week | undefined
}): Today => {
  const threads = new Map((options.threads ?? []).map((thread) => [thread.message.id, thread]))
  const pending = Option.match(Option.fromNullishOr(options.owner), {
    onNone: () => [],
    onSome: (owner) =>
      Array.getSomes(
        Array.map([...threads], ([id, thread]) =>
          wordOf(thread, owner, options.times?.get(id)).pipe(
            Option.filter((word) => word.pending),
            Option.map(({ action, at }): PendingAnswer => ({ id, action, at }))
          )
        )
      )
  })
  const sent = new Set(pending.map((answer) => answer.id))
  const asks = needsOwner(options.open, options.times, options.requests)
    .filter((ask) => !(ask.waitingOn === "owner" && sent.has(ask.id)))
    .map((ask) =>
      ask.waitingOn === "owner"
        ? withThread(ask, threads.get(ask.id), {
            times: options.times?.get(ask.id) ?? {},
            owner: Option.fromUndefinedOr(options.owner),
            statuses: options.statuses ?? new Map()
          })
        : ask
    )
  const told = ({ answer, said, steps }: Pick<typeof Assignment.Type, "answer" | "said" | "steps">) =>
    Option.isSome(answer) ? 2 : Number(Option.isSome(steps) || Option.isSome(said))
  return {
    generatedAt: options.now,
    ownerName: Option.none(),
    feedLost: false,
    asks,
    pending,
    assigned: options.open
      .flatMap((thread) => {
        const { message } = thread
        const answer = Array.findFirst(pending, ({ id }) => id === message.id)
        if (Option.isNone(answer) && !(message.task && isClaimed(message.task))) return []
        const worker = Option.fromUndefinedOr(profileOf(message.task?.claim?.actor))
        const { replies = [] } = threads.get(message.id) ?? {}
        const { claimedAt } = options.times?.get(message.id) ?? {}
        const posts = Steps.postsOf(replies, worker, Option.fromNullishOr(claimedAt))
        const began = Order.max(Order.String)(lastActivity(thread), claimedAt ?? "")
        return [
          {
            ...(options.requests?.get(message.id) ?? { id: message.id, title: taskText(message).title }),
            channel: message.channel,
            at: Option.getOrElse(answer, () => ({ at: posts.at(-1)?.createdAt ?? began })).at,
            worker: Option.isSome(answer) ? Option.some(leadOf(message)) : worker,
            answer: Option.map(answer, ({ action }) => action),
            steps: Option.filter(Steps.stepsOf(posts), ({ steps }) => steps.some(({ done }) => !done)),
            said: Steps.saidIn(posts)
          }
        ]
      })
      .sort((a, b) => told(b) - told(a) || b.at.localeCompare(a.at))
      // A request's line once: the director's answer, else the newest of its workers that says what it does.
      .filter(({ id }, index, all) => all.findIndex((item) => item.id === id) === index)
      // The newest task first: a line keeps its place while its work goes on.
      .sort((a, b) => compareCursors(b.id, a.id)),
    completed: (options.settled ?? [])
      .flatMap((thread) => {
        const { message } = thread
        const { title } = taskText(message)
        return Option.toArray(completedAt(thread, options.times)).map((at) => ({
          id: message.id,
          channel: message.channel,
          title,
          at,
          result: resultOf(message.task)
        }))
      })
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 5),
    projects: projects(
      options.now,
      options.notes,
      asks,
      options.open,
      options.readyIds,
      new Set(pending.filter(({ action }) => Action.Action.guards.Start(action)).map(({ id }) => id))
    ),
    quiet: quietPrs(options.open, options.statuses ?? new Map(), options.now, options.week ?? defaultWeek)
  }
}

/** The director's answers that wait for their lead, by task. */
export const pendingAnswers = (today: Pick<Today, "pending">): ReadonlyMap<string, PendingAnswer> =>
  new Map(today.pending.map((answer) => [answer.id, answer]))

// --- What the pages say about the day, as data: the app puts it in words ------

const isStuck = (project: Project) => project.state === "stuck" || project.also === "stuck"

/** Who a sentence of the day is about: one or two projects by channel, or more by count. */
export const Subjects = Schema.TaggedUnion({
  Named: { channels: Schema.Array(Schema.String) },
  Counted: { count: Schema.Finite }
})
export type Subjects = typeof Subjects.Type

/**
 * The day as Today's headline tells it: how many asks wait on the director, then the projects that are stuck, moving and
 * quiet, from their state words alone (null when none is). The page says it in words.
 */
export const Day = Schema.Struct({
  asks: Schema.Finite,
  stuck: Schema.NullOr(Subjects),
  moving: Schema.NullOr(Subjects),
  quiet: Schema.NullOr(Subjects)
})
export type Day = typeof Day.Type

const subjectsOf = (projects: ReadonlyArray<Project>): Subjects | null =>
  projects.length === 0
    ? null
    : projects.length <= 2
      ? Subjects.cases.Named.make({ channels: projects.map((p) => p.channel) })
      : Subjects.cases.Counted.make({ count: projects.length })

/**
 * The asks that wait on the owner, as the cards Today shows and counts: one for each request, whose own task may ask
 * too, and one for any other ask.
 */
export const cardsOf = (asks: ReadonlyArray<Ask>): ReadonlyArray<Array.NonEmptyReadonlyArray<Ask>> => {
  const owner = asks.filter((ask) => ask.waitingOn === "owner")
  // "#" keeps the asks' order: an object puts bare numbers first.
  return Object.values(Array.groupBy(owner, (ask) => `#${Option.getOrElse(ask.request, () => ask).id}`))
}

export const day = (asks: ReadonlyArray<Ask>, projects: ReadonlyArray<Project>): Day =>
  Day.make({
    asks: cardsOf(asks).length,
    stuck: subjectsOf(projects.filter(isStuck)),
    moving: subjectsOf(projects.filter((p) => p.state === "moving")),
    quiet: subjectsOf(projects.filter((p) => p.state === "quiet"))
  })

/** The projects as the Projects tab's headline counts them: all, stuck, and waiting on the director. The page says it in words. */
export const ProjectCounts = Schema.Struct({ projects: Schema.Finite, stuck: Schema.Finite, waiting: Schema.Finite })
export type ProjectCounts = typeof ProjectCounts.Type

export const projectCounts = (projects: ReadonlyArray<Project>): ProjectCounts =>
  ProjectCounts.make({
    projects: projects.length,
    stuck: projects.filter(isStuck).length,
    waiting: projects.filter((p) => p.asks > 0).length
  })

/**
 * A project's line in a rail: the first sentence of where its lead says it is going. A lead's working note that was
 * not written for the director has no line: the page says so.
 */
export const projectLine = (project: Project): string | null =>
  StateNote.NoteBody.guards.Structured(project.note) ? StateNote.splitHeadline(project.note.direction).lead : null
