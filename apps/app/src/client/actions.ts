/**
 * The director's actions from any page: the Command that sends one, the boxes they
 * write in, and the view pieces (option buttons that answer, the box above
 * them whose words go with whatever is tapped, the notes to a lead).
 *
 * Pages never send: they hand each action to the Outbox (`outbox.ts`), which
 * holds it for the undo window and then issues the send. An answer takes the
 * ask off Today and its project's page, and puts it back if the write fails.
 * Each action carries a client ID made when it is queued, so the send can be
 * retried when its outcome is unknown without ever posting twice.
 */
import { Action, settles } from "@orchestration/core/Action"
import { ActionRejected, ActionStale, SendAction, Sent } from "@orchestration/core/ActionRequest"
import { BoardError } from "@orchestration/core/BoardError"
import { NotFound, type TaskPage } from "@orchestration/core/Pages"
import { AskVersion, isRecommended, type Question, type QuestionOption } from "@orchestration/core/Question"
import { Ask, AskBody, asksReview, ResponseVersion } from "@orchestration/core/Today"
import { Array, Effect, Layer, Option, Schedule, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"
import { Command, Component } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { ApiClient, GetProject, PagesTag, SentAsks, TodayLive } from "./queries.ts"
import { AppRoute } from "./routes.ts"

// --- The Command ---------------------------------------------------------------

/** Why a send failed, and whether the Board may have it anyway (`unsure`). */
export const ActionFailed = Schema.Struct({ message: Schema.String, unsure: Schema.Boolean })

export const failureOf = (error: unknown): typeof ActionFailed.Type => {
  if (error instanceof NotFound) return { message: "That task is no longer on the Board.", unsure: false }
  if (error instanceof ActionStale) return { message: error.message, unsure: error.busy ?? false }
  if (error instanceof ActionRejected) return { message: error.message, unsure: false }
  return {
    message: error instanceof BoardError ? `the Board said: ${error.message}` : "no answer from the app server",
    unsure: true
  }
}

/** The ask an action takes off the lists: the one it answers. A question or a note leaves it there. */
const answeredBy = ({ task, action }: SendAction) => (task !== null && settles(action) ? [task] : [])

const withoutAsk = (id: string) => (asks: ReadonlyArray<Ask>) => asks.filter((ask) => ask.id !== id)

// Both endpoints reuse the same Board key when a response is lost.
export const retryUnknown = Effect.retry({
  while: (error: unknown): boolean => failureOf(error).unsure,
  schedule: Schedule.exponential("500 millis"),
  times: 3
})

export class SendOwnerAction extends Command.Service<SendOwnerAction>()("app/SendOwnerAction", {
  args: { request: SendAction },
  success: Sent,
  error: ActionFailed,
  // A sent answer leaves the director's lists at once; a failed one comes back.
  optimistic: ({ request }) =>
    answeredBy(request).flatMap((task) => [
      TodayLive.patch({}, (today) => ({ ...today, asks: withoutAsk(task)(today.asks) })),
      GetProject.patchAll((page, args) =>
        args.channel === request.channel ? { ...page, asks: withoutAsk(task)(page.asks) } : page
      )
    ]),
  invalidates: () => [PagesTag]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient
      const sent = yield* SentAsks
      return ({ request }) =>
        client.actions.send({ payload: request }).pipe(
          retryUnknown,
          Effect.tap((stored) =>
            Effect.sync(() => {
              for (const task of answeredBy(request)) sent.record(task, stored.at)
            })
          ),
          Effect.mapError(failureOf)
        )
    })
  ).pipe(Layer.provide(ApiClient.layer))
}

// --- The boxes the director writes in -----------------------------------------------------

/** What a note goes to: a task's thread, or a new one in the project (Tell the lead), and its last activity as shown. */
export const Target = Schema.Struct({
  task: Schema.NullOr(Schema.String),
  channel: Schema.String,
  seen: Schema.NullOr(Schema.String),
  lead: Schema.NullOr(Schema.String)
})
export type Target = typeof Target.Type

const encodeVersion = Schema.encodeSync(Schema.fromJsonString(ResponseVersion))
const encodeBody = Schema.encodeSync(Schema.fromJsonString(AskBody))
export const decisionKey = (ask: AskLike) =>
  [
    ask.id,
    Option.match(ask.responseVersion, { onNone: () => ask.lastActivityAt, onSome: encodeVersion }),
    encodeBody(ask.body)
  ].join("|")
