/**
 * A project: its name and direction, what landed since
 * the director last looked (from the Board), what the lead says is stuck, what waits on
 * the director in it under Needs you, the lead's next move, a
 * Tell the lead box (a new thread for the lead), and its work in a rail, grouped.
 *
 * "Since you last looked" starts when the director last opened this page on any of
 * their devices, which the server keeps; opening the page moves it to now. A
 * switch shows the last 24 hours instead.
 */

import {
  type HeldWhy,
  type ProjectPage as ProjectPageData,
  Standing,
  Start,
  type Tone,
  UpNext,
  type WorkGroup,
  WorkGroupKind,
  type WorkItem
} from "@orchestration/core/Pages"
import { NoteBody, type StructuredNote } from "@orchestration/core/StateNote"
import { dayOf, timeOf, weekdayOf } from "@orchestration/core/Time"
import { type Ask, asksDecision, firstLine, questionsIn, taskRefs } from "@orchestration/core/Today"
import { Array, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import {
  ActState,
  Answer,
  AnswerBox,
  AnswerButtons,
  type AnswerSend,
  changed,
  ComposeBox,
  ComposeMessages,
  type ComposeSend,
  cursorFor,
  decisionKey,
  heldTasks,
  initial,
  LostWords,
  opened,
  type OutboxStages,
  submitted,
  type Target
} from "../actions.ts"
import { available, Outbox, OutboxMessage, type OutboxRead, Said } from "../outbox.ts"
import { GetProject, isMissing, lastRead, LookProject, TodayLive } from "../queries.ts"
import { AppRoute } from "../routes.ts"
import { Progress, Rows, severalOf } from "../several.ts"
import {
  ago,
  AskKicker,
  askTitle,
  describe,
  Details,
  ForTask,
  heldWhyLine,
  LeadLine,
  PrWords,
  QuietPrs,
  Ready,
  requestWords,
  Section,
  StateMarks
} from "../ui.ts"
import { CloseProject } from "./CloseProject.ts"
import { LeadSection } from "./LeadSection.ts"

export const ProjectPageMessage = UiSchema.TaggedEnum({
  Answered: { answer: Answer },
  ...ComposeMessages,
  // The server's answer to this visit: when the director last opened the page before it.
  Looked: { previous: Schema.NullOr(Schema.String) },
  ToggledLastDay: {},
  // "Show N more" or "Show fewer" under a group of tasks.
  ToggledGroup: { kind: WorkGroupKind }
})
type Msg = typeof ProjectPageMessage.Type

const Model = Schema.Struct({
  ...ActState.fields,
  // Whether the server has answered this visit, and with what: the window waits for it.
  looked: Schema.Boolean,
  previous: Schema.NullOr(Schema.String),
  // The "last 24h" switch.
  lastDay: Schema.Boolean,
  // The groups the director has opened on this page.
  open: Schema.Array(WorkGroupKind)
})
type Model = typeof Model.Type

/** Where the page's window starts: the director's last visit, unless they switched to the last day or this is their first. */
export const windowOf = (model: Pick<Model, "previous" | "lastDay">): string | null =>
  model.lastDay ? null : model.previous
type H = Html.H<Msg>

const act: AnswerSend<Msg> = (answer) => ProjectPageMessage.Answered({ answer })
const tell: ComposeSend<Msg> = ProjectPageMessage

// The Tell the lead box is always open, and empty after a send. It goes to the lead the note names.
const tellTarget = (channel: string, lead: string | null): Target => ({ task: null, channel, seen: null, lead })

const StuckLines = (h: H, lines: ReadonlyArray<string>) =>
  lines.length === 1
    ? h.p.class("prose stuck").children(lines[0] ?? "")
    : h.ul.class("bullets stuck").children(lines.map((line) => h.li.children(line)))

// A decision waiting on the director, answerable from here: question, the lead's pick, the options.
const DecisionCard = <M>(h: Html.H<M>, act: AnswerSend<M>, ask: Ask, now: string, outbox: OutboxRead) => {
  // Its questions' buttons: a row each for several, the options for one; none when the app could not read them.
  const several = severalOf(ask, outbox)
  return h.div
    .key(decisionKey(ask))
    .attr("data-decision", ask.id)
    .class("card")
    .children(
      AskKicker(h, ask, now, false),
      h.div.attr("tabindex", "-1").class("ask-title").children(askTitle(ask)),
      ForTask(h, ask),
      Said(h, ask, outbox, now),
      LeadLine(h, ask),
      AnswerBox(h, act, outbox.answers, ask),
      several !== null && h.div.class("questions").children(Rows(h, act, several), Progress(h, several)),
      h.div.class("buttons").children(
        several === null && questionsIn(ask.body).flatMap((question) => AnswerButtons(h, act, ask, question)),
        h.a
          .class("link")
          .attr("href", AppRoute.Task.href({ params: { id: ask.id } }))
          .children("What each option means")
      )
    )
}

// What landed in the window, from the Board: each task done, with its result.
const Since = (h: H, page: ProjectPageData, model: Model) => {
  const done = Array.findFirst(page.work, (group) => group.kind === "done")
  return h.section.class("section").children(
    h.h2.children(
      windowOf(model) !== null ? `Since you last looked · ${ago(page.since, page.generatedAt)}` : "The last 24 hours",
      model.previous !== null &&
        h.button
          .attr("type", "button")
          .class("link")
          .attr("aria-pressed", model.lastDay ? "true" : "false")
          .on("click", ProjectPageMessage.ToggledLastDay())
          .children(model.lastDay ? "show since you last looked" : "show last 24h")
    ),
    Option.match(done, {
      onNone: () => [h.p.class("note").children("Nothing landed.")],
      onSome: (group) => Group(h, page, group, model.open)
    })
  )
}

/** An ask that is answered on its own page. */
export const AskLink = <M>(h: Html.H<M>, ask: Ask) =>
  h.a
    .key(ask.id)
    .class("next-question")
    .attr("href", AppRoute.Task.href({ params: { id: ask.id } }))
    .children(askTitle(ask) + " ›")

/** The asks as one page lists them: the first decision answerable there, the rest as links. */
export const Asks = <M>(
  h: Html.H<M>,
  act: AnswerSend<M>,
  asks: ReadonlyArray<Ask>,
  now: string,
  outbox: OutboxRead
) => {
  const first = Array.findFirst(asks, (ask) => asksDecision(ask.body))
  return asks.map((ask) => (Option.contains(first, ask) ? DecisionCard(h, act, ask, now, outbox) : AskLink(h, ask)))
}

const NeedsYou = (h: H, page: ProjectPageData, outbox: OutboxRead) => {
  const held = heldTasks(outbox)
  // An answer held in the undo window takes its ask off the page until Undo or the write.
  const waiting = page.asks.filter((ask) => !held.has(ask.id))
  return waiting.length > 0 && Section(h, "Needs you", "accent", Asks(h, act, waiting, page.generatedAt, outbox))
}

const Note = (h: H, note: StructuredNote) => [
  note.stuck.length > 0 && Section(h, "Stuck", "stuck", [StuckLines(h, note.stuck)]),
  note.next !== null && Section(h, "Next, unless you say otherwise", null, [h.p.class("prose").children(note.next)]),
  note.leadNotes !== null && h.section.class("section").children(Details(h, note.leadNotes, "The lead's own notes"))
]

// A lead's working note, or one left to age: the Board's words stand in, and the note folds away.
const NoNote = (h: H, page: ProjectPageData, text: string) => {
  const { project } = page
  const lead = project.lead ?? "The lead"
  return [
    Section(h, "No current note", null, [
      h.p
        .class("prose")
        .children(
          `${lead} last changed its own note ${ago(project.noteUpdatedAt, page.generatedAt)}. What this page says is from the Board.`
        )
    ]),
    h.section.class("section").children(Details(h, text, "The lead's note"))
  ]
}

// An old note as the lead wrote it, for its fold.
const oldText = ({ direction, stuck, next, leadNotes }: StructuredNote) =>
  [direction, ...stuck.map((line) => `Stuck: ${line}`), next && `Next: ${next}`, leadNotes].filter(Boolean).join("\n\n")

const groupTitle = (group: WorkGroup) => {
  if (group.items.some((item) => item.starting)) return "Activity"
  switch (group.kind) {
    case "working":
      return group.items.some((i) => Standing.guards.Failed(i.standing)) ? "Activity" : "Working now"
    case "ongoing":
      return "Ongoing"
    case "review":
      return "Waiting for review"
    case "held":
      return "Held"
    case "notStarted":
      return "Queue"
    case "done":
      return "Done"
    case "upNext":
      return "Up next"
    case "later":
      return `Later · ${group.items.length}`
  }
}

// How many of a group's tasks show until the director opens it; a group not named here shows all.
const closedSize: { readonly [K in WorkGroupKind]?: number } = { done: 5, later: 1 }

/** The tasks a group shows, open or closed, and how many more opening it would show. */
export const railItems = (group: WorkGroup, open: ReadonlyArray<WorkGroupKind>) => {
  const size = closedSize[group.kind]
  const isOpen = open.includes(group.kind)
  const items = isOpen || size === undefined ? group.items : group.items.slice(0, size)
  return {
    items,
    more: group.items.length - items.length,
    open: isOpen && size !== undefined && group.items.length > size
  }
}

// --- A rail row in words ---------------------------------------------------------

/** A rail row as the page says it: a word for its badge, marked by `tone`, then a line and a detail, each optional. */
export interface RailWords {
  readonly word: string
  readonly tone: Tone
  readonly line: string | null
  readonly detail: string | null
}

// When, then the lead's words for what it waits for, each when it has one.
const withWords = (when: string | null, words: string | null): string | null =>
  [when, words].filter((part) => part !== null && part.length > 0).join(" · ") || null

const heldLine = (why: HeldWhy | null): string | null => (why === null ? null : heldWhyLine(why))

// When a later task starts, then what it waits for: "Starts Mon 14 Dec · when the photo job has run a week".
const startLine = (start: Start, zone: string): string | null =>
  Start.match(start, {
    Dated: ({ until, words }) => withWords(`Starts ${dayOf(until, zone)}`, words),
    After: ({ needs, words }) => withWords(`After ${taskRefs(needs)}`, words),
    Words: ({ words }) => withWords(null, words)
  })

// Why it is up next. A due time not today says its weekday when ahead ("Due Sat 09:00"), its day in full when past,
// so last week's never reads as this week's.
const upNextLine = (why: UpNext, now: string, zone: string): string | null =>
  UpNext.match(why, {
    Ready: () => "Check task status",
    Due: ({ until, overdue, words }) => {
      const day = dayOf(until, zone)
      const on = day === dayOf(now, zone) ? "" : overdue ? `${day} ` : `${weekdayOf(Date.parse(until), zone)} `
      return withWords(`${overdue ? "Overdue since" : "Due"} ${on}${timeOf(until, zone)}`, words)
    },
    AfterInProgress: ({ ids, words }) => withWords(`After ${taskRefs(ids)}, in progress`, words)
  })

const row = (word: string, line: string | null, detail: string | null, tone: Tone = "plain"): RailWords => ({
  word,
  tone,
  line,
  detail
})

/** What a rail row says of where its task stands, as of `now`; dates in the Board's `zone`. */
export const railWords = (
  item: Pick<WorkItem, "standing" | "starting" | "parts">,
  now: string,
  zone: string
): RailWords => {
  if (item.parts) {
    const { word, line, tone } = requestWords(item.parts)
    return row(word, Option.getOrNull(line), null, tone)
  }
  const words = Standing.match(item.standing, {
    Working: ({ at }) => row("Working", null, `last report ${ago(at, now)}`),
    Failed: ({ reason, at }) => row("Failed", reason, ago(at, now), "stuck"),
    InReview: ({ waitingOn, why, at }) =>
      waitingOn === "owner" ? row("With you", why, ago(at, now), "accent") : row("With the lead", why, ago(at, now)),
    WithYou: ({ why }) => row("With you", heldLine(why), "waits on you", "accent"),
    Answered: ({ action, at }) => row("With the lead", firstLine(describe(action)), `answered ${ago(at, now)}`),
    Held: ({ why, on }) => row("Held", heldLine(why), on === null ? null : `waits on ${on}`),
    Paused: ({ start }) => row("Held", startLine(start, zone), null),
    Later: ({ start }) => row("Later", startLine(start, zone), null),
    Ongoing: ({ start }) => row("Ongoing", startLine(start, zone), null),
    UpNext: ({ why }) => row("Up next", upNextLine(why, now, zone), null),
    NotStarted: ({ needs }) =>
      row(needs.length ? "Waiting" : "Not started", needs.length > 0 ? `Waits on ${taskRefs(needs)}` : null, null),
    Done: ({ result, at }) => row("Done", result, ago(at, now))
  })
  // The director started it: the row says so until the launch, over what the task says.
  if (!item.starting) return words
  return row("Starting", Standing.guards.Later(item.standing) ? words.line : null, null)
}

/** A task on the rail, or among a request's work. */
export const WorkRow = <M>(h: Html.H<M>, item: WorkItem, now: string, zone: string) => {
  const words = railWords(item, now, zone)
  // A request's own task, once failed, stands beside its line.
  const key = item.parts ? `request-${item.id}` : item.id
  return h.a
    .key(key)
    .class("row small")
    .attr("href", AppRoute.Task.href({ params: { id: item.id } }))
    .children(
      h.div
        .class("line1")
        .children(
          h.span.class("name").children(item.title),
          words.tone === "accent"
            ? h.span.class("state").children(h.span.class("badge").children(words.word))
            : h.span.class(words.tone === "stuck" ? "state stuck" : "state").children(words.word)
        ),
      words.line !== null && h.div.class("text").children(words.line),
      PrWords(h, item.prs),
      h.div.class("meta").children(words.detail === null ? `#${item.id}` : `#${item.id} · ${words.detail}`)
    )
}

const Group = (h: H, page: ProjectPageData, group: WorkGroup, open: ReadonlyArray<WorkGroupKind>) => {
  const shown = railItems(group, open)
  return [
    ...shown.items.map((item) => WorkRow(h, item, page.generatedAt, page.zone)),
    (shown.more > 0 || shown.open) &&
      h.button
        .attr("type", "button")
        .class("link")
        .attr("aria-expanded", shown.open ? "true" : "false")
        .on("click", ProjectPageMessage.ToggledGroup({ kind: group.kind }))
        .children(shown.open ? "Show fewer" : `Show ${shown.more} more`)
  ]
}

const Rail = (h: H, page: ProjectPageData, open: ReadonlyArray<WorkGroupKind>) =>
  h.aside
    .class("rail")
    .children(
      page.work.length === 0
        ? [h.h2.class("rail-head small").children("Work"), h.p.class("muted").children("Nothing open.")]
        : page.work.flatMap((group) => [
            h.h2.class("rail-head small").children(groupTitle(group)),
            ...Group(h, page, group, open),
            h.div.class("rail-gap")
          ])
    )

// The newest note of this page's held in the undo window, if any.
const heldNote = (state: ActState, outbox: OutboxStages) =>
  state.queued.findLast((q) => outbox.held.some(({ key }) => key === q.key)) ?? null

const Page = (h: H, page: ProjectPageData, state: Model, outbox: OutboxRead) => {
  const pending = heldNote(state, outbox)
  const project = available(page.project, outbox)
  const ready = new Set(page.project.ready.map((task) => task.id))
  const remaining = {
    ...page,
    project,
    work: page.work
      .map((group) => ({ ...group, items: group.items.filter((item) => !ready.has(item.id)) }))
      .filter((group) => group.kind !== "done" && group.items.length)
  }
  const note = project.note
  const direction = NoteBody.guards.Structured(note)
    ? note.direction
    : remaining.work.length === 0 && !ready.size && "Nothing is open."
  return h.div.class("project-view").children(
    h.div
      .class("masthead page")
      .children(
        h.a.class("back").attr("href", AppRoute.Projects.href()).children("‹ Projects"),
        h.h1.class("headline").children(project.channel),
        h.div
          .class("kicker marks")
          .children(
            StateMarks(h, project, "kicker"),
            h.span.children((project.lead ?? "Lead") + " · " + ago(project.noteUpdatedAt, page.generatedAt))
          ),
        direction && h.p.class("direction").children(direction)
      ),
    h.div.class("columns today").children(
      h.div.class("main").children(
        Since(h, page, state),
        LostWords(
          h,
          act,
          outbox.answers,
          ({ channel, task }) => channel === project.channel && !page.asks.some(({ id }) => id === task)
        ),
        NeedsYou(h, page, outbox),
        Ready(
          h,
          [project],
          "project",
          page.work.flatMap((group) => group.items)
        ),
        NoteBody.match(note, {
          Structured: (current) => Note(h, current),
          Old: (old) => NoNote(h, page, oldText(old)),
          FreeText: ({ text }) => NoNote(h, page, text)
        }),
        (page.quiet ?? []).length > 0 && QuietPrs(h, page.quiet ?? [], page.generatedAt, false),
        project.lead !== null &&
          LeadSection(h, { key: project.lead, props: { channel: project.channel, lead: project.lead } }),
        Section(h, "Tell the lead", null, [
          h.p
            .class("note")
            .children(`A note to ${project.lead ?? "the lead"}, as a new thread. It reads it before its next step.`),
          pending !== null
            ? h.p
                .class("notice")
                .children(
                  `${pending.compose.text} — goes to ${project.lead ?? "the lead"} in a few seconds. Undo it below.`
                )
            : ComposeBox(h, tell, opened(state, outbox, tellTarget(project.channel, project.lead)).compose, {
                placeholder: "For example: ship the small fix first, and leave the redesign for next week."
              })
        ]),
        page.closing !== undefined &&
          CloseProject(h, {
            key: project.channel,
            props: { channel: project.channel, shown: project.shown, ...page.closing, cards: page.asks.length }
          })
      ),
      (remaining.work.length > 0 || !ready.size) && Rail(h, remaining, state.open)
    )
  )
}

export const ProjectPage = Html.component({
  name: "ProjectPage",
  props: Schema.Struct({ channel: Schema.String }),
  model: Model,
  message: ProjectPageMessage,
  queries: {
    today: { query: TodayLive, args: () => ({}) },
    // Once the server has answered this visit, so the first read already has the window.
    project: {
      query: GetProject,
      args: ({ props, model }) => (model.looked ? { channel: props.channel, since: windowOf(model) } : undefined)
    }
  },
  reads: { outbox: Outbox }
}).make({
  init: ($) =>
    $.set({ ...initial, looked: false, previous: null, lastDay: false, open: [] }).run(
      LookProject.make({ channel: $.props.channel }).pipe(
        Command.match({
          onSuccess: (previous) => ProjectPageMessage.Looked({ previous }),
          // Not recorded: the page shows the last day.
          onFailure: () => ProjectPageMessage.Looked({ previous: null })
        })
      )
    ),
  update: {
    Answered: ($, { answer }) =>
      $.send(Outbox, OutboxMessage.Answered({ answer })).run(...cursorFor($.reads.outbox.answers, answer)),
    Looked: ($, { previous }) => $.evolve({ looked: true, previous }),
    ToggledLastDay: ($) => $.evolve({ lastDay: (on) => !on }),
    ToggledGroup: ($, { kind }) =>
      $.evolve({ open: (open) => (open.includes(kind) ? open.filter((k) => k !== kind) : [...open, kind]) }),
    ChangedCompose: ($, { text }) => {
      const lead = Option.map(AsyncResult.value($.queries.project), ({ project }) => project.lead)
      const box = opened($.model, $.reads.outbox, tellTarget($.props.channel, Option.getOrNull(lead)))
      return $.evolve(changed(box, $.reads.outbox, text))
    },
    SubmittedCompose: ($) => {
      const queued = submitted($.model, $.reads.outbox)
      return queued === null ? $.evolve({}) : $.evolve(queued.state).send(Outbox, OutboxMessage.Queued(queued.message))
    }
  },
  head: ({ props }) => [Head.title(props.channel)],
  view: (h, model) =>
    AsyncResult.match(lastRead(h.queries.project), {
      onInitial: () => h.div.class("loading").children("Reading the Board…"),
      onFailure: (failure) =>
        h.div
          .class("loading")
          .children(
            isMissing(failure)
              ? `No project called ${h.props.channel}.`
              : "Couldn't read this project from the Board. Trying again…"
          ),
      onSuccess: ({ value }) => Page(h, value, model, h.reads.outbox)
    })
})
