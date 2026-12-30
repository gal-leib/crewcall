import type { Accept, Question } from "@orchestration/core/Question"
import {
  type Ask,
  AskBody,
  asksReview,
  cardsOf,
  type Day,
  day,
  questionsIn,
  Subjects,
  verdictIn
} from "@orchestration/core/Today"
import { Array, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Head, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import {
  Answer,
  AnswerBox,
  AnswerButtons,
  type AnswerSend,
  cursorFor,
  decisionKey,
  hasWords,
  heldTasks,
  LostWords,
  optionTapped,
  ReviewButtons,
  SendBack
} from "../actions.ts"
import { withoutTables } from "../facts.ts"
import { available, Outbox, OutboxMessage, type OutboxRead, Said } from "../outbox.ts"
import { type Snapshot, TodayLive } from "../queries.ts"
import { AppRoute } from "../routes.ts"
import { Detail, Progress, Rows, type Several, severalOf } from "../several.ts"
import {
  AcceptParts,
  ago,
  AskKicker,
  askTitle,
  capitalised,
  countWord,
  describe,
  Details,
  ForTask,
  LeadLine,
  LinkTo,
  ProjectRow,
  QuestionBody,
  QuietPrs,
  Ready,
  requestWords,
  ResultParts,
  threadLabel
} from "../ui.ts"

export const TodayPageMessage = UiSchema.TaggedEnum({
  Answered: { answer: Answer },
  RequestedParked: {},
  ReceivedToday: { cards: Schema.Array(Schema.Array(Schema.String)) },
  SelectedDecision: { ids: Schema.Array(Schema.String) },
  ChangedDetail: { id: Schema.OptionFromNullOr(Schema.String) }
})
type Msg = typeof TodayPageMessage.Type

const Model = Schema.Struct({
  detail: Schema.OptionFromNullOr(Schema.String),
  order: Schema.Array(Schema.String)
})
type Model = typeof Model.Type
type H = Html.H<Msg>

const act: AnswerSend<Msg> = (answer) => TodayPageMessage.Answered({ answer })

// The ask opened in place: everything the lead wrote, with the options as cards; several questions one after another.
const DecisionDetail = (h: H, ask: Ask, question: Question, several: Several | null) =>
  h.div
    .class("part")
    .attr("style", "gap: 12px")
    .children(
      several === null
        ? QuestionBody(h, question, ask.lead, (picked) => act(optionTapped(ask, picked)))
        : [...Detail(h, act, several), Progress(h, several)],
      Details(h, withoutTables(question.details)),
      h.div.class("links").children(
        ask.links.map((link) => LinkTo(h, link)),
        h.a
          .class("link")
          .attr("href", AppRoute.Task.href({ params: { id: ask.id } }))
          .children(`Thread, ${threadLabel(ask.replies)}`),
        h.button
          .class("link button-link quiet push")
          .on("click", TodayPageMessage.ChangedDetail({ id: Option.none() }))
          .children("Hide the detail")
      )
    )

// A decision's card below its title: the box, then the detail opened in place, or the question's buttons or rows.
const QuestionParts = (h: H, ask: Ask, question: Question, open: boolean, outbox: OutboxRead) => {
  const several = severalOf(ask, outbox)
  return [
    AnswerBox(h, act, outbox.answers, ask),
    open && DecisionDetail(h, ask, question, several),
    !open && several !== null && h.div.class("questions").children(Rows(h, act, several), Progress(h, several)),
    !open && several === null && h.div.class("buttons stack").children(AnswerButtons(h, act, ask, question)),
    !open &&
      h.div.class("links").children(
        h.button
          .class("link button-link")
          .on("click", TodayPageMessage.ChangedDetail({ id: Option.some(ask.id) }))
          .children(
            h.span.class("wide-only").children("What each option means"),
            h.span.class("phone-only").children("Options & costs")
          )
      )
  ]
}

// A decision whose questions the app could not read: the director answers in their words, or asks first.
const UnreadParts = (h: H, ask: Ask, outbox: OutboxRead) => [
  AnswerBox(h, act, outbox.answers, ask),
  h.div.class("links").children(
    h.a
      .class("link")
      .attr("href", AppRoute.Task.href({ params: { id: ask.id } }))
      .children("Read the question")
  )
]

// A review's card below its title: the result, what Accept does, the box, then Accept (or the lead's ways to accept)
// and Send back.
const ReviewParts = (h: H, ask: Ask, accept: Accept | null, choice: Question | undefined, outbox: OutboxRead) => [
  ...ResultParts(h, ask.id, ask.pictures, ask.prs),
  accept !== null && AcceptParts(h, accept),
  AnswerBox(h, act, outbox.answers, ask),
  h.div.class("buttons stack").children(
    ...(choice === undefined
      ? ReviewButtons(h, act, ask)
      : [...AnswerButtons(h, act, ask, choice, (name) => `Accept: ${name}`), SendBack(h, act, ask)]),
    h.a
      .class("link wide-only")
      .attr("href", AppRoute.Task.href({ params: { id: ask.id } }))
      .children("Read the submission")
  ),
  h.div.class("links phone-only").children(
    h.a
      .class("link")
      .attr("href", AppRoute.Task.href({ params: { id: ask.id } }))
      .children("Read the submission")
  )
]

const SymbolFor = (h: H, channel: string) =>
  h.span
    .class("project-symbol tone-" + (channel.charCodeAt(0) % 4))
    .attr("aria-hidden", "true")
    .children(channel.slice(0, 1).toUpperCase())

/** One line of work, which opens its task. Lines move as work does, so a tap counts only on the line it began on. */
const ActivityLine = (
  h: H,
  { channel, id, title }: { readonly channel: string; readonly id: string; readonly title: string },
  meta: string,
  results: ReadonlyArray<Option.Option<string>>
) =>
  h.a
    .key(id)
    .class("activity")
    .attr("data-decision", id)
    .attr("href", AppRoute.Task.href({ params: { id } }))
    .children(
      SymbolFor(h, channel),
      h.div.children(
        h.strong.children(title),
        h.div.class("meta").children(meta),
        Array.getSomes(results).map((words) => h.div.class("result").children(words))
      )
    )

const decisionTitle = Html.ref("Today.title", "h3")

type Card = Array.NonEmptyReadonlyArray<Ask>

/** The request whose questions share a card. One question has a card of its own, which names its request below. */
const requestIn = (card: Card) => (card.length === 1 ? Option.none() : Array.findFirst(card, ({ request }) => request))

const CardKicker = (h: H, card: Card) =>
  h.span
    .class("kicker")
    .children(h.span.class("badge").children(`${card.length} questions`), `\u00a0 ${card[0].channel}`)

/** A card as a row that opens it, or one more question of the open card (`within`). */
const Preview = (h: H, card: Card, now: string, outbox: OutboxRead, within = false) => {
  const [ask] = card
  const request = requestIn(card)
  return h.button
    .key("select-" + ask.id)
    .class("preview")
    .on("click", TodayPageMessage.SelectedDecision({ ids: card.map(({ id }) => id) }))
    .children(
      !within && SymbolFor(h, ask.channel),
      h.strong.children(Option.match(request, { onNone: () => askTitle(ask), onSome: ({ title }) => title })),
      Option.isSome(request) ? CardKicker(h, card) : AskKicker(h, ask, now, !within),
      outbox.answers.some((draft) => card.some(({ id }) => id === draft.target.task) && hasWords(draft)) &&
        h.span.class("muted").children("Draft")
    )
}

const AskCard = (h: H, card: Card, detail: Model["detail"], now: string, outbox: OutboxRead, disconnected: boolean) => {
  const [ask, ...others] = card
  const open = Option.contains(detail, ask.id)
  const request = requestIn(card)
  const [question] = questionsIn(ask.body)
  const accept = Option.flatMapNullishOr(verdictIn(ask.body), (review) => review.accept)
  const asked = h.fieldset
    .key(decisionKey(ask))
    .class("body")
    .disabled(disconnected)
    .attr("data-decision", ask.id)
    .children(
      h.div.class("top").children(
        Option.isNone(request) && SymbolFor(h, ask.channel),
        AskKicker(h, ask, now, Option.isNone(request)),
        !open &&
          AskBody.guards.Decision(ask.body) &&
          h.a
            .class("link")
            .attr("href", AppRoute.Task.href({ params: { id: ask.id } }))
            .children("Thread")
      ),
      h.h3.ref(decisionTitle).attr("tabindex", "-1").class("ask-title").children(askTitle(ask)),
      Option.isNone(request) && ForTask(h, ask),
      Said(h, ask, outbox, now),
      LeadLine(h, ask),
      asksReview(ask.body)
        ? ReviewParts(h, ask, Option.getOrNull(accept), question, outbox)
        : question === undefined
          ? UnreadParts(h, ask, outbox)
          : QuestionParts(h, ask, question, open, outbox)
    )
  return h.article.class("ask").children(
    h.div.class("body").children(
      Option.isSome(request) && [
        h.div.class("top").children(SymbolFor(h, ask.channel), CardKicker(h, card)),
        h.h3
          .class("ask-title")
          .children(
            h.a.attr("href", AppRoute.Task.href({ params: { id: request.value.id } })).children(request.value.title)
          )
      ],
      asked,
      others.map((other) => Preview(h, [other], now, outbox, true))
    )
  )
}

const parkedTitle = Html.ref("Today.parked", "h2")

/** A sentence of the day: who, then the state they are in. */
const said = (subjects: Subjects | null, state: string): Array<string> =>
  subjects === null
    ? []
    : [
        Subjects.match(subjects, {
          Named: ({ channels }) =>
            `${channels.map(capitalised).join(" and ")} ${channels.length === 1 ? "is" : "are"} ${state}.`,
          Counted: ({ count }) => `${countWord(count)} projects are ${state}.`
        })
      ]

export const dayWords = (today: Day) => {
  const rest = [...said(today.stuck, "stuck"), ...said(today.moving, "moving"), ...said(today.quiet, "quiet")]
  return {
    summary: today.asks === 0 ? "No asks" : today.asks === 1 ? "1 needs you" : `${today.asks} need you`,
    rest: rest.length === 0 ? null : rest.join(" ")
  }
}

export const greeting = (hour: number) => {
  if (hour < 5 || hour >= 18) return "Good evening"
  return hour < 12 ? "Good morning" : "Good afternoon"
}

const Page = (h: H, today: Snapshot, { order, detail: open }: Model, outbox: OutboxRead) => {
  const held = heldTasks(outbox)
  // An ask held in the undo window is off the list, and off the count, until
  // Undo or the write.
  const owner = today.asks.filter((ask) => ask.waitingOn === "owner" && !held.has(ask.id))
  const byId = new Map(owner.map((ask) => [ask.id, ask]))
  const queue = [...new Set([...order, ...byId.keys()])].flatMap((id) => byId.get(id) ?? [])
  const cards = cardsOf(queue)
  const active = Array.head(cards)
  const projects = today.projects.map((project) => available(project, outbox))
  const parked = today.projects.filter((project) => project.parked > 0)
  const paused = parked.reduce((n, p) => n + p.parked, 0)

  const words = dayWords(day(owner, today.projects))
  return [
    h.div.class("masthead today").children(
      h.h1
        .class("headline")
        .children(
          today.disconnected
            ? "Updates paused"
            : Option.isSome(active) || today.quiet.length || held.size
              ? greeting(new Date().getHours()) +
                Option.match(today.ownerName, { onNone: () => ".", onSome: (name) => `, ${name}.` })
              : "No decisions waiting."
        ),
      h.div.class("summary").children(
        owner.length > 0 && h.strong.children(words.summary),
        Ready(h, projects, "today"),
        paused > 0 && [
          h.button
            .class("link button-link")
            .on("click", TodayPageMessage.RequestedParked())
            .children(paused + " parked")
        ]
      )
    ),
    h.div.class("columns today").children(
      h.section.class("main").children(
        LostWords(h, act, outbox.answers, ({ task }) => !byId.has(task)),
        Option.isSome(active) &&
          h.h2.class("section-title").children("Needs you ", h.span.children(String(cards.length))),
        Option.isSome(active) && AskCard(h, active.value, open, today.generatedAt, outbox, today.disconnected),
        cards.slice(1).map((card) => Preview(h, card, today.generatedAt, outbox)),
        today.assigned.length > 0 &&
          h.section.class("updates").children(
            h.h2.class("section-title").children("Under way"),
            today.assigned.map(({ answer, at, parts, said, steps, worker, ...item }) => {
              const who = Option.getOrElse(worker, () => item.channel)
              const holder = Option.isSome(answer) ? `With ${who}` : who
              const step = Option.flatMap(steps, ({ steps }) =>
                Array.findFirst(steps, ({ done, text }, i) =>
                  done ? Option.none() : Option.some(`${i + 1} of ${steps.length} · ${text}`)
                )
              )
              const doing = Option.orElse(step, () => said)
              // A request's line names who has it once: with what they do, else here.
              const named = Option.isNone(answer) && Option.isSome(doing) ? "" : ` · ${holder}`
              const state = parts ? `${item.channel} · ${requestWords(parts).word}${named}` : holder
              const does = Option.map(doing, (text) => (parts ? `${who}: ${text}` : text))
              return ActivityLine(h, item, `${state} · ${ago(at, today.generatedAt)}`, [
                parts ? requestWords(parts).line : Option.none(),
                Option.orElse(Option.map(answer, describe), () => does)
              ])
            })
          ),
        today.completed.length > 0 &&
          h.section.class("updates").children(
            h.h2.class("section-title").children("Recently finished"),
            today.completed.map((item) =>
              ActivityLine(h, item, `${item.channel} · ${ago(item.at, today.generatedAt)}`, [item.result])
            )
          ),
        today.quiet.length > 0 && QuietPrs(h, today.quiet, today.generatedAt, true),
        paused > 0 &&
          h.section.class("parked").children(
            h.h2.ref(parkedTitle).attr("tabindex", "-1").class("section-title").children("For later"),
            parked.map((project) =>
              h.a
                .class("link")
                .attr("href", AppRoute.Project.href({ params: { channel: project.channel } }))
                .children(project.channel + " · " + project.parked + " parked ›")
            )
          )
      ),
      h.aside.class("rail").children(
        h.details.class("projects-fold").children(
          h.summary.children("Projects · " + today.projects.length),
          words.rest && h.div.class("project-summary").children(words.rest),
          projects.map((project) => ProjectRow(h, project, today.generatedAt))
        ),
        h.a.class("link").attr("href", AppRoute.Projects.href()).children("All projects ›")
      )
    )
  ]
}

export const TodayPage = Html.component({
  name: "TodayPage",
  props: Schema.Struct({ open: Schema.NullOr(Schema.String) }),
  model: Model,
  message: TodayPageMessage,
  queries: {
    today: {
      query: TodayLive,
      args: () => ({}),
      onChange: (today) =>
        AsyncResult.isSuccess(today)
          ? TodayPageMessage.ReceivedToday({
              cards: cardsOf(today.value.asks).map((card) => card.map(({ id }) => id))
            })
          : undefined
    }
  },
  reads: { outbox: Outbox }
}).make({
  init: ($): Model => ({
    detail: Option.fromNullishOr($.props.open),
    order: Option.toArray(Option.fromNullishOr($.props.open))
  }),
  update: {
    Answered: ($, { answer }) =>
      $.send(Outbox, OutboxMessage.Answered({ answer })).run(...cursorFor($.reads.outbox.answers, answer)),
    RequestedParked: ($) => $.run(HtmlCommand.focus(parkedTitle, () => Component.noop)),
    // Append arrivals, each to its request's card if there is one, so none takes the place of a decision under a finger.
    ReceivedToday: ($, { cards }) =>
      $.evolve({
        detail: (current) => Option.filter(current, (id) => cards.flat().includes(id)),
        order: (previous) => {
          const order = Array.dedupe([...previous, ...cards.flat()])
          const placed = order.flatMap((id) => cards.filter((card) => card.includes(id)))
          return Array.dedupe(placed.flatMap((card) => order.filter((id) => card.includes(id))))
        }
      }),
    ChangedDetail: ($, { id }) => $.evolve({ detail: id }).run(HtmlCommand.focus(decisionTitle, () => Component.noop)),
    SelectedDecision: ($, { ids }) =>
      $.evolve({ detail: Option.none(), order: (previous) => Array.dedupe([...ids, ...previous]) }).run(
        HtmlCommand.focus(decisionTitle, () => Component.noop)
      )
  },
  head: () => [Head.title("Today")],
  view: (h, model) =>
    AsyncResult.match(h.queries.today, {
      onInitial: () => h.div.class("loading").children("Connecting to the Board… Waiting for a current snapshot."),
      onFailure: () => h.div.class("loading").children("Lost the connection to the app server."),
      onSuccess: ({ value }) => h.div.children(Page(h, value, model, h.reads.outbox))
    })
})