export const targetOf = (ask: AskLike): AnswerTarget => ({
  basis: decisionKey(ask),
  responseVersion: ask.responseVersion,
  task: ask.id,
  channel: ask.channel,
  seen: ask.lastActivityAt,
  lead: ask.lead
})

/** What an answer answers: an ask as a page showed it. */
const AnswerTarget = Schema.Struct({
  ...Target.fields,
  task: Schema.String,
  basis: Schema.String,
  responseVersion: Ask.fields.responseVersion
})
export type AnswerTarget = typeof AnswerTarget.Type

export const Compose = Schema.Struct({ ...Target.fields, text: Schema.String })
export type Compose = typeof Compose.Type

export const ActState = Schema.Struct({
  // The page's box to the lead, while it is open.
  compose: Schema.NullOr(Compose),
  // This page's notes in the Outbox, newest last: an Undo or a failed write gives their words back.
  queued: Schema.Array(Schema.Struct({ key: Schema.String, compose: Compose }))
})
export type ActState = typeof ActState.Type
export const initial: ActState = { compose: null, queued: [] }

const keep = 20

/** The answers that are words alone. */
const InWords = Schema.Literals(["QuestionFirst", "DecisionInWords", "SendBack"])
type InWords = typeof InWords.Type

/** What the director does with an ask's buttons and box. Every page passes it on to the Outbox, which has their draft. */
export const Answer = Schema.TaggedUnion({
  Tapped: {
    target: AnswerTarget,
    action: Schema.toType(Schema.Union([Action.cases.Decision, Action.cases.Accept]))
  },
  // On an ask with several questions; the pick that leaves none open sends them all.
  Picked: {
    target: AnswerTarget,
    askVersion: AskVersion,
    questionCount: Schema.Int,
    question: Schema.Int,
    option: Schema.String
  },
  Typed: { target: AnswerTarget, text: Schema.String },
  SentWords: { target: AnswerTarget, as: InWords },
  // The thread changed since the words were written: use them on the ask as it is now, or let them go.
  Reused: { target: AnswerTarget },
  Discarded: { target: AnswerTarget }
})
export type Answer = typeof Answer.Type

/** A page's message for an answer. */
export type AnswerSend<M> = (answer: Answer) => M

/** What the director has put together for one ask, on whichever page: words, and a pick for each of several questions. */
export const AnswerDraft = Schema.Struct({
  // The ask as it was when they last wrote or picked.
  target: AnswerTarget,
  text: Schema.String,
  picks: Schema.NullOr(Schema.Struct({ version: AskVersion, options: Schema.Array(Schema.NullOr(Schema.String)) })),
  // The answer it went in, until that is stored, undone or refused, and the question picked last.
  sent: Schema.NullOr(Schema.Struct({ key: Schema.String, question: Schema.NullOr(Schema.Int) }))
})
export type AnswerDraft = typeof AnswerDraft.Type
type Answers = ReadonlyArray<AnswerDraft>

export const draftFor = (answers: Answers, target: AnswerTarget): AnswerDraft =>
  answers.find((draft) => draft.target.task === target.task && draft.sent === null) ?? {
    target,
    text: "",
    picks: null,
    sent: null
  }

/** Whether a draft has words that wait to be sent. */
export const hasWords = (draft: AnswerDraft) => draft.sent === null && draft.text.trim() !== ""

/** Whether a draft's words were written for the ask as it was before: nothing goes until the director settles them. */
export const isStale = (draft: AnswerDraft, target: AnswerTarget): boolean =>
  hasWords(draft) && draft.target.basis !== target.basis

/** Where an answer moves the cursor: to words that must first be settled or written, or those just reused. */
export const cursorFor = (answers: Answers, answer: Answer) => {
  const draft = draftFor(answers, answer.target)
  if (Answer.guards.Reused(answer)) return [focusAnswer]
  if (Answer.guards.Discarded(answer)) return []
  if (isStale(draft, answer.target)) return [focusReuse]
  return Answer.guards.SentWords(answer) && !hasWords(draft) ? [focusAnswer] : []
}

/** The messages a page with a box to the lead adds to its own. */
export const ComposeMessages = {
  ChangedCompose: { text: Schema.String },
  SubmittedCompose: {}
} as const

/** The constructors of those messages. */
export interface ComposeSend<M> {
  readonly ChangedCompose: (args: { readonly text: string }) => M
  readonly SubmittedCompose: () => M
}

// --- Where an action stands ---------------------------------------------------------

