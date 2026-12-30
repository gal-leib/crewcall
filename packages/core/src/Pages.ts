/**
 * The Project and Task pages' models, and how to build them from what the
 * Board answers. Pure, like `Today`.
 */
import { Array, Option, Schema } from "effect"
import * as Action from "./Action.ts"
import { Attachment, filesOf } from "./Attachments.ts"
import {
  blockedOf,
  Hold,
  holdOfEvent,
  type Message,
  openTaskStates,
  profileOf,
  type Task,
  type TaskEvent,
  TaskState,
  type Thread,
  type ThreadSummary
} from "./Domain.ts"
import { isLeadProfile, type Profile } from "./Ids.ts"
import * as Jira from "./Jira.ts"
import * as Labels from "./Labels.ts"
import * as Owner from "./Owner.ts"
import { Pane } from "./Pane.ts"
import * as Pr from "./Pr.ts"
import { askedTitle, isAsk, readAsked } from "./Question.ts"
import * as Steps from "./Steps.ts"
import { checksHeading, resultOf, rootText, taskText } from "./TaskText.ts"
import { dayBefore, dayMillis, defaultTimeZone } from "./Time.ts"
import {
  Ask,
  AskBody,
  AskKind,
  askKind,
  askTimes,
  completedAt,
  firstLine,
  isApproval,
  isLaterWork,
  isLaunched,
  isOngoing,
  isParked,
  isPaused,
  isWorkerProfile,
  lastActivity,
  latestPark,
  leadOf,
  leadRepliesAfter,
  make as todayOf,
  PartCounts,
  type PendingAnswer,
  pendingAnswers,
  plain,
  PrCard,
  previouslyClaimed,
  Project,
  QuietPr,
  type RequestLine,
  RequestRef,
  startBlock,
  startOffered,
  startWaitsOn,
  statusesOf,
  type TaskTimes,
  WaitingOn,
  withThread,
  wordOf,
  WorkGroupKind
} from "./Today.ts"
import { watchers } from "./Wake.ts"

export { Attachment, FileKind, filesOf, kindOfType, mediaType } from "./Attachments.ts"
export { PrCard, statusesOf, WorkGroupKind } from "./Today.ts"

// How a status word is marked: `accent` waits on the director, `stuck` is stuck.
export const Tone = Owner.Tone
export type Tone = Owner.Tone

// --- What the rail says of a task, as data: the page puts it in words -------------

// When a later task starts: on a date, after other tasks, or on words only (the director's say, its park hold's words). `words`
// is the lead's for what it waits for.
export const Start = Schema.TaggedUnion({
  Dated: { until: Schema.String, words: Schema.NullOr(Schema.String) },
  After: { needs: Schema.Array(Schema.String), words: Schema.NullOr(Schema.String) },
  Words: { words: Schema.NullOr(Schema.String) }
})
export type Start = typeof Start.Type

// Why a later task is up next: it is ready now; it is due within a day (or overdue and not yet released); or
// every task it is parked after is done or in progress, and `ids` are those in progress.
export const UpNext = Schema.TaggedUnion({
  Ready: {},
  Due: { until: Schema.String, overdue: Schema.Boolean, words: Schema.NullOr(Schema.String) },
  AfterInProgress: { ids: Schema.Array(Schema.String), words: Schema.NullOr(Schema.String) }
})
export type UpNext = typeof UpNext.Type

// Why a task is held: its hold's words, or the PRs it waits on (`after=`, each `owner/repo#n`).
export const HeldWhy = Schema.TaggedUnion({
  Words: { words: Schema.String },
  AfterPrs: { prs: Schema.Array(Pr.Ref) }
})
export type HeldWhy = typeof HeldWhy.Type

/**
 * Where a task on the rail stands. `at` is its last activity. A submission or a decision waits on the director or on its lead
 * (`InReview`); `WithYou` is any other task held for the director; `Answered` is one the director answered whose answer the lead has not
 * taken yet; `Ongoing` repeats (`repeat=`); `Held` names the lead (`on`) when a worker's question holds it.
 */
export const Standing = Schema.TaggedUnion({
  Working: { at: Schema.String },
  Failed: { reason: Schema.NullOr(Schema.String), at: Schema.String },
  InReview: { waitingOn: WaitingOn, why: Schema.NullOr(Schema.String), at: Schema.String },
  WithYou: { why: Schema.NullOr(HeldWhy) },
  Answered: { action: Action.Action, at: Schema.String },
  Held: { why: Schema.NullOr(HeldWhy), on: Schema.NullOr(Schema.String) },
  Paused: { start: Start },
  Later: { start: Start },
  Ongoing: { start: Start },
  UpNext: { why: UpNext },
  NotStarted: { needs: Schema.Array(Schema.String) },
  Done: { result: Schema.NullOr(Schema.String), at: Schema.String }
})
export type Standing = typeof Standing.Type

/** Whether a rail row waits on the director: only such a row moves to the lead once they answer. */
export const waitsOnOwner = (standing: Standing): boolean =>
  Standing.guards.WithYou(standing) || (Standing.guards.InReview(standing) && standing.waitingOn === "owner")

// One task in a project's rail.
export const WorkItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  standing: Standing,
  // The director started it and its worker is still to be launched: the row says Starting, at the top of its group.
  starting: Schema.Boolean,
  // Its PRs that the follower has read, in label order.
  prs: Schema.optionalKey(Schema.Array(PrCard)),
  // Set on a request's line.
  parts: Schema.optionalKey(PartCounts)
})
export type WorkItem = typeof WorkItem.Type

export const WorkGroup = Schema.Struct({
  kind: WorkGroupKind,
  // Every task in the group, newest first: the page decides how many to show.
  items: Schema.Array(WorkItem)
})
export type WorkGroup = typeof WorkGroup.Type

export const ProjectPage = Schema.Struct({
  generatedAt: Schema.String,
  // Where "since you last looked" starts: when the director last opened this page, or a day ago.
  since: Schema.String,
  project: Project,
  // The director's asks in this project, as on Today.
  asks: Schema.Array(Ask),
  work: Schema.Array(WorkGroup),
  // The Board's time zone: the day and time a dated later task starts on.
  zone: Schema.String,
  // Its quiet PRs, as on Today.
  quiet: Schema.optionalKey(Schema.Array(QuietPr)),
  // What closing it leaves behind: worker panes that stop, and tasks still open.
  // `workers` is null when the launches could not be read.
  closing: Schema.optionalKey(Schema.Struct({ workers: Schema.NullOr(Schema.Finite), tasks: Schema.Finite }))
})
export type ProjectPage = typeof ProjectPage.Type

// Who wrote a message, as the page marks it: the director from the app, the task's lead, a worker, a watcher
// (`monitor`, whose alerts are for the lead), or anyone else.
export const Role = Schema.Literals(["you", "lead", "worker", "watcher", "other"])
export type Role = typeof Role.Type

