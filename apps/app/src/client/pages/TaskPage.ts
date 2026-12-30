/**
 * A task: where it stands in a sentence, what the director can do about it, and what
 * was said. They can always write to its lead from here. When the task waits
 * on them, the lead's verdict and the options come first and one tap answers;
 * when a worker stopped to ask, its question is shown as a question. Then
 * what was submitted, the thread as short rows that open, with what happened
 * to the task marked between them, and the brief. The rail tells who works
 * on it, and its labels.
 */
import { Action, Runtime, runtimeName } from "@orchestration/core/Action"
import { holdKind } from "@orchestration/core/Domain"
import type * as Jira from "@orchestration/core/Jira"
import {
  type Attachment,
  type DataKind,
  filesWith,
  partCounts,
  type Request,
  Start,
  type TaskPage as TaskPageData,
  TaskStanding,
  ThreadEvent,
  ThreadRow,
  type Tone,
  type WorkerState
} from "@orchestration/core/Pages"
import { Pane } from "@orchestration/core/Pane"
import { short } from "@orchestration/core/Pr"
import { age, dayOf, timeOf } from "@orchestration/core/Time"
import { AskBody, asksReview, plain, questionsIn, taskRefs, waitsOn } from "@orchestration/core/Today"
import { Array, Effect, Option, Queue, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Head, Mount, Subscription, UiSchema, type View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { VirtualKeyboard } from "effect/ui/kit"
import {
  ActState,
  Answer,
  AnswerBox,
  type AnswerSend,
  changed,
  closed,
  ComposeBox,
  ComposeField,
  ComposeMessages,
  type ComposeSend,
  cursorFor,
  decisionKey,
  heldNotes,
  heldTasks,
  initial,
  keptJson,
  leadOf,
  LostWords,
  nextKey,
  opened,
  optionTapped,
  quoted,
  quoteOf,
  readKept,
  requestTo,
  ReviewButtons,
  SendBack,
  sentAt,
  settle,
  store,
  submitted,
  Target
} from "../actions.ts"
import { Facts, withoutTables } from "../facts.ts"
import { Doc, hasMore } from "../markdown.ts"
import { Outbox, OutboxBar, OutboxMessage, type OutboxRead, Said, starting } from "../outbox.ts"
import { GetRexLink, GetTask, isMissing, lastRead, TodayLive } from "../queries.ts"
import { AppRoute } from "../routes.ts"
import { Detail, Progress, Recommends, severalOf } from "../several.ts"
import {
  AcceptParts,
  ago,
  Bullets,
  describe,
  Details,
  fileNote,
  heldWhyLine,
  OptionCard,
  prRefs,
  PrStrip,
  requestWords,
  ResultParts,
  Section,
  taskLabel,
  threadLabel
} from "../ui.ts"
import { FilePage, QuoteButton } from "./FilePage.ts"
import { AskLink, Asks, WorkRow } from "./ProjectPage.ts"

export const TaskPageMessage = UiSchema.TaggedEnum({
  Answered: { answer: Answer },
  ...ComposeMessages,
  OpenedCompose: Target.fields,
  ClosedCompose: {},
  ClickedChoose: {},
  ConfirmedStart: { target: Target, action: Action.cases.Start },
  ToggledBrief: {},
  ToggledReport: {},
  // "Show N earlier messages" under the thread.
  ToggledEarlier: {},
  ShowedLinked: {},
  // A long message, opened or closed.
  ToggledMessage: { id: Schema.String },
  // The Start section of a task the director can start: one button that opens the form, what the director chooses in it, and Cancel.
  OpenedStart: {},
  ClosedStart: {},
  PickedRuntime: { runtime: Schema.NullOr(Runtime) },
  ChangedStartNote: { text: Schema.String },
  ReadKept: { kept: ActState },
  ChangedOutbox: {},
  QuotedFile: { target: Target, file: Schema.String, text: Schema.String }
})
type Msg = typeof TaskPageMessage.Type
type H = Html.H<Msg>

const act: AnswerSend<Msg> = (answer) => TaskPageMessage.Answered({ answer })
const tell: ComposeSend<Msg> = TaskPageMessage

const Model = Schema.Struct({
  brief: Schema.Boolean,
  report: Schema.Boolean,
  earlier: Schema.Boolean,
  // Whether the message a link opened was brought into sight: once, so Back returns to where they had scrolled to.
  shown: Schema.Boolean,
  // The long messages the director opened.
  open: Schema.Array(Schema.String),
  // The Start form, null while closed: a runtime (null leaves it to the lead) and their note.
  startForm: Schema.NullOr(
    Schema.Struct({
      runtime: Schema.NullOr(Runtime),
      note: Schema.String
    })
  ),
  // Whether what the tab keeps for the task is read: only then may it be written over.
  read: Schema.Boolean,
  ...ActState.fields
})
type Model = typeof Model.Type

// What the page knows of the Outbox: whether this task's answer, or a note about it, is held in the
// undo window, and when the Board stored the last answer sent from this tab.
interface Out {
  readonly offline: boolean
  readonly starting: boolean
  readonly read: OutboxRead
  readonly held: boolean
  readonly note: boolean
  readonly sentAt: string | null
}

/**
 * The director answers here only while the task waits on them and no answer of theirs is
 * held or waiting on the lead. An answer this tab sent keeps the controls off
 * only until the page has read the thread past it: from then on the Board
 * decides. Writing to the lead is not an answer: that they can
 * always do.
 */
export const canAct = (task: TaskPageData, out: Pick<Out, "held" | "sentAt">) =>
  task.waitingOn === "owner" && task.answer?.pending !== true && !inFlight(task, out)

// An action of this tab's held in the undo window, or sent and not yet read back.
const inFlight = (task: Pick<TaskPageData, "lastActivityAt">, out: Pick<Out, "held" | "sentAt">) =>
  out.held || (out.sentAt !== null && task.lastActivityAt < out.sentAt)

/**
 * The director can start the task here while the page offers a start (an open task no worker holds), with no start of
 * theirs held, waiting for the lead, or sent from this tab and not yet read back.
 */
export const canStart = (task: TaskPageData, out: Pick<Out, "held" | "sentAt">) =>
  task.start?.blockedBy.length === 0 && !inFlight(task, out)

const runtimes: ReadonlyArray<readonly [Runtime | null, string]> = [
  [null, "Lead picks"],
  ...Runtime.literals.map((runtime) => [runtime, runtimeName[runtime]] as const)
]

// Each takes the other's place, and the focus with it.
const startButton = Html.ref("TaskPage.start", "button")
const startForm = Html.ref("TaskPage.startForm", "section")

const startDefaults = { runtime: null, note: "" }

/** How many of the thread's newest messages show before "Show N earlier messages". */
export const threadShown = 4

/**
 * The thread as the page lists it, newest first: every row once the director asked for
 * the earlier ones; until then the newest few messages, without a watcher's
 * alerts (they are for the lead), and the markers of what happened to the
 * task around them, down to the next message that is not shown.
 */
export const threadRows = (
  thread: ReadonlyArray<ThreadRow>,
  earlier: boolean
): { readonly rows: ReadonlyArray<ThreadRow>; readonly hidden: number } => {
  const newestFirst = [...thread].reverse()
  if (earlier) return { rows: newestFirst, hidden: 0 }
  const rows: Array<ThreadRow> = []
  let shown = 0
  for (const row of newestFirst) {
    if (ThreadRow.guards.Message(row)) {
      if (row.role === "watcher") continue
      if (shown === threadShown) break
      shown += 1
    }
    rows.push(row)
  }
  return { rows, hidden: thread.filter(ThreadRow.guards.Message).length - shown }
}

// --- Where it stands, in words ---------------------------------------------------

/** Words as a sentence: a full stop at their end unless they end in one already. */
const sentence = (words: string) => ([".", "!", "?"].some((end) => words.endsWith(end)) ? words : `${words}.`)

/** What a later task waits for: "oven check, until Fri 4 Dec 20:45", "after #12, #13", the lead's words. */
export const startWords = (start: Start, zone: string): string =>
  Start.match(start, {
    Dated: ({ until, words }) => [words, `until ${dayOf(until, zone)} ${timeOf(until, zone)}`],
    After: ({ needs, words }) => [words, `after ${taskRefs(needs)}`],
    Words: ({ words }) => [words ?? "its trigger"]
  })
    .filter((part) => part !== null && part.length > 0)
    .join(", ")

/** Where the task stands, as its page says it: a word for its badge, marked by `tone`, and a sentence. */
export interface StatusWords {
  readonly word: string
  readonly tone: Tone
  readonly line: string
}

/** The Task page's status from where the task stands, as of `now`. */
export const statusWords = (standing: TaskStanding, by: string, now: string, zone: string): StatusWords => {
  const doer = (worker: string | null) => worker ?? "A worker"
  const status = (word: string, line: string, tone: Tone = "plain"): StatusWords => ({ word, tone, line })
  return TaskStanding.match(standing, {
    NotATask: () => status("Note", "This thread is not a task."),
    Starting: ({ at, stuck }) =>
      stuck
        ? status(
            "Starting",
            `${by} has not taken it in ${age(at, now)}. Its lead may not be running: start it at your terminal.`,
            "stuck"
          )
        : status("Starting", `You started it ${ago(at, now)}. It waits for ${by}.`),
    Asked: ({ kind, since, answeredAt }) => {
      const word = kind === "review" ? "Review" : "Decision"
      if (answeredAt !== null) return status(word, `You answered ${ago(answeredAt, now)}. It waits for ${by}.`)
      const span = age(since, now)
      return status(
        word,
        span === "just now" ? "It began waiting on you just now." : `It has waited on you for ${span}.`,
        "accent"
      )
    },
    Working: ({ worker, lastReportAt }) =>
      status(
        "Working",
        `${doer(worker)} is working on it${lastReportAt === null ? "" : `, and last reported ${ago(lastReportAt, now)}`}.`
      ),
    WaitingOnPrs: ({ worker, prs }) => status("Held", `${doer(worker)} is waiting on ${prRefs(prs)}.`),
    InReview: ({ worker, at }) =>
      status("In review", `${doer(worker)} submitted it ${ago(at, now)}. ${by} reviews it.`),
    Paused: ({ start }) => status("Held", sentence(startWords(start, zone))),
    Later: ({ start }) => status("Later", sentence(`Parked: ${startWords(start, zone)}`)),
    Ongoing: ({ start }) =>
      status("Ongoing", start.words === null ? "Its lead runs it next." : sentence(startWords(start, zone))),
    StoppedToAsk: ({ worker, at }) =>
      status("Held", `${worker} stopped ${ago(at, now)} with a question for ${by}, and waits.`, "stuck"),
    Held: ({ why }) => status("Held", sentence(why === null ? "It is held" : heldWhyLine(why))),
    Queued: ({ worker }) =>
      status(
        "Not started",
        worker === null ? "Nobody has picked it up yet." : `It is back in the queue: ${worker} is not holding it now.`
      ),
    Waiting: ({ needs }) => status("Waiting", needs.length > 0 ? `${waitsOn(needs)}.` : "It waits its turn."),
    Done: ({ at }) => status("Done", `Done ${ago(at, now)}.`),
    Failed: ({ at }) => status("Failed", `It failed ${ago(at, now)}.`, "stuck"),
    Canceled: ({ at }) => status("Canceled", `Canceled ${ago(at, now)}.`)
  })
}

/** A task event, as the one thin line the thread marks it with. */
export const eventWords = (event: ThreadEvent): string =>
  ThreadEvent.match(event, {
    PickedUp: ({ by, again }) => (again ? `${by} picked it up again` : `${by} picked it up`),
    Submitted: ({ by }) => `${by} submitted it for review`,
    StoppedToAsk: ({ by }) => `${by} stopped to ask`,
    Parked: () => "parked until its trigger",
    Held: () => "held",
    Unblocked: ({ by }) => (by === null ? "unblocked" : `${by} unblocked it`),
    Completed: ({ by }) => (by === null ? "completed" : `${by} completed it`),
    Failed: () => "failed",
    Canceled: () => "canceled",
    Reopened: () => "reopened",
    PrNews: ({ text }) => text,
    PrCommented: ({ ref, comment, text }) => text || `${short(ref)}: ${comment.by} commented (${comment.count})`
  })

const workerWords: Record<WorkerState, string> = {
  working: "working",
  awaitingReview: "waiting for the review",
  awaitingAnswer: "waiting for an answer",
  parked: "parked",
  done: "done",
  stopped: "stopped",
  idle: "not holding it now"
}

/** The rail's lines for the Board: its state (with what it is held for), then each label as `key=value`. */
export const boardLines = (task: Pick<TaskPageData, "state" | "hold" | "labels">): Array<string> => [
  task.state === null
    ? "not a task"
    : task.hold === null
      ? task.state
      : `${task.state} · ${holdKind(task.hold) ?? "held"}`,
  ...task.labels.map(({ key, value }) => `${key}=${value}`)
]

const Tickets = (h: H, tickets: ReadonlyArray<Jira.Ticket>) =>
  h.div
    .class("prs-strip")
    .children(
      tickets.map(({ key, url }) =>
        h.div
          .key(key)
          .class("pr-row")
          .children(
            h.a.class("pr-row-name").attr("href", url).attr("target", "_blank").attr("rel", "noreferrer").children(key)
          )
      )
    )

const badgeClass = { accent: "badge", stuck: "badge also-stuck", plain: "badge plain" } as const

// How much of a document shows before its fold, in words.
const briefOpening = 70

const dataWord: Record<DataKind, string> = {
  question: "a question for you",
  review: "the lead's verdict",
  note: "a state note"
}

const dataWords = (data: ReadonlyArray<DataKind>) => data.map((kind) => dataWord[kind]).join(" and ")

const Files = (h: H, task: string, files: ReadonlyArray<Attachment>) =>
  files.length > 0 &&
  h.div.class("files").children(
    files.map((file) =>
      h.a
        .key(file.id)
        .class("file")
        .attr("href", AppRoute.File.href({ params: { id: task, file: file.id } }))
        .children(h.span.class("name").children(file.name), h.span.class("file-note").children(fileNote(file)))
    )
  )

// --- A request: what the tasks that serve it come to ----------------------------

// The request's asks but those answered from this tab: until Undo, a failed write, or a read past the answer.
const openAsks = ({ asks }: Request, { read }: Out) => {
  const held = heldTasks(read)
  return asks.filter((ask) => !inFlight(ask, { held: held.has(ask.id), sentAt: sentAt(read, ask.id) }))
}

const Decisions = (h: H, decided: Request["decided"], now: string) =>
  decided.length > 0 &&
  Section(
    h,
    "Your decisions",
    null,
    decided.map(({ task, asked, questions, action, at }) =>
      h.a
        .key(`${task}-${at}`)
        .class("row small")
        .attr("href", AppRoute.Task.href({ params: { id: task } }))
        .children(
          h.span.class("name").children(asked),
          ...(Action.guards.Decisions(action)
            ? [
                ...action.options.flatMap((option, i) => [
                  h.div.class("meta").children(...Option.toArray(Array.get(questions, i))),
                  h.div.class("text").children(option)
                ]),
                action.note !== null && h.div.class("text").children(`You added: ${action.note}`)
              ]
            : [h.div.class("text").children(describe(action))]),
          h.div.class("meta").children(ago(at, now))
        )
    )
  )

// How much of a long thread message, and of a long report, shows before its fold, in words.
const messageOpening = 30
const reportOpening = 45

const noteTarget = (task: TaskPageData): Target => ({
  task: task.id,
  channel: task.channel,
  seen: task.lastActivityAt,
  lead: task.lead
})

// Under an open Markdown file: the task's note box, or the button that quotes the selection into it.
const FileNote = (h: H, task: TaskPageData, id: string, model: Model, held: boolean) =>
  Option.match(
    Array.findFirst(filesWith(task, id), (file) => file.id === id && file.kind === "document"),
    {
      onNone: () => null,
      onSome: (file) =>
        h.div.attr("hidden", held ? "" : undefined).children(
          QuoteButton(h, {
            key: "quote",
            props: { target: noteTarget(task) },
            onEmit: { Quoted: ({ target, text }) => TaskPageMessage.QuotedFile({ target, file: file.name, text }) }
          }),
          ComposeBox(h, tell, model.compose, { cancel: TaskPageMessage.ClosedCompose() })
        )
    }
  )

const optionsRef = Html.ref("TaskPage.options", "div")

// The page's ask, as the pieces that answer it read it.
const askOf = (task: TaskPageData, body: AskBody) => ({ ...task, body })

/**
 * On a phone, the answer at the foot of the screen while the task waits on the director: Choose, which goes to the
 * options, or Send back and Accept. A decision whose questions the app could not read has neither.
 */
const AnswerBar = (h: H, task: TaskPageData, out: Out) => {
  if (task.body === null || !canAct(task, out)) return null
  const choose = questionsIn(task.body).length > 0
  if (!choose && !asksReview(task.body)) return null
  return h.fieldset
    .key(decisionKey(askOf(task, task.body)))
    .attr("data-decision", task.id)
    .class("answer-bar phone-only")
    .disabled(out.offline)
    .children(
      choose
        ? h.button
            .attr("type", "button")
            .class("button primary")
            .on("click", TaskPageMessage.ClickedChoose())
            .children("Choose")
        : ReviewButtons(h, act, askOf(task, task.body))
    )
}

// `opened` is the ID in the page's address, the task's or a message's: its files, and a note with them, go under it.
const Main = (h: H, task: TaskPageData, model: Model, out: Out, opened: string) => {
  const now = task.generatedAt
  const prs = task.prs ?? []
  const { jira } = task
  const lead = task.lead
  const acting = canAct(task, out)
  const stopped = task.stopped ?? null
  const told = task.told ?? null
  // The worker's question waits on the lead, not on the director, unless the lead put the director something to answer here.
  const viaLead = stopped !== null && task.body === null
  const maxTask = task.head === undefined ? null : Number(task.head)
  const doc = (text: string, opening?: number) =>
    Doc(h, text, opening === undefined ? { maxTask } : { opening, maxTask })
  // What the worker handed over, once the task is in review or done. Until then its reports are the thread.
  const submitted =
    task.submission !== null && ((task.body !== null && asksReview(task.body)) || task.state === "completed")
  const target = noteTarget(task)
  // What the director answers the task by.
  const Controls = (body: AskBody) => {
    const ask = askOf(task, body)
    const review = asksReview(body)
    const box = acting && AnswerBox(h, act, out.read.answers, ask)
    const several = severalOf(ask, out.read)
    const [question] = questionsIn(body)
    // One pick each, sent together once the last is picked.
    if (several !== null)
      return Section(h, `${several.questions.length} questions, one pick each`, "accent", [
        acting && Progress(h, several),
        box,
        h.div.ref(optionsRef).children(Detail(h, acting ? act : null, several)),
        Details(h, withoutTables(question?.details ?? null))
      ])
    if (question === undefined)
      return review
        ? acting &&
            // On a phone the buttons are in the bar.
            h.section
              .class("section")
              .children(box, h.div.class("buttons wide-only").children(ReviewButtons(h, act, ask)))
        : acting && Section(h, "Your answer", "accent", [box])
    // The page's title already says it when the task is the question.
    const asked = plain(question.question) === plain(task.title) ? "Your decision" : question.question
    const details = AskBody.guards.Review(body) ? body.review.detail : question.details
    const label = (name: string) => (review ? `Accept: ${name}` : name)
    const click = acting ? (picked: (typeof question.options)[number]) => act(optionTapped(ask, picked)) : null
    return Section(h, review ? `Your choice: ${question.question}` : asked, "accent", [
      question.why !== null && h.p.class("prose").children(question.why),
      ...Facts(h, details, { question, click, picked: null, label }),
      box,
      h.div
        .ref(optionsRef)
        .class("options review")
        .children(question.options.map((option) => OptionCard(h, question, option, label, click))),
      Recommends(h, lead, question),
      (question.know.length > 0 || question.dontKnow.length > 0) &&
        h.div
          .class("pair")
          .children(
            Bullets(h, "What the lead knows", question.know),
            Bullets(h, "What the lead does not know", question.dontKnow)
          ),
      Details(h, withoutTables(details)),
      acting &&
        review &&
        h.div
          .class("row-note")
          .children(
            SendBack(h, act, ask),
            h.span.class("note-small").children("Sending back returns it to the worker with your words.")
          )
    ])
  }

  // What the director judges by, above how they answer: the lead's verdict, and the submission's pictures and PRs.
  const Result = (body: AskBody) => {
    const verdict = AskBody.guards.Review(body) ? body : null
    return (
      asksReview(body) &&
      (verdict !== null || task.pictures.length > 0 || prs.length > 0) &&
      Section(h, verdict === null ? "The result" : "The lead's verdict", "accent", [
        verdict !== null &&
          h.p
            .class("prose")
            .children(
              verdict.review.verdict,
              " ",
              h.span.class("by quiet").children(`${lead} · ${ago(verdict.at, now)}`)
            ),
        ...ResultParts(h, opened, task.pictures, prs),
        ...Facts(h, verdict?.review.choice === null ? verdict.review.detail : null, null),
        verdict !== null && verdict.review.accept !== null && AcceptParts(h, verdict.review.accept)
      ])
    )
  }

  // The director's word to the lead about this task: a field to tap that opens the box, then what they last wrote.
  const Tell = (prompt: string, placeholder?: string) => [
    out.note
      ? h.p.class("note-small pending").children(`It goes to ${lead} in a few seconds. Undo it below.`)
      : (ComposeBox(h, tell, model.compose, {
          cancel: TaskPageMessage.ClosedCompose(),
          ...(placeholder !== undefined && { placeholder })
        }) ??
        h.button
          .attr("type", "button")
          .class("opener")
          .on("click", TaskPageMessage.OpenedCompose(target))
          .children(prompt)),
    told !== null &&
      !told.replied &&
      !out.note &&
      h.p
        .class("note-small told")
        .children(
          h.span.class("by quiet").children(`You wrote ${ago(told.at, now)} · no reply from ${lead} yet`),
          h.span.class("clamp").children(told.text)
        )
  ]

  const ReadAll = (id: string, folded: boolean) =>
    h.button
      .attr("type", "button")
      .class("link plain small")
      .attr("aria-expanded", `${!folded}`)
      .on("click", TaskPageMessage.ToggledMessage({ id }))
      .children(folded ? "Read it all" : "Show less")

  const { rows, hidden } = threadRows(task.thread, model.earlier || opened !== task.id)

  // A task the director can start: one Start button beside the trigger it overrides. A press opens the director's choices in place,
  // then Start it, which goes to the lead, or Cancel. The defaults make press then Start it the quick path.
  const start = task.start ?? null
  const trigger =
    start?.trigger != null &&
    h.p
      .class("start-trigger")
      .children(
        h.b.children("Its trigger: "),
        `${sentence(startWords(start.trigger, task.zone))} Starting it now is your go.`
      )
  const paused = TaskStanding.guards.Paused(task.standing)
  const form = model.startForm
  const Start =
    start !== null &&
    !out.starting &&
    canStart(task, out) &&
    (form === null
      ? h.section
          .key("start-closed")
          .class("section start-closed")
          .children(
            h.div
              .class("start-row")
              .children(
                h.button
                  .ref(startButton)
                  .attr("type", "button")
                  .class("button primary")
                  .attr("aria-expanded", "false")
                  .on("click", TaskPageMessage.OpenedStart())
                  .children("Start this task"),
                trigger ||
                  h.p
                    .class("start-trigger")
                    .children("Choose options, then confirm. " + start.lead + " will launch a worker.")
              )
          )
      : Section(h, "Start this task", "accent", [
          trigger,
          h.span.class("start-label").attr("id", "start-runtime").children("Runtime"),
          h.div
            .class("chips")
            .attr("role", "group")
            .attr("aria-labelledby", "start-runtime")
            .children(
              runtimes.map(([runtime, label]) =>
                h.button
                  .key(label)
                  .attr("type", "button")
                  .class("chip")
                  .attr("aria-pressed", `${form.runtime === runtime}`)
                  .on("click", TaskPageMessage.PickedRuntime({ runtime }))
                  .children(label)
              )
            ),
          h.label.class("start-label").attr("for", `start-note-${task.id}`).children("Anything to add to the brief"),
          h.textarea
            .class("field")
            .attr("id", `start-note-${task.id}`)
            .attr("rows", "2")
            .attr("placeholder", `Optional. ${start.lead} adds it to the worker's brief.`)
            .value(form.note)
            .on("input", ({ value }) => TaskPageMessage.ChangedStartNote({ text: value })),
          h.div.class("buttons").children(
            h.button
              .attr("type", "button")
              .class("button primary")
              .disabled(start.blockedBy.length > 0)
              .on(
                "click",
                TaskPageMessage.ConfirmedStart({
                  target: { ...target, lead: start.lead },
                  action: Action.cases.Start.make({
                    runtime: form.runtime,
                    note: form.note.trim() === "" ? null : form.note.trim()
                  })
                })
              )
              .children("Start it"),
            h.button
              .attr("type", "button")
              .class("button")
              .on("click", TaskPageMessage.ClosedStart())
              .children("Cancel"),
            h.span.class("note-small").children(`Goes to ${start.lead}, who launches the worker.`)
          )
        ])
          .key("start-open")
          .ref(startForm)
          .attr("tabindex", "-1"))

  const { request } = task
  const FoldSection = <C extends View.Children<Msg>>(title: string, children: C) =>
    h.section
      .class("section")
      .children(h.details.class("fold").children(h.summary.children(title), h.div.children(children)))
  const threadTitle = task.messages === 1 ? "Thread · 1 message" : `Thread · ${task.messages} messages, newest first`
  // On a request's page the work says more than its thread, which folds away.
  const ThreadSection = <C extends View.Children<Msg>>(children: C) =>
    Option.isNone(request) || opened !== task.id
      ? Section(h, threadTitle, null, children)
      : FoldSection(threadTitle, children)
  const Thread =
    task.messages > 0 &&
    ThreadSection([
      task.thread.length === 0
        ? h.p.class("note-small").children(`The app can't read this thread yet: board read ${task.id}`)
        : h.ol.class("thread").children(
            rows.map((row) => {
              // What happened to the task, between the messages: one thin line.
              if (ThreadRow.guards.Event(row)) {
                const words = eventWords(row.event)
                return h.li
                  .key(`event-${row.at}-${words}`)
                  .class("marker")
                  .children(`· ${words} · ${ago(row.at, now)}`)
              }
              const { id, text } = row
              const long = hasMore(text, messageOpening)
              const folded = long && !model.open.includes(id)
              // The worker's submission is drawn once, in its own section.
              const above = submitted && task.submission !== null && id === task.submission.id
              return h.li
                .key(id)
                .attr("id", above ? undefined : messageAnchor(id))
                .class(row.role === "watcher" ? "watcher" : "")
                .children(
                  h.span.class(row.role === "you" ? "by you" : "by").children(`${row.by} · ${ago(row.at, now)}`),
                  above
                    ? h.span.class("note-small").children("Shown above, as what was submitted.")
                    : text.length > 0 && doc(text, folded ? messageOpening : undefined),
                  !above && long && ReadAll(id, folded),
                  row.data.length > 0 &&
                    h.span.class("note-small").children(`Carries ${dataWords(row.data)}, shown above.`),
                  !folded && !above && Files(h, opened, row.files)
                )
            })
          ),
      (hidden > 0 || model.earlier) &&
        task.thread.length > 0 &&
        h.div.children(
          h.button
            .attr("type", "button")
            .class("button")
            .attr("aria-expanded", `${model.earlier}`)
            .on("click", TaskPageMessage.ToggledEarlier())
            .children(model.earlier ? "Show only the newest" : `Show ${threadLabel(hidden).replace(" ", " earlier ")}`)
        )
    ])

  const titled = task.brief.length === 0 || task.brief.trim() === task.title.trim()
  const Brief =
    (!titled || task.files.length > 0) &&
    Section(h, task.state === null ? "In your words" : "The brief", null, [
      !titled && doc(task.brief, model.brief ? undefined : briefOpening),
      !titled &&
        hasMore(task.brief, briefOpening) &&
        h.div.children(
          h.button
            .attr("type", "button")
            .class("link plain")
            .attr("aria-expanded", `${model.brief}`)
            .on("click", TaskPageMessage.ToggledBrief())
            .children(model.brief ? "Show less of the brief" : "Show the full brief")
        ),
      Files(h, opened, task.files)
    ])

  const Submission =
    submitted &&
    task.submission !== null &&
    (() => {
      // A long report opens with its first blocks.
      const { text } = task.submission
      const long = hasMore(text, reportOpening)
      return Section(h, "What was submitted", null, [
        doc(text, long && !model.report ? reportOpening : undefined),
        long &&
          h.div.children(
            h.button
              .attr("type", "button")
              .class("link plain")
              .attr("aria-expanded", `${model.report}`)
              .on("click", TaskPageMessage.ToggledReport())
              .children(model.report ? "Show less" : "Show the whole report")
          ),
        Files(h, opened, task.submission.files),
        task.submission.by !== undefined &&
          h.p
            .class("note-small")
            .children(
              `${task.submission.by}${task.submission.at === undefined ? "" : ` · ${ago(task.submission.at, now)}`}`
            )
      ]).attr("id", messageAnchor(task.submission.id))
    })()

  // Its own ask has the page's one box, when it has one.
  const asks = Option.toArray(request)
    .flatMap((request) => openAsks(request, out))
    .filter(({ id }) => id !== task.id)
  const RequestAsks =
    asks.length > 0 &&
    Section(h, "Needs you", "accent", [
      h.fieldset
        .class("ask-controls")
        .disabled(out.offline)
        .children(acting ? asks.map((ask) => AskLink(h, ask)) : Asks(h, act, asks, now, out.read))
    ])
  // The lead's newest words here, but no block's.
  const latest = Array.findLast(
    task.thread.filter(ThreadRow.guards.Message),
    ({ data, role, text }) => role === "lead" && data.length === 0 && text !== ""
  )
  const RequestWork = Option.toArray(request).flatMap((request) => [
    Option.match(latest, {
      onNone: () => null,
      onSome: ({ id, by, at, text }) => {
        const folded = hasMore(text, reportOpening) && !model.open.includes(id)
        return Section(h, "Where it stands", null, [
          doc(text, folded ? reportOpening : undefined),
          hasMore(text, reportOpening) && ReadAll(id, folded),
          h.p.class("note-small").children(`${by} · ${ago(at, now)}`)
        ])
      }
    }),
    Decisions(h, request.decided, now),
    request.work.length > 0 &&
      Section(
        h,
        "The work",
        null,
        request.work.flatMap(({ items }) => items.map((item) => WorkRow(h, item, now, task.zone)))
      ),
    request.files.length > 0 &&
      FoldSection(
        `Files · ${request.files.length}`,
        request.files.map((of) => Files(h, of.task === task.id ? opened : of.task, [of.file]))
      )
  ])

  // A start held in the window is this task's: the page offered Start it, and nothing else waits on the director here.
  const answerTitle =
    Action.guards.Start(task.answer?.action) || (out.held && task.start != null) ? "Your start" : "Your answer"
  return [
    Option.isSome(request) && Brief,
    RequestAsks,
    LostWords(
      h,
      act,
      out.read.answers,
      (lost) => lost.task === task.id && (task.waitingOn !== "owner" || task.answer?.pending === true)
    ),
    out.held &&
      Section(h, answerTitle, null, [
        h.p
          .class("prose")
          .children(
            out.read.held.some(({ request }) => request.task === task.id)
              ? `It goes to ${lead} in a few seconds. Undo it below.`
              : `It is on its way to ${lead}.`
          )
      ]),
    task.answer !== null &&
      !out.held &&
      Section(h, answerTitle, null, [
        // `free`: their words keep their paragraphs.
        h.p
          .class("prose free")
          .children(
            describe(task.answer.action),
            " ",
            h.span
              .class(task.answer.pending ? "by pending" : "by quiet")
              .children(`${ago(task.answer.at, now)}${task.answer.pending ? ` · waiting for ${lead}` : ""}`)
          )
      ]),
    task.body !== null &&
      h.fieldset
        .key(decisionKey(askOf(task, task.body)))
        .attr("data-decision", task.id)
        .class("ask-controls")
        .disabled(out.offline)
        .children(Said(h, task, out.read, now), Result(task.body), Controls(task.body)),
    ...RequestWork,
    task.result != null &&
      Section(h, task.state === "completed" ? "How it ended" : "Why it stopped", null, [doc(task.result)]),
    ...Option.toArray(Option.all([task.steps, Option.fromNullOr(task.worker)])).map(([{ at, steps }, by]) => {
      const step = steps.findIndex(({ done }) => !done)
      return Section(h, `Its steps · ${step < 0 ? steps.length : step + 1} of ${steps.length}`, null, [
        h.ol
          .class("steps")
          .children(
            steps.map(({ done, text }, i) => h.li.class(done ? "done" : i === step ? "now" : "").children(text))
          ),
        h.p.class("note-small").children(`${by.profile} · ${ago(at, now)}`)
      ])
    }),
    // A worker stopped to ask: its question, short, the whole of it one tap away, and the director's answer through the lead.
    // Once the lead has put the question to the director with options, those answer it: the worker's own stays as context.
    stopped !== null &&
      Section(h, viaLead ? `${stopped.by} asks` : `${stopped.by} asked`, viaLead ? "stuck" : null, [
        h.p.class("prose question").children(stopped.reason),
        stopped.text !== null &&
          h.details
            .class("fold")
            .children(
              h.summary.children("The whole question"),
              h.div.class("folded").children(doc(stopped.text), Files(h, opened, stopped.files))
            ),
        ...(viaLead
          ? [
              ...Tell(`Answer through ${lead}…`, `Your answer. It goes to ${lead}, who passes it to ${stopped.by}.`),
              h.p.class("note-small").children(`It asked ${lead}. Your words go to ${lead}, who acts on them.`)
            ]
          : [])
      ]),
    ...(Option.isNone(request) && (start !== null || paused) ? [Start, Brief] : []),
    // Its PRs as the follower last read them: GitHub's side of the task.
    prs.length > 0 && Section(h, prs.length === 1 ? "Its PR" : `Its PRs · ${prs.length}`, null, [PrStrip(h, prs, now)]),
    jira.length > 0 &&
      Section(h, jira.length === 1 ? "Its ticket" : `Its tickets · ${jira.length}`, null, [Tickets(h, jira)]),

    Submission,
    ...(start !== null || paused || Option.isSome(request) ? [Thread] : submitted ? [Brief, Thread] : [Thread, Brief]),
    !viaLead && Section(h, `Tell ${lead}`, null, Tell(`Write to ${lead} about this task…`))
  ]
}

export const OpenInRex = Html.component({
  name: "OpenInRex",
  props: Schema.Struct({ pane: Pane }),
  model: Schema.Null,
  message: UiSchema.TaggedEnum({}),
  queries: { link: { query: GetRexLink, args: ({ props }) => props } }
}).make({
  init: () => null,
  update: {},
  view: (h) =>
    h.span.children(
      Option.match(Option.flatten(AsyncResult.value(h.queries.link)), {
        onNone: () => null,
        onSome: (link) =>
          h.a.class("ready-link").attr("style", "white-space: nowrap").attr("href", link).children("Open in Rex")
      })
    )
})

const Rail = (h: H, task: TaskPageData) =>
  h.aside.class("rail").children(
    h.details.class("technical").children(
      h.summary.children("Task details"),
      task.waitingOnThis.length > 0 &&
        h.div.class("around").children(
          h.span.class("label-small").children("Waiting on this"),
          task.waitingOnThis.map((other) =>
            h.a
              .key(other.id)
              .class("what")
              .attr("href", AppRoute.Task.href({ params: { id: other.id } }))
              .children(taskLabel(other.id, other.title))
          )
        ),
      task.worker !== null &&
        h.div
          .class("around")
          .children(
            h.span.class("label-small").children("Worker"),
            h.span.class("what").children(`${task.worker.profile}, ${workerWords[task.worker.state]}`)
          ),
      h.div
        .class("around")
        .children(h.span.class("label-small").children("Lead"), h.span.class("what").children(task.lead)),
      h.div
        .class("around")
        .attr("style", "gap: 6px")
        .children(
          h.span.class("label-small").children("On the Board"),
          h.span.class("labels").children(boardLines(task).join("\n"))
        )
    )
  )

const Page = (h: H, task: TaskPageData, model: Model, out: Out, opened: string) => {
  const queued = TaskStanding.guards.Queued(task.standing)
  const status = statusWords(task.standing, task.lead, task.generatedAt, task.zone)
  const badge = (): { word: string; tone: Tone; line: Option.Option<string> } => {
    if (Option.isSome(task.request)) {
      const request = task.request.value
      const asks = openAsks(request, out).length
      // An answer still in this tab goes to the lead.
      const answered = request.asks.slice(asks).map(() => "review" as const)
      const states = [...answered, ...partCounts(request).states]
      // With no part open, a repeating task says when it runs next.
      const itself = TaskStanding.guards.Ongoing(task.standing) && asks === 0 && states.every((s) => s === "done")
      if (!itself) return requestWords({ asks, states })
    }
    if (out.starting && task.start) return { word: "Starting", tone: "plain", line: Option.none() }
    if (queued && canStart(task, out)) return { word: "Ready to start", tone: "accent", line: Option.none() }
    if (TaskStanding.guards.Queued(task.standing) && !task.start) {
      const worker = task.standing.worker
      return {
        word: "Held",
        tone: "plain",
        line: Option.some(
          "Previously claimed" + (worker ? " by " + worker : "") + ". Check with the lead before restarting."
        )
      }
    }
    return { ...status, line: Option.some(status.line) }
  }
  const heading = badge()
  const rexLink =
    task.worker !== null &&
    !TaskStanding.guards.Paused(task.standing) &&
    Option.match(task.worker.pane, {
      onNone: () => null,
      onSome: (pane) => OpenInRex(h, { key: pane, props: { pane } })
    })
  const back = Option.match(task.partOf, {
    onNone: () => ({ href: AppRoute.Project.href({ params: { channel: task.channel } }), name: task.channel }),
    onSome: ({ id, title }) => ({ href: AppRoute.Task.href({ params: { id } }), name: title })
  })
  const page = h.div.children(
    h.div.class("masthead page task").children(
      h.a.class("back").attr("href", back.href).children(`‹ ${back.name}`),
      h.div
        .class("kicker")
        .children(h.span.class(badgeClass[heading.tone]).children(heading.word), `  ${task.channel} · #${task.id}`),
      h.h1.class("headline page").children(task.title),
      task.start?.blockedBy.length
        ? h.div.class("prerequisite").children(
            "Waiting for ",
            task.start.blockedBy.map((id) =>
              h.a
                .key(id)
                .class("ready-link")
                .attr("href", AppRoute.Task.href({ params: { id } }))
                .children("#" + id + " ›")
            ),
            rexLink
          )
        : Option.match(heading.line, {
            onNone: () => rexLink,
            onSome: (line) => h.p.class("standfirst").children(line, " ", rexLink)
          })
    ),
    h.div
      .class("columns today task")
      .children(h.div.class("main").children(Main(h, task, model, out, opened)), Rail(h, task))
  )
  return opened === task.id || model.shown ? page : page.onMount(ShowLinked({ id: opened }))
}

/**
 * Keeps the field with the cursor above the foot of the page: as the keyboard comes or changes height, the field grows, or
 * the foot does. One the director scrolled away from stays there until they type.
 */
export const KeepFieldClear = Mount.makeStream("KeepFieldClear", {}, (foot: HTMLElement) => {
  // Where the foot began when last looked at: a field above that was in sight.
  let before = foot.getBoundingClientRect().top
  const clear = (typing: boolean) =>
    Effect.sync(() => {
      const edge = foot.getBoundingClientRect().top
      const inSight = before
      before = edge
      const field = document.activeElement
      if (!(field instanceof HTMLTextAreaElement)) return
      const { top, bottom } = field.getBoundingClientRect()
      if (bottom + 8 > edge && (typing || top < inSight)) window.scrollBy(0, bottom + 8 - edge)
    })
  const sizes = Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const observer = new ResizeObserver(() => Queue.offerUnsafe(queue, undefined))
        observer.observe(foot)
        // The page's padding is the keyboard's height (`TrackKeyboard`).
        if (foot.parentElement !== null) observer.observe(foot.parentElement, { box: "border-box" })
        return observer
      }),
      (observer) => Effect.sync(() => observer.disconnect())
    )
  )
  const typing = Stream.merge(
    Stream.fromEventListener(document, "input"),
    Stream.fromEventListener(document, "focusin")
  )
  // Once the page has drawn it.
  const settled = Stream.debounce("50 millis")
  return Stream.merge(
    typing.pipe(
      settled,
      Stream.mapEffect(() => clear(true))
    ),
    sizes.pipe(
      settled,
      Stream.mapEffect(() => clear(false))
    )
  ).pipe(Stream.drain)
})