/** Where Outbox actions stand, as pages need it. */
export interface OutboxStages {
  readonly held: ReadonlyArray<{ readonly key: string; readonly request: SendAction }>
  // On their way to the Board, their undo window over.
  readonly sending: ReadonlyArray<{ readonly key: string; readonly request: SendAction }>
  readonly undone: ReadonlyArray<string>
  readonly failed: ReadonlyArray<string>
  readonly sent: ReadonlyArray<{ readonly key: string; readonly request: SendAction; readonly at: string }>
}

/** The asks whose answer is held in the window or on its way, hidden from every list until Undo or a failed write. */
export const heldTasks = (outbox: OutboxStages): ReadonlySet<string> =>
  new Set([...outbox.held, ...outbox.sending].flatMap(({ request }) => answeredBy(request)))

/** The tasks with a note of the director's held in the window: the note answers nothing, so the task stays listed. */
export const heldNotes = (outbox: OutboxStages): ReadonlySet<string> =>
  new Set(
    outbox.held.flatMap((h) =>
      h.request.task !== null && Action.guards.NoteFromOwner(h.request.action) ? [h.request.task] : []
    )
  )

/** When the Board stored the director's latest action on `task` from this tab, if it did. A question leaves the ask as it was. */
export const sentAt = (outbox: OutboxStages, task: string): string | null =>
  outbox.sent.findLast(({ request }) => request.task === task && !Action.guards.QuestionFirst(request.action))?.at ??
  null

// Client IDs: unique across tabs and reloads, so a retry is the only repeat the server sees.
const session = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
let counter = 0
export const nextKey = () => `app-${session}-${counter++}`

export const joined = (first: string, second: string) =>
  first.trim() === "" ? second : second.trim() === "" ? first : `${first.trimEnd()}\n\n${second}`

/**
 * The page's state with the Outbox's news taken in: words of a note that was undone or failed go back to the box, above
 * any new ones, and settled notes are let go.
 */
export const settle = (state: ActState, outbox: OutboxStages): ActState => {
  const returned = state.queued.filter(({ key }) => outbox.undone.includes(key) || outbox.failed.includes(key))
  const boxes = [...returned.map(({ compose }) => compose), ...Option.toArray(Option.fromNullOr(state.compose))]
  const box = boxes.at(-1)
  return {
    compose: box === undefined ? null : { ...box, text: boxes.map(({ text }) => text).reduce(joined) },
    // One the Board has is let go; one still on its way may yet fail.
    queued: state.queued.filter((q) => !returned.includes(q) && !outbox.sent.some(({ key }) => key === q.key))
  }
}

// What the browser's tab keeps through a reload: each task's box to the lead, and the drafts of answers. An action in
// its undo window is lost with the Outbox.
export const store = (key: string, json: string) =>
  Effect.flatMap(KeyValueStore.KeyValueStore, (tab) => Effect.ignore(tab.set(key, json)))
const read = <A>(key: string, kept: Schema.Codec<A, string>, empty: A) =>
  Effect.flatMap(KeyValueStore.KeyValueStore, (tab) => tab.get(key)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(kept)),
    Effect.orElseSucceed(() => empty)
  )
const Kept = Schema.fromJsonString(ActState)
export const keptJson = Schema.encodeSync(Kept)
export const readKept = (key: string) => read(key, Kept, initial)
const KeptAnswers = Schema.fromJsonString(Schema.Array(AnswerDraft))
/** One that went in an answer is lost with it. */
export const answersJson = (answers: Answers) =>
  Schema.encodeSync(KeptAnswers)(answers.filter(({ sent }) => sent === null))
export const readAnswers = read("answers", KeptAnswers, [])
/** The tab's storage; where the browser refuses it, the page's memory. */
export const TabStorage = KeyValueStore.layerStorage(() => sessionStorage).pipe(
  Layer.catchCause(() => KeyValueStore.layerMemory)
)

/** What a send says beside its action. */
export const requestTo = (key: string, { task, channel, seen }: Target) => ({ id: key, task, channel, seen })

export const leadOf = (target: Target) => target.lead ?? `${target.channel}-lead`