// What a typed block in a message is to the director, for the blocks the page shows above the thread.
export const DataKind = Schema.Literals(["question", "review", "note"])
export type DataKind = typeof DataKind.Type

const dataKinds = new Map<string, DataKind>(DataKind.literals.map((kind) => [Owner.names[kind], kind] as const))

/**
 * A task event that carries meaning, as a marker between the thread's messages. `PickedUp` is again when `by` held it
 * before; `Held` is a hold no worker put on it, `Parked` one until its trigger. `PrNews` is the PR follower's line,
 * without its mention.
 */
export const ThreadEvent = Schema.TaggedUnion({
  PickedUp: { by: Schema.String, again: Schema.Boolean },
  Submitted: { by: Schema.String },
  StoppedToAsk: { by: Schema.String },
  Parked: {},
  Held: {},
  Unblocked: { by: Schema.NullOr(Schema.String) },
  Completed: { by: Schema.NullOr(Schema.String) },
  Failed: {},
  Canceled: {},
  Reopened: {},
  PrNews: { text: Schema.String },
  PrCommented: { ref: Pr.Ref, comment: Owner.PrLine, text: Schema.String }
})
export type ThreadEvent = typeof ThreadEvent.Type

// A row of the thread, oldest first: a message (its text is markdown, without the data it carries, mentions as the
// Board wrote them), or a marker of a task event.
export const ThreadRow = Schema.TaggedUnion({
  Message: {
    id: Schema.String,
    by: Schema.String,
    role: Role,
    at: Schema.String,
    text: Schema.String,
    // The typed blocks it carries that the page shows above the thread.
    data: Schema.Array(DataKind),
    files: Schema.Array(Attachment)
  },
  Event: { at: Schema.String, event: ThreadEvent }
})
export type ThreadRow = typeof ThreadRow.Type

/**
 * Where a task stands, as data the page words. `Starting`: the director started it and its worker is still to be launched,
 * `stuck` past `startStuckAfter`. `Asked`: it waits on the director (`answeredAt` once they answered and the lead has not acted).
 * `WaitingOnPrs`: claimed, and waiting on the PRs it names (`after=`). `Later`: parked on its trigger. `Held`: held for
 * anything else, `why` when known. `Queued`: ready, and `worker` held it before. `Waiting`: on the tasks it needs.
 */
export const TaskStanding = Schema.TaggedUnion({
  NotATask: {},
  Paused: { start: Start },
  Starting: { at: Schema.String, stuck: Schema.Boolean },
  Asked: { kind: AskKind, since: Schema.String, answeredAt: Schema.NullOr(Schema.String) },
  Working: { worker: Schema.NullOr(Schema.String), lastReportAt: Schema.NullOr(Schema.String) },
  WaitingOnPrs: { worker: Schema.NullOr(Schema.String), prs: Schema.Array(Pr.Ref) },
  InReview: { worker: Schema.NullOr(Schema.String), at: Schema.String },
  Later: { start: Start },
  Ongoing: { start: Start },
  StoppedToAsk: { worker: Schema.String, at: Schema.String },
  Held: { why: Schema.NullOr(HeldWhy) },
  Queued: { worker: Schema.NullOr(Schema.String) },
  Waiting: { needs: Schema.Array(Schema.String) },
  Done: { at: Schema.String },
  Failed: { at: Schema.String },
  Canceled: { at: Schema.String }
})
export type TaskStanding = typeof TaskStanding.Type

// What a task's worker is doing: on it, waiting for its review or for an answer to its question, parked, done,
// stopped (the task failed or was canceled), or not holding it now.
export const WorkerState = Schema.Literals([
  "working",
  "awaitingReview",
  "awaitingAnswer",
  "parked",
  "done",
  "stopped",
  "idle"
])
export type WorkerState = typeof WorkerState.Type

// A worker that stopped to ask: the short question it blocked the task with, and its message in full.
export const WorkerQuestion = Schema.Struct({
  by: Schema.String,
  reason: Schema.String,
  at: Schema.String,
  text: Schema.NullOr(Schema.String),
  files: Schema.Array(Attachment)
})
export type WorkerQuestion = typeof WorkerQuestion.Type

/** The director's last answer to one ask in a request, and what they were asked. Words at the terminal are a `DecisionInWords`. */
export const Decided = Schema.Struct({
  task: Schema.String,
  asked: Schema.String,
  // The ask's questions: `Decisions` has a pick for each.
  questions: Schema.Array(Schema.String),
  action: Action.Action,
  at: Schema.String
})
export type Decided = typeof Decided.Type

/** A request of the director's from the tasks that serve it (`part=`), its parts. */
export const Request = Schema.Struct({
  // What waits on the director, its own task's ask among them.
  asks: Schema.Array(Ask),
  // Newest first, as the files are.
  decided: Schema.Array(Decided),
  // Its parts but those that only asked something, the most pressing first and what is done last.
  work: Schema.Array(WorkGroup),
  files: Schema.Array(Schema.Struct({ task: Schema.String, file: Attachment }))
})
export type Request = typeof Request.Type

export const TaskPage = Schema.Struct({
  generatedAt: Schema.String,
  zone: Schema.String,
  id: Schema.String,
  channel: Schema.String,
  title: Schema.String,
  // Set when tasks serve it: the page is a request's.
  request: Schema.OptionFromOptionalKey(Request),
  // The request it is a part of.
  partOf: Schema.OptionFromOptionalKey(RequestRef),
  // Null when the thread is not a task.
  state: Schema.NullOr(TaskState),
  // What it is held for, when it is.
  hold: Schema.NullOr(Hold),
  standing: TaskStanding,
  // Set while a worker holds the task on a question of its own.
  stopped: Schema.optionalKey(Schema.NullOr(WorkerQuestion)),
  // The director's newest note about this task from the app, and whether the lead has written since.
  told: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ text: Schema.String, at: Schema.String, replied: Schema.Boolean }))
  ),
  // The thread's newest message ID: a `#n` above it in a document is not a task on this Board.
  head: Schema.optionalKey(Schema.String),
  // Set when the task is one of the director's asks or a review with the lead: the lead's questions or verdict.
  body: Schema.NullOr(AskBody),
  responseVersion: Ask.fields.responseVersion,
  pictures: Ask.fields.pictures,
  word: Ask.fields.word,
  waitingOn: Schema.NullOr(WaitingOn),
  since: Schema.String,
  // The thread's newest message as this page read it: an action sent from the page names it as `seen`.
  lastActivityAt: Schema.String,
  lead: Schema.String,
  // The director's latest action from the app, `pending` until the lead acts on it.
  answer: Schema.NullOr(Schema.Struct({ action: Action.Action, at: Schema.String, pending: Schema.Boolean })),
  // Set when the director can start this task: an open task nobody holds, later or not, that waits on no question. The
  // trigger their start overrides, the unfinished tasks it needs (the button is off while there are any), and the lead
  // the start goes to.
  start: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        trigger: Schema.NullOr(Start),
        blockedBy: Schema.Array(Schema.String),
        lead: Schema.String
      })
    )
  ),
  // The steps of the worker on it, while the task is open.
  steps: Schema.OptionFromOptionalKey(Steps.Steps),
  // The worker's newest report, as markdown: what it submitted once the task is in review or done.
  submission: Schema.NullOr(
    Schema.Struct({
      // The message it is: the thread shows it once, here.
      id: Schema.String,
      text: Schema.String,
      files: Schema.Array(Attachment),
      by: Schema.optionalKey(Schema.String),
      at: Schema.optionalKey(Schema.String)
    })
  ),
  // How it ended: a completed task's result, a failed or canceled one's reason.
  result: Schema.optionalKey(Schema.NullOr(Schema.String)),
  // The task's text after its title, as markdown, and the files on that post.
  brief: Schema.String,
  files: Schema.Array(Attachment),
  // The thread's size, and its rows when the app could read them: the messages, with a marker between them
  // for each task event that carries meaning.
  messages: Schema.Finite,
  fromYou: Schema.Finite,
  thread: Schema.Array(ThreadRow),
  waitingOnThis: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
  worker: Schema.NullOr(
    Schema.Struct({ profile: Schema.String, state: WorkerState, pane: Schema.OptionFromNullOr(Pane) })
  ),
  // Its labels but `board.task` (the state says it) and `pane` (a pane's id means nothing to a reader).
  labels: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })),
  // Its PRs as their PR threads stand (pr-status), in label order: the page's PR strip.
  prs: Schema.optionalKey(Schema.Array(PrCard)),
  jira: Schema.Array(Jira.Ticket)
})
export type TaskPage = typeof TaskPage.Type