const messageAnchor = (id: string) => `message-${id}`

/** Brings the message a link opened into sight. */
export const ShowLinked = Mount.make("ShowLinked", { args: { id: Schema.String } }, (_page: HTMLElement, { id }) =>
  Effect.sync(() => {
    document.getElementById(messageAnchor(id))?.scrollIntoView()
    return TaskPageMessage.ShowedLinked()
  })
)

const boxKey = (task: string) => `note-${task}`

const focusField = HtmlCommand.focus(ComposeField, () => Component.noop)

export const TaskPage = Html.component({
  name: "TaskPage",
  // `id` is the task's or, from a link, a message's in it. `file` is the file of the task that is open over it.
  props: Schema.Struct({ id: Schema.String, file: Schema.Option(Schema.String) }),
  model: Model,
  message: TaskPageMessage,
  queries: {
    today: { query: TodayLive, args: () => ({}) },
    task: { query: GetTask, args: ({ props }) => ({ id: props.id }) }
  },
  reads: { outbox: { provider: Outbox, onChange: () => TaskPageMessage.ChangedOutbox() } },
  // The boxes come from the tab's storage, not from history.
  restore: (model) => ({ ...model, ...initial, read: false })
}).make({
  init: ($) => ({
    brief: false,
    report: false,
    earlier: false,
    shown: false,
    open: [$.props.id],
    startForm: null,
    read: false,
    ...initial
  }),
  update: {
    Answered: ($, { answer }) =>
      $.send(Outbox, OutboxMessage.Answered({ answer })).run(...cursorFor($.reads.outbox.answers, answer)),
    ConfirmedStart: ($, { target, action }) => {
      const key = nextKey()
      return $.send(
        Outbox,
        OutboxMessage.Queued({ key, request: { ...requestTo(key, target), action }, lead: leadOf(target) })
      )
    },
    ToggledBrief: ($) => $.evolve({ brief: (open) => !open }),
    ToggledReport: ($) => $.evolve({ report: (open) => !open }),
    ToggledEarlier: ($) => $.evolve({ earlier: (open) => !open }),
    ShowedLinked: ($) => $.evolve({ shown: () => true }),
    ToggledMessage: ($, { id }) =>
      $.evolve({ open: (open) => (open.includes(id) ? open.filter((other) => other !== id) : [...open, id]) }),
    OpenedStart: ($) =>
      $.evolve({ startForm: () => startDefaults }).run(HtmlCommand.focus(startForm, () => Component.noop)),
    // Cancel closes the form: it opens again with the defaults.
    ClosedStart: ($) => $.evolve({ startForm: () => null }).run(HtmlCommand.focus(startButton, () => Component.noop)),
    PickedRuntime: ($, { runtime }) => $.evolve({ startForm: (form) => form && { ...form, runtime } }),
    ChangedStartNote: ($, { text }) => $.evolve({ startForm: (form) => form && { ...form, note: text } }),
    ClickedChoose: ($) =>
      $.run(HtmlCommand.scrollIntoView(optionsRef, () => Component.noop, { behavior: "smooth", block: "start" })),
    // The box opens with the cursor in it: one tap, then their words.
    OpenedCompose: ($, target) => $.evolve(opened($.model, $.reads.outbox, target)).run(focusField),
    ReadKept: ($, { kept }) => $.evolve({ ...settle(kept, $.reads.outbox), read: true }),
    ChangedOutbox: ($) => $.evolve(settle($.model, $.reads.outbox)),
    QuotedFile: ($, { target, file, text }) =>
      $.evolve(quoted($.model, $.reads.outbox, target, quoteOf(file, text))).run(focusField),
    ChangedCompose: ($, { text }) => $.evolve(changed($.model, $.reads.outbox, text)),
    ClosedCompose: ($) => $.evolve(closed($.model, $.reads.outbox)),
    SubmittedCompose: ($) => {
      // Over an open file the thread is out of sight: they have seen what the box says, not what came since.
      const seen = Option.flatMap($.props.file, () => Option.fromNullishOr($.model.compose?.seen))
      const page = Option.map(AsyncResult.value(lastRead($.queries.task)), (task) => ({
        ...task,
        lastActivityAt: Option.getOrElse(seen, () => task.lastActivityAt)
      }))
      const queued = submitted($.model, $.reads.outbox, page)
      return queued === null ? $.evolve({}) : $.evolve(queued.state).send(Outbox, OutboxMessage.Queued(queued.message))
    }
  },
  subscriptions: ({ model, props }) => [
    model.read
      ? Subscription.make("keep", [boxKey(props.id), keptJson(model)], ([key, json]) =>
          Stream.fromEffectDrain(store(key, json))
        )
      : Subscription.make("read", boxKey(props.id), (key) =>
          Stream.fromEffect(Effect.map(readKept(key), (kept) => TaskPageMessage.ReadKept({ kept })))
        )
  ],
  head: ({ props, queries }) => [
    Head.title(
      Option.match(AsyncResult.value(lastRead(queries.task)), {
        onNone: () => `Task #${props.id}`,
        onSome: (task) => task.title
      })
    )
  ],
  view: (h, model) => {
    const offline = !AsyncResult.isSuccess(h.queries.today) || h.queries.today.value.disconnected
    if (Option.isSome(h.props.file)) {
      const file = h.props.file.value
      return h.div.class("file-view").children(
        FilePage(h, { key: file, props: { id: h.props.id, file } }),
        h.div.class("file-foot").children(
          Option.match(AsyncResult.value(lastRead(h.queries.task)), {
            onNone: () => null,
            onSome: (task) => FileNote(h, task, file, model, heldNotes(h.reads.outbox).has(task.id))
          }),
          OutboxBar(h, { key: "outbox-bar" })
        )
      )
    }
    const read = lastRead(h.queries.task)
    const task = Option.map(AsyncResult.value(read), (value) => {
      const out: Out = {
        offline,
        read: h.reads.outbox,
        held: heldTasks(h.reads.outbox).has(value.id),
        starting: starting(h.reads.outbox, value),
        note: heldNotes(h.reads.outbox).has(value.id),
        sentAt: sentAt(h.reads.outbox, value.id)
      }
      return { value, out }
    })
    const page = Option.match(task, {
      onNone: () =>
        h.div
          .class("loading")
          .children(
            !AsyncResult.isFailure(read)
              ? "Reading the Board…"
              : isMissing(read)
                ? `No task #${h.props.id} on the Board.`
                : "Couldn't read this task from the Board. Trying again…"
          ),
      onSome: ({ value, out }) => Page(h, value, model, out, h.props.id)
    })
    return h.div
      .class("task-view")
      .onMount(VirtualKeyboard.TrackKeyboard().pipe(Mount.map(() => Component.noop)))
      .children(
        page,
        // The undo bar above the answer bar, so neither covers the other.
        h.div
          .class("task-foot")
          .onMount(KeepFieldClear())
          .children(
            OutboxBar(h, { key: "outbox-bar" }),
            Option.match(task, { onNone: () => null, onSome: ({ value, out }) => AnswerBar(h, value, out) })
          )
      )
  }
})