/** The open box's note, for the Outbox, or null when there is nothing to send. The box closes. */
export const submitted = (
  state: ActState,
  outbox: OutboxStages,
  page: Option.Option<Pick<TaskPage, "id" | "state" | "lastActivityAt">> = Option.none()
) => {
  const now = settle(state, outbox)
  const box = now.compose
  if (box === null || box.text.trim() === "") return null
  const send = (compose: Compose, about: { readonly fromCompleted?: boolean }) => {
    const key = nextKey()
    const action = Action.cases.NoteFromOwner.make({ text: compose.text.trim() })
    return {
      state: {
        compose: null,
        queued: [...now.queued, { key, compose }].slice(-keep)
      } satisfies ActState,
      message: { key, request: { ...requestTo(key, compose), ...about, action }, lead: leadOf(compose) }
    }
  }
  if (box.task === null) return send(box, {})
  if (Option.isNone(page) || page.value.id !== box.task) return null
  // Capture what was visible at Send, even if the task changed while typing.
  return send({ ...box, seen: page.value.lastActivityAt }, { fromCompleted: page.value.state === "completed" })
}

/** Edits the open box. */
export const changed = (state: ActState, outbox: OutboxStages, text: string): ActState => {
  const now = settle(state, outbox)
  return now.compose === null ? now : { ...now, compose: { ...now.compose, text } }
}

/** Opens the page's box, or turns the open one to `target`: its words stay. */
export const opened = (state: ActState, outbox: OutboxStages, target: Target): ActState => {
  const now = settle(state, outbox)
  return { ...now, compose: { ...target, text: now.compose?.text ?? "" } }
}

// The Board wakes whoever a note mentions, except in code.
const wakesNoOne = (line: string) =>
  line.includes("@") ? line.replaceAll("`", "'").replace(/(?<![\w@.-])@(\[[^\]]*\]|[\w/.-]+)/g, "`$&`") : line

/** A selection from a file on the task, as it stands in a note: the file's name, the quote, and room to type under it. */
export const quoteOf = (file: string, selection: string): string => {
  const quote = selection.split(/\n+/).map((line) => `> ${wakesNoOne(line)}`)
  return `From ${wakesNoOne(file)}:\n${quote.join("\n")}\n\n`
}

/** Adds a quote to the note on the task, below any words already there. */
export const quoted = (state: ActState, outbox: OutboxStages, target: Target, quote: string): ActState => {
  const now = opened(state, outbox, target)
  return changed(now, outbox, joined(now.compose?.text ?? "", quote))
}

/** Cancel: the box closes and its words are let go. */
export const closed = (state: ActState, outbox: OutboxStages): ActState => ({ ...settle(state, outbox), compose: null })

/** Issues the send and maps its result to the Outbox's messages. */
export const send = <M>(
  request: SendAction,
  done: {
    readonly ok: (request: SendAction, sent: Sent) => M
    readonly fail: (request: SendAction, failed: typeof ActionFailed.Type) => M
  }
) =>
  SendOwnerAction.make({ request }).pipe(
    Command.match({
      onSuccess: (sent) => done.ok(request, sent),
      onFailure: (error) => done.fail(request, error)
    })
  )

// --- View pieces ------------------------------------------------------------------

type H<M> = Html.H<M>

export type AskLike = Pick<Ask, "id" | "channel" | "body" | "lead" | "lastActivityAt" | "responseVersion">

/** What an option's button does: a decision, or a review accepted with it. */
export const optionTapped = (ask: AskLike, option: QuestionOption) =>
  Answer.cases.Tapped.make({
    target: targetOf(ask),
    action: asksReview(ask.body)
      ? Action.cases.Accept.make({ option: option.name, note: null })
      : Action.cases.Decision.make({ option: option.name, note: null })
  })

/** Buttons that answer with an option, the lead's pick first in weight. */
export const AnswerButtons = <M>(
  h: H<M>,
  send: AnswerSend<M>,
  ask: AskLike,
  question: Question,
  label: (name: string) => string = (name) => name
) =>
  question.options.map((option) =>
    h.button
      .attr("type", "button")
      .class(isRecommended(question, option) ? "button primary" : "button")
      .on("click", send(optionTapped(ask, option)))
      .children(label(option.name))
  )

/** The box above an ask's buttons: a page focuses it when Send back needs words. */
const AnswerField = Html.ref("Answer.field", "textarea")
const focusAnswer = HtmlCommand.focus(AnswerField, () => Component.noop)
// Where that box was, while its words are for the ask as it was before.
const ReuseButton = Html.ref("Answer.reuse", "button")
const focusReuse = HtmlCommand.focus(ReuseButton, () => Component.noop)