export class NotFound extends Schema.TaggedError<NotFound>()(
  "NotFound",
  { what: Schema.String },
  { httpApiStatus: 404 }
) {}

// --- From the Board --------------------------------------------------------

// The PRs a task waits on (`after=`). The follower drops each as it merges.
const afterPrs = (message: Message): ReadonlyArray<Pr.Ref> => Pr.refsOf(message.labels).after

// Why a held task is held: a worker's question to the lead first, else the PRs it waits on, else `reason`.
const heldWhy = (message: Message, reason: string | null): HeldWhy | null => {
  const after = afterPrs(message)
  const words = reason === null ? null : HeldWhy.cases.Words.make({ words: reason })
  if (after.length === 0 || (Hold.guards.Question(message.task?.blocked) && reason !== null)) return words
  return HeldWhy.cases.AfterPrs.make({ prs: after })
}

// The Board standing shared by both pages. A claim describes the worker even when
// the thread also carries a decision for the director. The decision stays in the ask body.
const phaseOf = (message: Message, task: Task) => {
  switch (task.state) {
    case "completed":
    case "failed":
    case "canceled":
      return task.state
    case "claimed":
      return afterPrs(message).length ? "waitingOnPrs" : "working"
    case "blocked":
    case "ready":
    case "waiting":
      if (isApproval(task.blocked)) return "review"
      if (Labels.isAskOwner(message.labels)) return "asked"
      if (isOngoing(message)) return "ongoing"
      if (isPaused(message)) return "paused"
      if (isLaterWork(message)) return "later"
      if (task.state === "blocked") return "held"
      if (isLaunched(message)) return previouslyClaimed(message) ? "held" : "working"
      return task.state
  }
}

type Phase = ReturnType<typeof phaseOf>

// `since` is where Done starts: "" lists all of it. A failure stays listed for at least a day.
const groupOf = (
  phase: Phase,
  thread: ThreadSummary,
  window: { readonly since: string; readonly failed: string },
  times: ReadonlyMap<string, TaskTimes> | undefined
): WorkGroupKind | null => {
  switch (phase) {
    case "working":
    case "ongoing":
    case "review":
    case "later":
      return phase
    case "asked":
    case "waitingOnPrs":
    case "paused":
    case "held":
      return "held"
    case "failed":
      return lastActivity(thread) >= window.failed ? "working" : null
    case "ready":
    case "waiting":
      return "notStarted"
    case "completed": {
      const at = completedAt(thread, times)
      return Option.getOrElse(at, () => lastActivity(thread)) >= window.since ? "done" : null
    }
    case "canceled":
      return null
  }
}

// Why a task is held, as the rail's second line: its hold's words, and nothing when they only repeat the title.
const reasonLine = (message: Message, title: string): string | null => {
  const words = message.task?.blocked?.words
  if (words === undefined) return null
  const text = firstLine(words)
  return text.length === 0 || plain(title).includes(plain(text)) || plain(text).includes(plain(title)) ? null : text
}

// A held task: why, and whom it waits on: the director when it is theirs to answer, its lead on a worker's question. Any other
// hold names no one.
const held = (message: Message, why: HeldWhy | null): Standing =>
  Labels.isAskOwner(message.labels)
    ? Standing.cases.WithYou.make({ why })
    : Standing.cases.Held.make({ why, on: Hold.guards.Question(message.task?.blocked) ? leadOf(message) : null })

// Where a task on the rail stands; null for a canceled one, which the rail never lists (`groupOf`).
const standingOf = (
  thread: ThreadSummary,
  task: Task,
  title: string,
  // Its current park@1, when read: what a later task waits for.
  park: Owner.Park | undefined,
  // Why it is up next (`upNextOf`), when it is.
  upNext: UpNext | null,
  at: string
): Standing | null => {
  const { message } = thread
  if (upNext !== null) return Standing.cases.UpNext.make({ why: upNext })
  switch (phaseOf(message, task)) {
    case "paused":
      return Standing.cases.Paused.make({ start: startOf(message, Option.fromUndefinedOr(park)) })
    case "later":
      return Standing.cases.Later.make({ start: startOf(message, Option.fromUndefinedOr(park)) })
    case "ongoing":
      return Standing.cases.Ongoing.make({ start: startOf(message, Option.fromUndefinedOr(park)) })
    case "working":
      return Standing.cases.Working.make({ at })
    case "waitingOnPrs":
      return Standing.cases.Held.make({ why: heldWhy(message, null), on: null })
    case "failed":
      return Standing.cases.Failed.make({ reason: task.reason, at })
    case "review":
      return Standing.cases.InReview.make({
        waitingOn: Labels.isAskOwner(message.labels) ? "owner" : "lead",
        why: reasonLine(message, title),
        at
      })
    case "asked":
    case "held":
      return held(message, heldWhy(message, reasonLine(message, title)))
    case "waiting":
    case "ready":
      return Standing.cases.NotStarted.make({ needs: task.state === "waiting" ? task.needs : [] })
    case "completed":
      return Standing.cases.Done.make({ result: Option.getOrNull(resultOf(task)), at })
    case "canceled":
      return null
  }
}

