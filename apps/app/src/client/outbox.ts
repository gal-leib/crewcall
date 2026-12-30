/**
 * Every action the director takes waits five seconds before it is written, with an
 * Undo. The Outbox, at the app's root, holds them, so moving between pages
 * inside the window keeps them; a page that closes or reloads inside the
 * window loses them, and nothing is written.
 *
 * Pages read what the Outbox holds (to hide a held ask's card, and to give
 * the director their words back after an Undo or a failed write) and send it `Queued`.
 * The bar at the bottom of every page shows "Pending for <lead> · Undo" while an
 * action is held, then what was sent, or why it was not, which stays until the director dismisses it.
 *
 * It also has the director's draft of each answer (`AnswerDraft`), so words and
 * picks follow an ask from page to page. An ask with several questions
 * (`owner-question@2`) takes one pick per question, and its answer is one
 * action (`Decisions`), queued by the pick that completes them. The browser's
 * tab keeps drafts through a reload.
 *
 * The Models page's saves run here too, without the wait: one goes on after the page is left, and the bar says if it fails.
 */
import { Action } from "@orchestration/core/Action"
import { SendAction, Sent } from "@orchestration/core/ActionRequest"
import { Save } from "@orchestration/core/Levels"
import { type AskVersion, sameAskVersion } from "@orchestration/core/Question"
import { ago } from "@orchestration/core/Time"
import { type Ask, type Project, sameResponse } from "@orchestration/core/Today"
import { Array, Effect, Option, Schema, Stream } from "effect"
import { Command, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import {
  ActionFailed,
  Answer,
  AnswerDraft,
  answersJson,
  draftFor,
  isStale,
  joined,
  leadOf,
  nextKey,
  readAnswers,
  requestTo,
  send,
  store
} from "./actions.ts"
import { Doc } from "./markdown.ts"
import { SaveLevels, Unreadable } from "./queries.ts"
import { describe } from "./ui.ts"

/** How long an action waits for an Undo before it is written. */
export const undoWindow = "5 seconds"
const recent = 20

// An action not stored yet, and the lead it goes to.
const Held = Schema.Struct({ key: Schema.String, request: SendAction, lead: Schema.String })
export type Held = typeof Held.Type

const Note = Schema.Struct({ key: Schema.String, ok: Schema.Boolean, text: Schema.String })

export const OutboxMessage = UiSchema.TaggedEnum({
  // From pages: hold this action for the window.
  Queued: { key: Schema.String, request: SendAction, lead: Schema.String },
  // From pages: what the director did with an ask's buttons and box.
  Answered: { answer: Answer },
  // From the Models page.
  ChangedLevels: { save: Save },
  // From the bar: drop it, nothing is written.
  Undid: { key: Schema.String },
  DismissedNote: { key: Schema.String },
  // Its own.
  Noted: { ok: Schema.Boolean, text: Schema.String },
  ReadAnswers: { answers: Schema.Array(AnswerDraft) },
  Elapsed: { key: Schema.String },
  NoteElapsed: { key: Schema.String },
  SucceededSend: { key: Schema.String, request: SendAction, lead: Schema.String, sent: Sent },
  FailedSend: { key: Schema.String, request: SendAction, failed: ActionFailed }
})
type OutboxMessage = typeof OutboxMessage.Type

// A refusal wrote nothing; a lost answer may have written it.
const failureText = (failed: typeof ActionFailed.Type) =>
  failed.unsure
    ? `Not sure it was sent (${failed.message}). Check the thread before you send it again.`
    : `Not sent: ${failed.message}`

export const UndoWindow = Command.make("app/UndoWindow", { args: { key: Schema.String } }, ({ key }) =>
  Effect.sleep(undoWindow).pipe(Effect.as(OutboxMessage.Elapsed({ key })))
)

// A note of what was sent or undone leaves the bar by itself; one of a failed write waits for the director.
export const NoteWindow = Command.make("app/NoteWindow", { args: { key: Schema.String } }, ({ key }) =>
  Effect.sleep(undoWindow).pipe(Effect.as(OutboxMessage.NoteElapsed({ key })))
)

const Model = Schema.Struct({
  held: Schema.Array(Held),
  sending: Schema.Array(Held),
  // Keys the director undid, and keys whose write failed, newest last: pages give their words back for them.
  undone: Schema.Array(Schema.String),
  failed: Schema.Array(Schema.String),
  // What the Board stored from this tab, newest last: the Task page keeps its controls off until it reads it.
  sent: Schema.Array(Schema.Struct({ key: Schema.String, request: SendAction, at: Schema.String })),
  note: Schema.NullOr(Note),
  // Why an action was not sent, each until the director dismisses it.
  failures: Schema.Array(Note),
  answers: Schema.Array(AnswerDraft),
  // Whether what the tab keeps is read: only then may it be written over.
  read: Schema.Boolean
})

// An action held for the window, as the model's change.
const hold = (item: Held) => ({
  held: (held: ReadonlyArray<Held>) => [...held.filter((h) => h.key !== item.key), item],
  undone: (keys: ReadonlyArray<string>) => without(keys, item.key),
  failed: (keys: ReadonlyArray<string>) => without(keys, item.key),
  note: null
})

export const saveLevels = (save: Save) =>
  SaveLevels.make({ save }).pipe(
    Command.match({
      onSuccess: () => OutboxMessage.Noted({ ok: true, text: "Models saved. The next start uses them." }),
      onFailure: ({ message }) => OutboxMessage.Noted({ ok: false, text: `Models not saved: ${message}` })
    })
  )

/** What pages read of the Outbox: where actions stand, and the director's drafts. */
export type OutboxRead = Pick<typeof Model.Type, "held" | "sending" | "sent" | "undone" | "failed" | "answers">

// The director's newest action of a kind on a task from this tab, until the task is read past it: a replayed Board
// snapshot can predate it.
const onItsWay = <A extends Action>(
  { held, sending, sent }: OutboxRead,
  task: Pick<Ask, "id" | "lastActivityAt">,
  is: (action: Action) => action is A
) =>
  Array.findLast([...sent.filter(({ at }) => task.lastActivityAt < at), ...sending, ...held], ({ request }) =>
    request.task === task.id && is(request.action) ? Option.some(request.action) : Option.none()
  )

export const starting = (outbox: OutboxRead, task: { readonly id: string; readonly lastActivityAt: string }) =>
  Option.isSome(onItsWay(outbox, task, Action.guards.Start))

export const available = (project: Project, outbox: OutboxRead): Project => ({
  ...project,
  ready: project.ready.filter((task) => !starting(outbox, task))
})

/** The picks of a draft as they stand on the ask's questions: one for each, null where there is none. */
export const picksOf = ({ picks }: AnswerDraft, version: AskVersion, questionCount: number) =>
  picks !== null && sameAskVersion(picks.version, version) ? picks.options : Array.makeBy(questionCount, () => null)

// The drafts once an action was undone or refused: its words and picks are back, but for the pick that sent it.
const takenBack = (key: string, request: SendAction) => (answers: ReadonlyArray<AnswerDraft>) =>
  answers.map((draft) => {
    if (Action.guards.QuestionFirst(request.action) && draft.target.task === request.task) {
      // Words on the ask as it was before what they typed since: the box asks before it uses them.
      const asked = "responseVersion" in request ? Option.fromUndefinedOr(request.responseVersion) : Option.none()
      const same = Option.makeEquivalence(sameResponse)(asked, draft.target.responseVersion)
      const target = same ? draft.target : { ...draft.target, basis: "" }
      return { ...draft, target, text: joined(request.action.text, draft.text) }
    }
    const { sent, picks } = draft
    if (sent?.key !== key) return draft
    const options = (picks?.options ?? []).map((option, i) => (i === sent.question ? null : option))
    return { ...draft, sent: null, picks: picks && { ...picks, options } }
  })

const without = (keys: ReadonlyArray<string>, key: string) => keys.filter((k) => k !== key)
const cleared = (key: string) => (note: typeof Note.Type | null) => (note?.key === key ? null : note)
const plus = (keys: ReadonlyArray<string>, key: string) => [...without(keys, key), key].slice(-recent)

/** Loads the page again when that helps, unless a field has words in it: not every box is kept through a reload. */
export const loadAgain = Stream.unwrap(Effect.map(Unreadable, ({ reload }) => Stream.fromQueue(reload))).pipe(
  Stream.flatMap((helps) => {
    const words = [...document.querySelectorAll("textarea")].some(({ value }) => value.trim() !== "")
    const reload = Effect.sync(() => {
      // The old page stays until the new one arrives, and would lose a tap or words it took meanwhile.
      document.body.inert = true
      location.reload()
    })
    if (helps && !words) return Stream.fromEffectDrain(reload)
    const text = `This page is out of date. ${words ? "Send or copy your words, then reload it." : "Reload it."}`
    return Stream.succeed(OutboxMessage.Noted({ ok: false, text }))
  })
)

export const Outbox = Html.component({
  name: "Outbox",
  model: Model,
  message: OutboxMessage,
  shares: {
    value: ({ model }) => ({
      held: model.held,
      sending: model.sending,
      undone: model.undone,
      failed: model.failed,
      sent: model.sent,
      note: model.note,
      failures: model.failures,
      answers: model.answers
    }),
    receives: ["Queued", "Answered", "Undid", "DismissedNote", "ChangedLevels"]
  },
  // Back and forward never bring back an action that was held.
  restore: false
}).make({
  init: () => ({
    held: [],
    sending: [],
    undone: [],
    failed: [],
    sent: [],
    note: null,
    failures: [],
    answers: [],
    read: false
  }),
  update: ($, message: OutboxMessage) =>
    OutboxMessage.match(message, {
      Queued: ({ key, request, lead }) => $.evolve(hold({ key, request, lead })).run(UndoWindow.make({ key })),
      Answered: ({ answer }) => {
        const { target } = answer
        const draft = draftFor($.model.answers, target)
        const words = draft.text.trim() === "" ? null : draft.text.trim()
        const put = (change: Partial<AnswerDraft>) => (answers: ReadonlyArray<AnswerDraft>) => [
          ...answers.filter((other) => other.target.task !== target.task),
          { ...draft, target, ...change }
        ]
        const edit = (change: Partial<AnswerDraft>) => $.evolve({ answers: put(change) })
        const about = () => ({
          ...requestTo(nextKey(), target),
          ...(Option.isSome(target.responseVersion) && { responseVersion: target.responseVersion.value })
        })
        const answered = (request: SendAction, picks = draft.picks, question: number | null = null) =>
          $.evolve({
            ...hold({ key: request.id, request, lead: leadOf(target) }),
            // A question leaves the ask open, with the picks made on it and an empty box.
            answers: put(
              Action.guards.QuestionFirst(request.action)
                ? { text: "" }
                : { picks, sent: { key: request.id, question } }
            )
          }).run(UndoWindow.make({ key: request.id }))
        // The page moves the cursor to the words (`cursorFor`).
        if (!Answer.isAnyOf(["Reused", "Discarded"])(answer) && isStale(draft, target)) return $.evolve({})
        return Answer.match(answer, {
          Tapped: ({ action }) => answered({ ...about(), action: { ...action, note: words } }),
          Picked: ({ askVersion, questionCount, question, option }) => {
            const options = picksOf(draft, askVersion, questionCount).map((picked, i) =>
              i === question ? option : picked
            )
            const picks = { version: askVersion, options }
            const chosen = options.filter((picked) => picked !== null)
            if (chosen.length < options.length) return edit({ picks })
            const action = Action.cases.Decisions.make({ options: chosen, note: words })
            return answered({ ...about(), action, askVersion }, picks, question)
          },
          Typed: ({ text }) => edit({ text }),
          SentWords: ({ as }) =>
            words === null ? $.evolve({}) : answered({ ...about(), action: Action.cases[as].make({ text: words }) }),
          Reused: () => edit({}),
          Discarded: () => edit({ text: "" })
        })
      },
      ChangedLevels: ({ save }) => $.evolve({ note: null }).run(saveLevels(save)),
      Noted: ({ ok, text }) => {
        const key = nextKey()
        const note = { key, ok, text }
        return ok ? $.evolve({ note }).run(NoteWindow.make({ key })) : $.evolve({ failures: (all) => [...all, note] })
      },
      ReadAnswers: ({ answers }) => $.evolve({ answers: (now) => [...now, ...answers], read: true }),
      Undid: ({ key }) => {
        const held = $.model.held.find((h) => h.key === key)
        return held === undefined
          ? $.evolve({})
          : $.evolve({
              held: (all) => all.filter((h) => h.key !== key),
              undone: (keys) => plus(keys, key),
              answers: takenBack(key, held.request),
              note: { key, ok: true, text: "Undone. Nothing was sent." }
            }).run(NoteWindow.make({ key }))
      },
      DismissedNote: ({ key }) =>
        $.evolve({
          note: cleared(key),
          failures: (all) => all.filter((note) => note.key !== key)
        }),
      NoteElapsed: ({ key }) => $.evolve({ note: cleared(key) }),
      // Undone already: the window ends with nothing to write.
      Elapsed: ({ key }) => {
        const held = $.model.held.find((h) => h.key === key)
        return held === undefined
          ? $.evolve({})
          : $.evolve({
              held: (all) => all.filter((h) => h.key !== key),
              sending: (all) => [...all, held],
              note: { key, ok: true, text: `Sending to ${held.lead}. ${describe(held.request.action)}` }
            }).run(
              send<OutboxMessage>(held.request, {
                ok: (request, sent) => OutboxMessage.SucceededSend({ key, request, lead: held.lead, sent }),
                fail: (request, failed) => OutboxMessage.FailedSend({ key, request, failed })
              })
            )
      },
      SucceededSend: ({ key, request, lead, sent }) =>
        $.evolve({
          sending: (all) => all.filter((item) => item.key !== key),
          sent: (all) => [...all.filter((s) => s.key !== key), { key, request, at: sent.at }].slice(-recent),
          answers: (all) => all.filter((draft) => draft.sent?.key !== key),
          note: { key, ok: true, text: `Sent to ${lead}. ${describe(request.action)}` }
        }).run(NoteWindow.make({ key })),
      FailedSend: ({ key, request, failed }) =>
        $.evolve({
          sending: (all) => all.filter((item) => item.key !== key),
          failed: (keys) => plus(keys, key),
          answers: takenBack(key, request),
          note: cleared(key),
          failures: (all) => [...all, { key, ok: false, text: failureText(failed) }]
        })
    }),
  subscriptions: ({ model }) => [
    model.read
      ? Subscription.make("keep", answersJson(model.answers), (json) => Stream.fromEffectDrain(store("answers", json)))
      : Subscription.make("read", "answers", () =>
          Stream.fromEffect(Effect.map(readAnswers, (answers) => OutboxMessage.ReadAnswers({ answers })))
        ),
    // A reload would lose what is held or on its way, and what the bar says.
    [...model.held, ...model.sending, ...model.failures].length === 0 &&
      model.note === null &&
      Subscription.make("load again", null, () => loadAgain)
  ]
})

// --- The talk on an ask ---

/** The director's last word on an ask, and the lead's since: a question from this tab shows before the Board has it. */
export const Said = <M>(
  h: Html.H<M>,
  ask: Pick<Ask, "id" | "lead" | "lastActivityAt" | "word">,
  outbox: OutboxRead,
  now: string
) =>
  onItsWay(outbox, ask, Action.guards.QuestionFirst).pipe(
    Option.map((action) => ({ action, at: now, reply: Option.none() })),
    Option.orElse(() => ask.word),
    Option.map(({ action, at, reply }) =>
      h.div.class("said").children(
        h.p.children(describe(action)),
        Option.match(reply, {
          onNone: () =>
            h.div
              .class("note-small")
              .children(ago(at, now), Action.guards.QuestionFirst(action) && ` · waiting for ${ask.lead}`),
          onSome: ({ text, at }) => [
            Option.match(text, {
              onNone: () => h.p.children("The lead changed the proposal."),
              onSome: (words) => Doc(h, words)
            }),
            h.div.class("note-small").children(`${ask.lead} · ${ago(at, now)}`)
          ]
        })
      )
    ),
    Option.getOrNull
  )

// --- The bar ----------------------------------------------------------------------

const OutboxBarMessage = UiSchema.TaggedEnum({
  ClickedUndo: { key: Schema.String },
  ClickedDismiss: { key: Schema.String }
})

/** "Pending for <lead> · Undo" while an action is held; then what happened to it. */
export const OutboxBar = Html.component({
  name: "OutboxBar",
  model: Schema.Null,
  message: OutboxBarMessage,
  reads: { outbox: Outbox }
}).make({
  init: () => null,
  update: ($, message) =>
    OutboxBarMessage.match(message, {
      ClickedUndo: ({ key }) => $.send(Outbox, OutboxMessage.Undid({ key })),
      ClickedDismiss: ({ key }) => $.send(Outbox, OutboxMessage.DismissedNote({ key }))
    }),
  view: (h) => {
    const { held, note, failures } = h.reads.outbox
    return h.div
      .class("outbox")
      .attr("aria-live", "polite")
      .children(
        held.map((item) =>
          h.div
            .key(item.key)
            .class("outbox-item")
            .children(
              // Which action this is, when two are held at once.
              h.span
                .class("outbox-text")
                .children(
                  `Pending for ${item.lead}`,
                  h.span.class("outbox-what").children(describe(item.request.action))
                ),
              h.button
                .attr("type", "button")
                .class("outbox-undo")
                .on("click", OutboxBarMessage.ClickedUndo({ key: item.key }))
                .children("Undo")
            )
        ),
        [...failures, ...(held.length === 0 && note !== null ? [note] : [])].map((note) =>
          h.div
            .key(note.key)
            .class(note.ok ? "outbox-item note" : "outbox-item note failed")
            .attr("role", note.ok ? "status" : "alert")
            .children(
              h.span.class("outbox-text").children(note.text),
              h.button
                .attr("type", "button")
                .class("outbox-undo")
                .attr("aria-label", "Dismiss")
                .on("click", OutboxBarMessage.ClickedDismiss({ key: note.key }))
                .children("×")
            )
        )
      )
  }
})