/** "Anything to add?" above an ask's buttons. Words written for the ask as it was before must be reused or let go first. */
export const AnswerBox = <M>(h: H<M>, send: AnswerSend<M>, answers: Answers, ask: AskLike) => {
  const target = targetOf(ask)
  const draft = draftFor(answers, target)
  const { text } = draft
  if (isStale(draft, target))
    return h.div
      .class("draft-warning")
      .attr("role", "status")
      .children(
        "The thread changed. Check it before using this draft.",
        h.p.children(text),
        h.div.class("buttons").children(
          h.button
            .ref(ReuseButton)
            .attr("type", "button")
            .class("button")
            .on("click", send(Answer.cases.Reused.make({ target })))
            .children("Reuse draft"),
          h.button
            .attr("type", "button")
            .class("button")
            .on("click", send(Answer.cases.Discarded.make({ target })))
            .children("Discard draft")
        )
      )
  const alone = (as: InWords, label: string) =>
    h.button
      .attr("type", "button")
      .class("link button-link")
      .on("click", send(Answer.cases.SentWords.make({ target, as })))
      .children(label)
  return h.div.class("answer").children(
    h.textarea
      .ref(AnswerField)
      .class("field")
      .attr("aria-label", "Anything to add?")
      .attr("rows", text === "" ? "1" : "3")
      .attr("placeholder", asksReview(ask.body) ? "Anything to add, or to change?" : "Anything to add?")
      .value(text)
      .on("input", ({ value }) => send(Answer.cases.Typed.make({ target, text: value }))),
    // The words can also go without a button: as a question, or on a decision as the answer.
    text.trim() !== "" &&
      h.div
        .class("links")
        .children(
          alone("QuestionFirst", "Ask, keep it open"),
          !asksReview(ask.body) && alone("DecisionInWords", "Send as answer")
        )
  )
}

/** Words written for an ask that has gone from the page, if any: they were not sent, and say so until they are let go. */
export const LostWords = <M>(h: H<M>, send: AnswerSend<M>, answers: Answers, gone: (target: AnswerTarget) => boolean) =>
  Option.match(
    Array.findFirst(answers, (draft) => hasWords(draft) && gone(draft.target)),
    {
      onNone: () => null,
      onSome: ({ target, text }) =>
        h.div
          .class("draft-warning")
          .attr("role", "status")
          .children(
            "This no longer waits on you. Your words were not sent. ",
            h.a
              .class("link")
              .attr("href", AppRoute.Task.href({ params: { id: target.task } }))
              .children("Thread #" + target.task),
            h.p.children(text),
            h.button
              .attr("type", "button")
              .class("button")
              .on("click", send(Answer.cases.Discarded.make({ target })))
              .children("Discard draft")
          )
    }
  )

/** Accept and Send back, for a review with one way to accept it. */
export const ReviewButtons = <M>(h: H<M>, send: AnswerSend<M>, ask: AskLike) => [
  h.button
    .attr("type", "button")
    .class("button primary")
    .on(
      "click",
      send(
        Answer.cases.Tapped.make({
          target: targetOf(ask),
          action: Action.cases.Accept.make({ option: null, note: null })
        })
      )
    )
    .children("Accept"),
  SendBack(h, send, ask)
]

/** Sends the words in the box back to the worker; with none, the box takes the focus. */
export const SendBack = <M>(h: H<M>, send: AnswerSend<M>, ask: AskLike) =>
  h.button
    .attr("type", "button")
    .class("button")
    .on("click", send(Answer.cases.SentWords.make({ target: targetOf(ask), as: "SendBack" })))
    .children("Send back")

/** The open box's field: a page focuses it when the director opens the box. */
export const ComposeField = Html.ref("Compose.field", "textarea")

/** The page's box to the lead, while it is open: a field, Send and Cancel. */
export const ComposeBox = <M>(
  h: H<M>,
  send: ComposeSend<M>,
  open: Compose | null,
  options: { readonly cancel?: M; readonly placeholder?: string } = {}
) => {
  if (open === null) return null
  const label = open.task === null ? "Send" : "Send to the lead"
  return h.form
    .class("compose")
    .on("submit", send.SubmittedCompose())
    .children(
      h.textarea
        .ref(ComposeField)
        .class("field")
        .attr("id", `compose-${open.task ?? "project"}`)
        .attr("aria-label", label)
        .attr("rows", "3")
        .attr(
          "placeholder",
          options.placeholder ?? `What ${open.lead ?? "the lead"} should know or do about this task.`
        )
        .value(open.text)
        .on("input", ({ value }) => send.ChangedCompose({ text: value })),
      h.div.class("buttons").children(
        h.button
          .attr("type", "submit")
          .class("button primary")
          .disabled(open.text.trim().length === 0)
          .children(label),
        options.cancel !== undefined &&
          h.button.attr("type", "button").class("button").on("click", options.cancel).children("Cancel")
      )
    )
}