const item = (
  thread: ThreadSummary,
  statuses: ReadonlyMap<string, Owner.PrStatus> | undefined,
  park: Owner.Park | undefined,
  upNext: UpNext | null,
  at: string
): WorkItem | null => {
  const { message } = thread
  const task = message.task
  const title = taskText(message).title
  const standing = task ? standingOf(thread, task, title, park, upNext, at) : null
  if (standing === null) return null
  const prs = statusesOf(message.labels, statuses)
  return {
    id: message.id,
    title,
    standing,
    starting: false,
    ...(prs.length === 0 ? {} : { prs })
  }
}

const groupOrder = WorkGroupKind.literals

// --- Later, as what comes next ----------------------------------------

// From its current park@1 first, then from how it was parked the old way: the needs the Board still waits on, its
// park hold's words. The Board keeps a task's needs once they are met, so only a waiting task waits on them.
const startOf = (message: Message, park: Option.Option<Owner.Park>, view: "rail" | "task" = "rail"): Start => {
  const task = message.task
  if (Option.isSome(park)) return parkStart(park.value)
  if (task?.state === "waiting" && task.needs.length > 0)
    return Start.cases.After.make({ needs: task.needs, words: null })
  // Only the rail shortens the words and drops a repeated title.
  const words =
    view === "task"
      ? Option.fromNullishOr(task?.blocked?.words).pipe(Option.filter((text) => text.length > 0))
      : Option.fromNullishOr(reasonLine(message, taskText(message).title))
  return Start.cases.Words.make({ words: Option.getOrNull(words) })
}

// What a park@1 waits for: a date, other tasks, or the lead's words alone.
const parkStart = (park: Owner.Park): Start =>
  park.until !== undefined
    ? Start.cases.Dated.make({ until: park.until, words: park.when })
    : park.after !== undefined
      ? Start.cases.After.make({ needs: park.after, words: park.when })
      : Start.cases.Words.make({ words: park.when })

// --- Up next -------------------------------------------------------------

// Being worked: claimed, or submitted and waiting for review. It cuts across groupOf's groups (a claimed task waiting
// on PRs is Held there): keep the two in step when a state or hold is added.
const inProgress = (message: Message | undefined) =>
  message?.task?.state === "claimed" || isApproval(message?.task?.blocked)

/**
 * Why a later task is up next, else null: it is ready now; every task it is parked after is done or in progress, and
 * one is in progress; or it is due within a day, or overdue and not yet released. `known` is the project's tasks by
 * id: a need missing from it (another channel's, or completed too long ago to be read) is not known done, so the task
 * stays in Later.
 */
const upNextOf = (
  message: Message,
  park: Owner.Park | undefined,
  known: ReadonlyMap<string, Message>,
  now: string
): UpNext | null => {
  if (message.task?.state === "ready") return UpNext.cases.Ready.make({})
  return Start.match(startOf(message, Option.fromUndefinedOr(park)), {
    Dated: ({ until, words }) => {
      const left = Date.parse(until) - Date.parse(now)
      return left > dayMillis ? null : UpNext.cases.Due.make({ until, overdue: left < 0, words })
    },
    After: ({ needs, words }) => {
      const going = needs.filter((id) => inProgress(known.get(id)))
      const done = (id: string) => known.get(id)?.task?.state === "completed"
      if (going.length === 0 || !needs.every((id) => going.includes(id) || done(id))) return null
      return UpNext.cases.AfterInProgress.make({ ids: going, words })
    },
    Words: () => null
  })
}

const byId = (a: ThreadSummary, b: ThreadSummary) => Number(a.message.id) - Number(b.message.id)
// Ascending, with Infinity (no place) last and equal to itself.
const ascending = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1)

/**
 * The Later group soonest first: dated tasks by their date; then tasks after others, those whose needs are all off
 * Later (being worked, in review, done) first, by their first need's place on the rail, and after them each chain
 * that waits on a later task, behind the task its chain starts from; then tasks on words only, oldest first, and
 * the chains that start from one of them. `rail` is each task's place in the groups above Later.
 */
export const laterOrder = (
  threads: ReadonlyArray<ThreadSummary>,
  parks: ReadonlyMap<string, Owner.Park>,
  rail: ReadonlyMap<string, number>
): Array<ThreadSummary> => {
  const dated: Array<{ readonly t: ThreadSummary; readonly until: string }> = []
  const after: Array<ThreadSummary> = []
  const words: Array<ThreadSummary> = []
  const needs = new Map<string, ReadonlyArray<string>>()
  for (const t of threads) {
    Start.match(startOf(t.message, Option.fromUndefinedOr(parks.get(t.message.id))), {
      Dated: ({ until }) => dated.push({ t, until }),
      After: (start) => {
        after.push(t)
        needs.set(t.message.id, start.needs)
      },
      Words: () => words.push(t)
    })
  }
  const ids = new Set(threads.map((t) => t.message.id))
  const later = (id: string) => ids.has(id)
  const needsOf = (id: string) => needs.get(id) ?? []
  const waitsOnLater = (t: ThreadSummary) => needsOf(t.message.id).some(later)
  const firstPlace = (t: ThreadSummary) => rail.get(needsOf(t.message.id)[0] ?? "") ?? Number.POSITIVE_INFINITY

  dated.sort((a, b) => a.until.localeCompare(b.until) || byId(a.t, b.t))
  const free = after
    .filter((t) => !waitsOnLater(t))
    .sort((a, b) => ascending(firstPlace(a), firstPlace(b)) || byId(a, b))
  words.sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt) || byId(a, b))
  const first = [...dated.map(({ t }) => t), ...free]
  const placed = new Map([...first, ...words].map((t, index) => [t.message.id, index]))
  // A chain: follow each task's first later need back to a task already placed; a cycle has no root and goes last.
  const rootOf = (id: string) => {
    let at = id
    for (let depth = 1; depth <= threads.length; depth++) {
      at = needsOf(at).find(later) ?? at
      const root = placed.get(at)
      if (root !== undefined) return { root, depth }
    }
    return { root: Number.POSITIVE_INFINITY, depth: 0 }
  }
  const chains = after
    .filter(waitsOnLater)
    .map((t) => ({ t, ...rootOf(t.message.id) }))
    .sort((a, b) => ascending(a.root, b.root) || a.depth - b.depth || byId(a.t, b.t))
  // A chain that starts from a task on words cannot start before it.
  const fromWords = (chain: { readonly root: number }) => chain.root >= first.length
  return [
    ...first,
    ...chains.filter((chain) => !fromWords(chain)).map(({ t }) => t),
    ...words,
    ...chains.filter(fromWords).map(({ t }) => t)
  ]
}

/** A project's rail from its tasks: what changed since `since` (a day ago by default), and what is open. */
export const work = (
  tasks: ReadonlyArray<ThreadSummary>,
  now: string,
  times?: ReadonlyMap<string, TaskTimes>,
  since: string = dayBefore(now),
  // The director's answers the lead has not taken yet (`Today.pendingAnswers`): a start shows Starting, at the top of its
  // group; any other answer shows the task with the lead.
  pending: ReadonlyMap<string, PendingAnswer> = new Map(),
  statuses?: ReadonlyMap<string, Owner.PrStatus>,
  // The current park@1 of each later task, when read: what orders Later.
  parks: ReadonlyMap<string, Owner.Park> = new Map()
): Array<WorkGroup> => {
  // The earlier of the two ISO times.
  const failed = [since, dayBefore(now)].sort()[0] ?? since
  const groups = new Map<WorkGroupKind, Array<ThreadSummary>>()
  const live = tasks.filter((t) => !t.message.deleted)
  // A done task moved when it completed, whatever was said on it later; any other when it was last active.
  const movedAt = (thread: ThreadSummary) => Option.getOrElse(completedAt(thread, times), () => lastActivity(thread))
  const known = new Map(live.map((t) => [t.message.id, t.message]))
  // Why each up next task is up next.
  const why = new Map<string, UpNext>()
  for (const thread of live) {
    if (!thread.message.task) continue
    const kind = groupOf(phaseOf(thread.message, thread.message.task), thread, { since, failed }, times)
    if (kind === null) continue
    const upNext = kind === "later" ? upNextOf(thread.message, parks.get(thread.message.id), known, now) : null
    if (upNext !== null) why.set(thread.message.id, upNext)
    const group = upNext === null ? kind : "upNext"
    const list = groups.get(group)
    if (list === undefined) groups.set(group, [thread])
    else list.push(thread)
  }
  const started = (thread: ThreadSummary) =>
    Action.Action.guards.Start(pending.get(thread.message.id)?.action) ? 0 : 1
  const itemOf = (thread: ThreadSummary): Array<WorkItem> => {
    const id = thread.message.id
    const shown = item(thread, statuses, parks.get(id), why.get(id) ?? null, movedAt(thread))
    if (shown === null) return []
    const answer = pending.get(id)
    if (answer === undefined) return [shown]
    if (Action.Action.guards.Start(answer.action)) return [{ ...shown, starting: true }]
    // Only a row that waits on the director moves to the lead: a worker's, a later or a failed task keeps its standing.
    if (!waitsOnOwner(shown.standing)) return [shown]
    return [{ ...shown, standing: Standing.cases.Answered.make({ action: answer.action, at: answer.at }) }]
  }
  const sorted = new Map(
    groupOrder.map((kind) => [
      kind,
      [...(groups.get(kind) ?? [])].sort((a, b) => started(a) - started(b) || movedAt(b).localeCompare(movedAt(a)))
    ])
  )
  // Up next and Later each in Later's order, by each task's place in the groups above it.
  const placesOf = (threads: ReadonlyArray<ThreadSummary>) =>
    new Map(threads.map((thread, index) => [thread.message.id, index]))
  const above = groupOrder
    .filter((kind) => kind !== "upNext" && kind !== "later")
    .flatMap((kind) => sorted.get(kind) ?? [])
  const startedFirst = (threads: ReadonlyArray<ThreadSummary>) => [...threads].sort((a, b) => started(a) - started(b))
  const upNext = startedFirst(laterOrder(sorted.get("upNext") ?? [], parks, placesOf(above)))
  sorted.set("upNext", upNext)
  sorted.set("later", startedFirst(laterOrder(sorted.get("later") ?? [], parks, placesOf([...above, ...upNext]))))
  return groupOrder.flatMap((kind): Array<WorkGroup> => {
    const threads = sorted.get(kind) ?? []
    return threads.length === 0 ? [] : [{ kind, items: threads.flatMap(itemOf) }]
  })
}

/** The files of the message `file` came on, in their order; none when no message of the task carries it. */
export const filesWith = (task: Pick<TaskPage, "files" | "thread">, file: string): ReadonlyArray<Attachment> =>
  [task, ...task.thread.filter(ThreadRow.guards.Message)].find(({ files }) => files.some(({ id }) => id === file))
    ?.files ?? []

// --- A request, from its parts -----------------------------------------------

/** A thread read whole, as the task list would summarise it. */
export const summaryOf = (thread: Thread): ThreadSummary => {
  const replies = thread.replies.filter((reply) => !reply.deleted)
  return { message: thread.message, replies: replies.length, last: replies.at(-1) ?? null }
}

/** What the director decided in a thread: their last answer to each ask, whichever lead put it. A worker's post is no ask. */
const decidedIn = (thread: Thread, owner: string): ReadonlyArray<Decided> => {
  let ask = Option.liftPredicate(thread.message, isAsk)
  const decided = new Map<string, Decided>()
  for (const reply of thread.replies) {
    const byLead = !reply.deleted && isLeadProfile(reply.by.profile)
    if (byLead && isAsk(reply)) ask = Option.some(reply)
    // Their words at the terminal are in the lead's reply.
    const action = (byLead ? Owner.closureOf(reply) : Option.none()).pipe(
      Option.filter(Owner.AskClosure.guards.terminal),
      Option.map(({ words }) => Action.Action.cases.DecisionInWords.make({ text: words })),
      Option.orElse(() => Option.fromNullOr(Action.ownersOf(reply, owner))),
      Option.filter(Action.Action.isAnyOf(["Decision", "Decisions", "DecisionInWords", "Accept"]))
    )
    if (Option.isNone(action)) continue
    const asked = Option.flatMap(ask, readAsked)
    decided.set(Option.getOrElse(ask, () => reply).id, {
      task: thread.message.id,
      asked: Option.getOrElse(Option.flatMapNullishOr(asked, askedTitle), () => rootText(thread.message, owner).title),
      questions: Option.toArray(asked).flatMap(({ questions }) => questions.map(({ question }) => question)),
      action: action.value,
      at: reply.createdAt
    })
  }
  return [...decided.values()]
}

/** A request as its page shows it, from its own thread and its parts', each read whole. */
export const requestOf = (
  root: Thread,
  parts: ReadonlyArray<Thread>,
  read: {
    readonly now: string
    readonly owner: string
    readonly times: ReadonlyMap<string, TaskTimes>
    readonly statuses?: ReadonlyMap<string, Owner.PrStatus>
    /** The current park of each parked one. */
    readonly parks: ReadonlyMap<string, Owner.Park>
  }
): Request => {
  const { labels } = root.message
  // The request's own task counts once it had a worker or asked something: until then it only holds the words.
  const own = Option.isSome(Labels.paneOf(labels)) || Labels.isAskOwner(labels)
  const threads = own ? [root, ...parts] : parts
  const summaries = threads.map(summaryOf)
  const today = todayOf({ ...read, open: summaries, notes: [], threads })
  const everyone = [root, ...parts]
  const newest = <A extends { readonly at: string }>(items: ReadonlyArray<A>) =>
    items.toSorted((a, b) => b.at.localeCompare(a.at))
  const decided = newest(everyone.flatMap((thread) => decidedIn(thread, read.owner)))
  // A task with no worker that only put a question to them: it is among the asks, or the decisions.
  const worked = new Set(
    threads.flatMap(({ message }) => (Option.isSome(Labels.paneOf(message.labels)) ? [message.id] : []))
  )
  const onlyAsked = (kind: WorkGroupKind, { id, standing }: WorkItem) =>
    !worked.has(id) && (waitsOnOwner(standing) || (kind === "done" && decided.some(({ task }) => task === id)))
  const files = newest(
    everyone.flatMap((thread) =>
      [thread.message, ...thread.replies]
        .filter((post) => !post.deleted)
        .flatMap((post) => filesOf(post).map((file) => ({ task: thread.message.id, file, at: post.createdAt })))
    )
  )
  return {
    asks: today.asks.filter((ask) => ask.waitingOn === "owner"),
    decided,
    work: work(summaries, read.now, read.times, "", pendingAnswers(today), read.statuses, read.parks)
      .map(({ items, kind }) => ({ kind, items: items.filter((item) => !onlyAsked(kind, item)) }))
      .filter(({ items }) => items.length > 0)
      .toSorted((a, b) => Number(a.kind === "done") - Number(b.kind === "done")),
    // A file sent again replaces the one before it.
    files: Array.dedupeWith(files, (a, b) => a.task === b.task && a.file.name === b.file.name)
  }
}

export const partCounts = ({ asks, work }: Pick<Request, "asks" | "work">): PartCounts => ({
  asks: asks.length,
  states: work.flatMap(({ items, kind }) =>
    items
      .filter(({ standing }) => !waitsOnOwner(standing))
      .map(({ standing }) => (Standing.guards.Failed(standing) ? "failed" : kind))
  )
})

export const requestRef = (root: Message, owner: string): RequestRef => ({
  id: root.id,
  title: rootText(root, owner).title
})

/** A project's work with one line for each request in place of its open parts, but those that repeat, where the most pressing of them stood. */
export const withRequests = (
  groups: ReadonlyArray<WorkGroup>,
  lines: ReadonlyMap<string, RequestLine>
): Array<WorkGroup> => {
  const shown = new Set<string>()
  const inPlace = (item: WorkItem): Array<WorkItem> => {
    if (Standing.isAnyOf(["Done", "Failed", "Ongoing"])(item.standing)) return [item]
    const line = Option.fromUndefinedOr(lines.get(item.id))
    if (Option.isNone(line)) return [item]
    if (shown.has(line.value.id)) return []
    shown.add(line.value.id)
    return [{ ...line.value, standing: item.standing, starting: false }]
  }
  return groups
    .map(({ items, kind }) => ({ kind, items: items.flatMap(inPlace) }))
    .filter(({ items }) => items.length > 0)
}

// --- Words from a thread -----------------------------------------------------

// A worker's report as the page shows it.
const submissionOf = (report: Message, by: string) => ({
  id: report.id,
  text: Owner.prose(report.text),
  files: filesOf(report),
  by,
  at: report.createdAt
})

/** How long a start of the director's waits with no word from its lead before the Task page calls it stuck. */
export const startStuckAfter = 15 * 60_000

// What the thread is built from: the Board's task events and the thread's messages, in the order they happened.
type Moment =
  | { readonly at: string; readonly order: number; readonly event: TaskEvent }
  | { readonly at: string; readonly order: number; readonly reply: Message }

const orderOf = (id: string, fallback: number) => {
  const n = Number(id)
  return Number.isFinite(n) && id.length > 0 ? n : fallback
}

/**
 * A task's page from its summary in the task list and, when the app could
 * read it, its whole thread and its task events: where it stands, the
 * lead's question or verdict, a worker's own question, the director's latest answer
 * and note, the worker's newest report with its files, and the thread: its
 * messages, with what happened to the task marked between them. All of it is
 * data: the page puts it in words. Without the thread, the page has the brief
 * and the thread's size alone.
 */
export const taskPage = (
  summary: ThreadSummary,
  found: Ask | undefined,
  now: string,
  read?: {
    readonly thread: Thread
    readonly owner: string
    readonly events?: ReadonlyArray<TaskEvent>
    readonly earlierMoves?: ReadonlyArray<TaskEvent>
    /** The worker the task's pane was launched as, when it was: a worker launch's profile. */
    readonly launchedWorker: Option.Option<Profile>
    // The tasks it needs that have not completed, when the source read them.
    readonly openNeeds?: ReadonlyArray<string>
    /** The PR threads' statuses, by PR key. */
    readonly statuses?: ReadonlyMap<string, Owner.PrStatus>
    /** The lead's park that still stands (`Park.current`), when the source read it. */
    readonly park?: Owner.Park | null
    readonly zone?: string
    /** The site of the tickets it names (`JIRA_SITE`); without it the page shows none. */
    readonly jiraSite?: Option.Option<string>
    /** What serves it, when tasks do (`requestOf`). */
    readonly request?: Option.Option<Request>
    readonly partOf?: Option.Option<RequestRef>
  }
): TaskPage => {
  const { message } = summary
  const task = message.task
  const times = askTimes(read?.events ?? [], message)
  const ask =
    found && read
      ? withThread(found, read.thread, {
          times,
          owner: Option.fromUndefinedOr(read.owner),
          statuses: read.statuses ?? new Map()
        })
      : found
  const labels = Object.entries(message.labels)
    .filter(([key]) => key !== "board.task" && key !== "pane")
    .map(([key, value]) => ({ key, value }))
  const answer = Option.flatMap(Option.fromUndefinedOr(read), (r) => wordOf(r.thread, r.owner, times))
  const replies = read ? read.thread.replies.filter((reply) => !reply.deleted) : []
  const events = (read?.events ?? []).filter((event) => event.type.startsWith("task."))
  const lead = leadOf(message)
  // The director's own messages are the app's actions: the Board's owner also writes as leads without a profile. Read once.
  const ownersActions = new Map(replies.map((reply) => [reply.id, read ? Action.ownersOf(reply, read.owner) : null]))
  const ownersAction = (reply: Message): Action.Action | null => ownersActions.get(reply.id) ?? null
  const fromOwner = (reply: Message) => ownersAction(reply) !== null
  const name = (by: Message["by"]) => by.profile ?? by.actor.replace(/^.*:/, "")
  const workerProfile = (profile: string | null | undefined): profile is string => isWorkerProfile(profile, lead)
  const moves = [...(read?.earlierMoves ?? []), ...events]
  const lastClaim = moves.findLast((event) => event.type === "task.claimed")
  // `accept` claims immediately before completing. Exclude that claim even if the task's lead changed.
  const completionClaim =
    task?.state === "completed" &&
    moves.findLast((event) => event.type === "task.completed")?.payload?.by?.profile === lastClaim?.payload?.by?.profile
      ? lastClaim
      : undefined
  // The worker a claim names: none for the accept's claim, the lead's or a watcher's.
  const claimantOf = (event: TaskEvent): string | undefined =>
    event.type === "task.claimed" && event !== completionClaim
      ? [event.payload?.by?.profile].find(workerProfile)
      : undefined
  const claimants = moves.map(claimantOf).filter((profile) => profile !== undefined)
  const holder = [profileOf(task?.claim?.actor)].find(workerProfile)
  const launched = Option.flatMap(Option.fromUndefinedOr(read), ({ launchedWorker }) => launchedWorker)
  const workers = new Set([...claimants, holder, ...Option.toArray(launched)].filter(workerProfile))
  const isWorker = (profile: string | null) => profile !== null && workers.has(profile)
  const roleOf = (reply: Message): Role => {
    if (fromOwner(reply)) return "you"
    const profile = reply.by.profile
    if (profile === lead) return "lead"
    if (profile !== null && watchers.has(profile)) return "watcher"
    return isWorker(profile) ? "worker" : "other"
  }
  const who = (reply: Message) => (fromOwner(reply) ? "you" : name(reply.by))
  const reports = replies.filter((reply) => roleOf(reply) === "worker")
  const worker = holder ?? claimants.at(-1) ?? reports.at(-1)?.by.profile ?? null
  const claim = Option.fromUndefinedOr(moves.findLast((event) => claimantOf(event) === worker)?.createdAt)
  // `submit` posts its checks after a report the worker had already posted.
  const report = reports.findLast((reply) => !reply.text.startsWith(checksHeading))
  const lastReport = reports.at(-1)
  const starting = Option.filter(answer, ({ action, pending }) => pending && Action.Action.guards.Start(action))

  // --- Why it is held ---
  const held = task?.blocked ?? null
  const parked = isParked(message)
  const trigger = () => startOf(message, Option.fromNullishOr(read?.park), "task")
  const askOwner = Labels.isAskOwner(message.labels)
  // The Board's own word on when it blocked, when its events say; else the worker's last word before it stopped.
  const lastBlock = events.findLast((event) => event.type === "task.blocked")
  const lastMove = events.findLast((event) => event.type === "task.claimed" || event.type === "task.unblocked")
  const blockEvent =
    lastBlock !== undefined && (lastMove === undefined || lastBlock.createdAt >= lastMove.createdAt) ? lastBlock : null
  const byWorker =
    held !== null && worker !== null && !parked && (Hold.guards.Question(held) || (isApproval(held) && !askOwner))
  const heldAt = blockEvent?.createdAt ?? (byWorker ? lastReport?.createdAt : undefined) ?? lastActivity(summary)
  const stopped: WorkerQuestion | null =
    byWorker && worker !== null && Hold.guards.Question(held)
      ? {
          by: worker,
          reason: held.words,
          at: heldAt,
          text: lastReport ? Owner.prose(lastReport.text) : null,
          files: lastReport ? filesOf(lastReport) : []
        }
      : null

  // --- Whether the director can start it: the button shows, off, while it waits on an unfinished task ---
  // A request's parts are its work: there is nothing of its own to start.
  const request = read?.request ?? Option.none()
  const block = startBlock(message, read?.openNeeds)
  const start =
    Option.isNone(starting) && Option.isNone(request) && startOffered(block)
      ? {
          trigger: parked ? trigger() : null,
          blockedBy: startWaitsOn(block),
          lead
        }
      : null

  // --- Where it stands ---
  const standing = ((): TaskStanding => {
    if (!task) return TaskStanding.cases.NotATask.make({})
    // The director started it and it is still to be launched, unless the lead parked it again since.
    if (Option.isSome(starting) && read) {
      const { at } = starting.value
      const heard = leadRepliesAfter(read.thread, at).at(-1)?.createdAt ?? at
      if (!parked || (latestPark(read.thread)?.message.createdAt ?? "") <= at)
        return TaskStanding.cases.Starting.make({ at, stuck: Date.parse(now) - Date.parse(heard) >= startStuckAfter })
    }
    const phase = phaseOf(message, task)
    if ((phase === "asked" || phase === "review") && ask?.waitingOn === "owner")
      return TaskStanding.cases.Asked.make({
        kind: askKind(ask.body),
        since: ask.since,
        answeredAt: Option.isSome(answer) && answer.value.pending ? answer.value.at : null
      })
    switch (phase) {
      case "paused":
        return TaskStanding.cases.Paused.make({ start: trigger() })
      case "later":
        return task.state === "ready"
          ? TaskStanding.cases.Queued.make({ worker })
          : TaskStanding.cases.Later.make({ start: trigger() })
      case "ongoing":
        return TaskStanding.cases.Ongoing.make({ start: trigger() })
      case "waitingOnPrs":
        return TaskStanding.cases.WaitingOnPrs.make({ worker, prs: afterPrs(message) })
      case "working":
        return TaskStanding.cases.Working.make({ worker, lastReportAt: lastReport?.createdAt ?? null })
      case "review":
        return TaskStanding.cases.InReview.make({ worker, at: heldAt })
      case "asked":
      case "held":
        if (stopped !== null) return TaskStanding.cases.StoppedToAsk.make({ worker: stopped.by, at: stopped.at })
        return TaskStanding.cases.Held.make({ why: heldWhy(message, held?.words || null) })
      case "ready":
        return TaskStanding.cases.Queued.make({ worker })
      case "waiting":
        return TaskStanding.cases.Waiting.make({ needs: task.needs })
      case "completed":
        return TaskStanding.cases.Done.make({ at: lastActivity(summary) })
      case "failed":
        return TaskStanding.cases.Failed.make({ at: lastActivity(summary) })
      case "canceled":
        return TaskStanding.cases.Canceled.make({ at: lastActivity(summary) })
    }
  })()

  // --- What happened, in order ---
  const moments: Array<Moment> = [
    ...replies.map((reply, index) => ({ at: reply.createdAt, order: orderOf(reply.id, index), reply })),
    ...events
      .filter((event) => event.type !== "task.created")
      .map((event, index) => ({ at: event.createdAt, order: orderOf(event.cursor, index), event }))
  ]
  const firstReport = reports[0]
  // A worker's first report marks when it picked up work when no claim of a worker's is in the event window.
  if (!events.some((event) => claimantOf(event) !== undefined) && firstReport)
    moments.push({
      at: firstReport.createdAt,
      order: orderOf(firstReport.id, 0) - 0.5,
      event: {
        cursor: "",
        type: "task.claimed",
        createdAt: firstReport.createdAt,
        payload: { by: { profile: firstReport.by.profile } }
      }
    })
  // A block the events do not hold (the Board lists no event for a worker blocking its own claim).
  if (held !== null && blockEvent === null)
    moments.push({
      at: heldAt,
      order: Number.MAX_SAFE_INTEGER,
      event: {
        cursor: "",
        type: "task.blocked",
        createdAt: heldAt,
        payload: { by: { profile: byWorker ? worker : lead }, ...blockedOf(held) }
      }
    })
  const ended = task?.state === "completed" || task?.state === "failed" || task?.state === "canceled"
  if (task && ended && !events.some((event) => event.type === `task.${task.state}`))
    moments.push({
      at: lastActivity(summary),
      order: Number.MAX_SAFE_INTEGER,
      event: { cursor: "", type: `task.${task.state}`, createdAt: lastActivity(summary) }
    })
  moments.sort((a, b) => a.at.localeCompare(b.at) || a.order - b.order)

  // The thread's rows: each message, and between them a marker for each task event that carries meaning
  // (picked up, stopped, unblocked, ended). Who created it and how many reports came are in the brief and
  // the messages themselves.
  const rows: Array<ThreadRow> = []
  const mark = (at: string, event: ThreadEvent) => rows.push(ThreadRow.cases.Event.make({ at, event }))
  let holding: string | null = null
  const hadIt = new Set<string>()
  for (const moment of read ? moments : []) {
    if ("reply" in moment) {
      const { reply } = moment
      if (reply.by.profile === Pr.profile) {
        const text = Owner.prose(reply.text).replace(/^(?:@\[[^\]\s]*\]\s*)+/, "")
        const comment = Option.flatMap(Owner.prLineOf(reply), (comment) =>
          Option.map(Pr.readRef(comment.pr), (ref) => ThreadEvent.cases.PrCommented.make({ ref, comment, text }))
        )
        mark(
          reply.createdAt,
          Option.getOrElse(comment, () => ThreadEvent.cases.PrNews.make({ text }))
        )
        continue
      }
      const action = ownersAction(reply)
      rows.push(
        ThreadRow.cases.Message.make({
          id: reply.id,
          by: who(reply),
          role: roleOf(reply),
          at: reply.createdAt,
          // The director's own action as its label and their words, without the mention that wakes the lead.
          text: action !== null ? Action.shown(action) : Owner.prose(reply.text),
          data: (reply.blocks ?? []).flatMap(({ schema, version }) =>
            Owner.isDefined(schema, version) ? (dataKinds.get(schema) ?? []) : []
          ),
          files: filesOf(reply)
        })
      )
      continue
    }
    const { event } = moment
    const by = event.payload?.by?.profile ?? null
    switch (event.type) {
      case "task.claimed":
        // A lease taken again by whoever holds it is no news.
        if (event === completionClaim || by === null || by === holding) break
        mark(moment.at, ThreadEvent.cases.PickedUp.make({ by, again: hadIt.has(by) }))
        hadIt.add(by)
        holding = by
        break
      case "task.blocked": {
        const aWorker = isWorker(by) ? by : null
        Hold.match(holdOfEvent(event.payload), {
          Review: () => {
            if (aWorker !== null) mark(moment.at, ThreadEvent.cases.Submitted.make({ by: aWorker }))
          },
          // The lead passing it to the director is told by its verdict or question, a message of its own.
          Decision: () => {},
          Park: () => mark(moment.at, ThreadEvent.cases.Parked.make({})),
          Question: () =>
            mark(
              moment.at,
              aWorker === null ? ThreadEvent.cases.Held.make({}) : ThreadEvent.cases.StoppedToAsk.make({ by: aWorker })
            ),
          Other: () =>
            mark(
              moment.at,
              Labels.isLater(message.labels) ? ThreadEvent.cases.Parked.make({}) : ThreadEvent.cases.Held.make({})
            )
        })
        holding = null
        break
      }
      case "task.unblocked":
        mark(moment.at, ThreadEvent.cases.Unblocked.make({ by }))
        holding = null
        break
      case "task.completed":
        mark(moment.at, ThreadEvent.cases.Completed.make({ by }))
        break
      case "task.failed":
        mark(moment.at, ThreadEvent.cases.Failed.make({}))
        break
      case "task.canceled":
        mark(moment.at, ThreadEvent.cases.Canceled.make({}))
        break
      case "task.reopened":
        mark(moment.at, ThreadEvent.cases.Reopened.make({}))
        break
    }
  }

  // --- The director's note about it ---
  const noteOf = (reply: Message) => {
    const action = ownersAction(reply)
    return Action.Action.guards.NoteFromOwner(action) ? action.text : null
  }
  const note = replies.findLast((reply) => noteOf(reply) !== null)
  const told = note
    ? {
        text: noteOf(note) ?? "",
        at: note.createdAt,
        replied: replies.some((reply) => reply.createdAt > note.createdAt && roleOf(reply) === "lead")
      }
    : null

  const workerState = (): WorkerState => {
    switch (task?.state) {
      case "claimed":
        return "working"
      case "blocked":
        return isApproval(held) ? "awaitingReview" : stopped !== null ? "awaitingAnswer" : "parked"
      case "completed":
        return "done"
      case "failed":
      case "canceled":
        return "stopped"
      default:
        return "idle"
    }
  }

  return {
    generatedAt: now,
    zone: read?.zone ?? defaultTimeZone,
    id: message.id,
    channel: message.channel,
    ...(read ? rootText(message, read.owner) : taskText(message)),
    files: filesOf(message),
    request,
    partOf: read?.partOf ?? Option.none(),
    state: task?.state ?? null,
    hold: held,
    standing,
    stopped,
    told,
    head: replies.at(-1)?.id ?? message.id,
    body: ask === undefined ? null : ask.body,
    responseVersion: ask?.responseVersion ?? Option.none(),
    pictures: ask?.pictures ?? [],
    word: ask?.word ?? Option.none(),
    waitingOn: ask?.waitingOn ?? null,
    since: ask?.since ?? message.createdAt,
    lastActivityAt: replies.at(-1)?.createdAt ?? lastActivity(summary),
    lead,
    answer: Option.getOrNull(answer),
    start,
    steps:
      task && openTaskStates.has(task.state)
        ? Steps.stepsOf(Steps.postsOf(replies, Option.fromNullOr(worker), claim))
        : Option.none(),
    submission: report ? submissionOf(report, name(report.by)) : null,
    result: Option.getOrElse(resultOf(task), () => task?.reason ?? null),
    messages: read ? replies.length : summary.replies,
    fromYou: replies.filter(fromOwner).length,
    thread: rows,
    waitingOnThis: [],
    worker: worker !== null ? { profile: worker, state: workerState(), pane: Labels.paneOf(message.labels) } : null,
    labels,
    ...(Pr.refsOf(message.labels).prs.length === 0 ? {} : { prs: statusesOf(message.labels, read?.statuses) }),
    jira: Option.match(read?.jiraSite ?? Option.none(), {
      onNone: () => [],
      onSome: (site) => Jira.ticketsOf(site, message.labels)
    })
  }
}
