/**
 * The pieces every screen shares, as plain functions of `h`: state words,
 * ask cards, option cards, the projects rail. What sends an action is in
 * `actions.ts`.
 */

import * as Action from "@orchestration/core/Action"
import type { PrStatus } from "@orchestration/core/Owner"
import { type Attachment, HeldWhy, type PrCard, type Tone, type WorkItem } from "@orchestration/core/Pages"
import { badgeOf, type Ref, short } from "@orchestration/core/Pr"
import type { Accept, Question, QuestionOption } from "@orchestration/core/Question"
import { askedTitle, isRecommended, recommendationLine } from "@orchestration/core/Question"
import { age, ago } from "@orchestration/core/Time"
import type { Ask, AskKind, Link, PartCounts, Project, QuietPr } from "@orchestration/core/Today"
import {
  askedIn,
  askKind,
  asksDecision,
  asksReview,
  plain,
  projectLine,
  taskRefs,
  verdictIn
} from "@orchestration/core/Today"
import { Array, Option } from "effect"
import type { View } from "effect/ui"
import type { Html, Markdown } from "effect/ui/html"
import { Facts } from "./facts.ts"
import { Doc } from "./markdown.ts"
import { AppRoute } from "./routes.ts"

/** Why a task is held, as the Project rail and the Task page say it: its hold's words, or the PRs it waits on. */
export const heldWhyLine = (why: HeldWhy): string =>
  HeldWhy.match(why, {
    Words: ({ words }) => words,
    AfterPrs: ({ prs }) => `Waiting on ${prRefs(prs)}`
  })

/** PRs as people read them: "charts#412, api#9", from their keys. */
export const prRefs = (refs: ReadonlyArray<Ref>): string => refs.map(short).join(", ")

export { ago } from "@orchestration/core/Time"

type H<M> = Html.H<M>

// --- Words -------------------------------------------------------------------

const numbers = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"]
/** A count in words, capitalised: "Three" (past ten, its digits). */
export const countWord = (n: number): string => numbers[n] ?? String(n)

/** A word with its first letter capitalised: a channel at the start of a sentence. */
export const capitalised = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

// --- Dates -------------------------------------------------------------------

/** "Wednesday 2 December". */
export const dateline = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })

/** How long an ask has waited: "today" for a decision asked today, else its age. */
export const waited = (ask: Ask, now: string) =>
  asksDecision(ask.body) && new Date(ask.since).toDateString() === new Date(now).toDateString()
    ? "today"
    : age(ask.since, now)

// --- State words -------------------------------------------------------------

/**
 * A project's state: the word for what the director must do first, the other state as
 * a second, outlined marker. `kicker` writes the second as "also Stuck".
 */
export const StateMarks = <M>(h: H<M>, project: Pick<Project, "state" | "also">, form: "row" | "kicker") => {
  const primary = { waiting: "Waiting on you", stuck: "Stuck", moving: "Moving", quiet: "Quiet" }[project.state]
  const also = project.also
  const first =
    project.state === "waiting"
      ? h.span.class("badge").children(primary)
      : h.span.class(project.state === "stuck" ? "state stuck" : "state").children(primary)
  const second = also !== null && h.span.class("badge also-stuck").children(form === "kicker" ? "also Stuck" : "Stuck")
  return form === "row" ? h.span.class("state").children(first, second) : [first, second]
}

// --- Asks ----------------------------------------------------------------------

const added = (note: string | null) => (note === null ? "" : ` You added: ${note}`)

/** What the director did, in one line for the Task page. */
export const describe = (action: Action.Action): string =>
  Action.Action.match(action, {
    Decision: (a) => `You chose ${a.option}.${added(a.note)}`,
    Decisions: (a) => `You chose ${a.options.join("; ")}.${added(a.note)}`,
    DecisionInWords: (a) => `You answered: ${a.text}`,
    QuestionFirst: (a) => `You asked: ${a.text}`,
    Accept: (a) => `You accepted it${a.option === null ? "" : `, with ${a.option}`}.${added(a.note)}`,
    SendBack: (a) => `You sent it back: ${a.text}`,
    NoteFromOwner: (a) => `You told the lead: ${a.text}`,
    Start: (a) => (a.runtime === null ? "You started it." : `You started it (on ${Action.runtimeName[a.runtime]}).`)
  })

export const kindWord: Record<AskKind, string> = {
  decision: "Decision",
  review: "Review"
}

export const AskKicker = <M>(h: H<M>, ask: Ask, now: string, withChannel: boolean) =>
  h.span
    .class("kicker")
    .children(
      h.span.class("badge").children(kindWord[askKind(ask.body)]),
      withChannel && `\u00a0 ${ask.channel}`,
      withChannel && asksReview(ask.body) && h.span.class("wide-only").children(` · #${ask.id}`),
      withChannel ? ` · ${waited(ask, now)}` : `\u00a0 ${waited(ask, now)}`
    )

/** An ask's title: the title over several questions, else its question, else the task's. */
export const askTitle = (ask: Pick<Ask, "body" | "title">): string =>
  Option.getOrElse(Option.flatMapNullishOr(askedIn(ask.body), askedTitle), () => ask.title)

/** The request an ask serves, or else the task a decision is for, unless its title only repeats the question. */
export const ForTask = <M>(h: H<M>, ask: Ask) =>
  Option.match(ask.request, {
    onNone: () =>
      asksDecision(ask.body) &&
      plain(ask.title) !== plain(askTitle(ask)) &&
      h.div.class("for-task").children(`For: ${ask.title}`),
    onSome: ({ id, title }) =>
      h.div
        .class("for-task")
        .children("For: ", h.a.attr("href", AppRoute.Task.href({ params: { id } })).children(title))
  })

const stateWord: Record<PartCounts["states"][number], string> = {
  working: "working",
  ongoing: "ongoing",
  review: "with the lead",
  held: "held",
  notStarted: "not started",
  upNext: "up next",
  later: "for later",
  done: "done",
  failed: "failed"
}

/** Where a request stands: "1 question for you · 1 working · 2 done", under the word for its most pressing work. */
export const requestWords = ({
  asks,
  states
}: PartCounts): { word: string; tone: Tone; line: Option.Option<string> } => {
  const counts = [
    ...(asks > 0 ? [`${asks} ${asks === 1 ? "question" : "questions"} for you`] : []),
    ...Array.dedupe(states).map((state) => `${states.filter((each) => each === state).length} ${stateWord[state]}`)
  ]
  const pressing = states.find((state) => state !== "failed") ?? states[0] ?? "done"
  return {
    ...(asks > 0
      ? { word: "Waits for you", tone: "accent" }
      : { word: capitalised(stateWord[pressing]), tone: "plain" }),
    line: Option.liftPredicate(counts.join(" · "), (line) => line !== "")
  }
}

/** What a review shows of the result: its pictures, each opening its file page, and a line for each PR. */
export const ResultParts = <M>(
  h: H<M>,
  task: string,
  pictures: ReadonlyArray<Attachment>,
  prs: ReadonlyArray<PrCard>
) => [
  pictures.length > 0 &&
    h.div.class("pictures").children(
      pictures.map((file) =>
        h.a
          .key(file.id)
          .attr("href", AppRoute.File.href({ params: { id: task, file: file.id } }))
          .children(h.img.attr("src", file.href).attr("alt", "").attr("loading", "lazy"), h.span.children(file.name))
      )
    ),
  ...prs.map(({ ref, status }) =>
    h.a
      .key(ref.key)
      .class("link pr-line")
      .attr("href", status.url)
      .attr("target", "_blank")
      .attr("rel", "noreferrer")
      .children([...Option.toArray(checksFact(status)), short(ref)].join(" · "))
  )
]

/** What the lead says on the card: its recommendation, or its verdict. Several questions each carry their own. */
export const leadSays = (ask: Ask): string | null => {
  const questions = Option.match(askedIn(ask.body), { onNone: () => [], onSome: (asked) => asked.questions })
  if (questions.length > 1) return null
  const recommendation = questions[0]?.recommendation ?? null
  if (recommendation !== null) return recommendationLine(recommendation)
  return Option.match(verdictIn(ask.body), { onNone: () => ask.reason, onSome: (review) => review.verdict })
}

export const LeadLine = <M>(h: H<M>, ask: Ask) => {
  const says = leadSays(ask)
  return says !== null && h.div.class("lead-line").children(h.span.class("by").children(`${ask.lead}:`), " ", says)
}

// One labelled part of an option, or of a review's one Accept: "What happens", "What it costs".
const Part = <M>(h: H<M>, label: string, text: string, cls = "part") =>
  h.div.class(cls).children(h.div.class("label").children(label), h.div.class("text").children(text))

export const OptionCard = <M>(
  h: H<M>,
  question: Question,
  option: QuestionOption,
  accept: (name: string) => string,
  // What the button sends; `null` shows no button (nothing left to answer).
  click?: ((option: QuestionOption) => M) | null,
  // The director's pick on a question of several, held until every question has one.
  picked = false
) =>
  h.section
    .class(`${isRecommended(question, option) ? "option recommended" : "option"}${picked ? " picked" : ""}`)
    .children(
      h.h3.children(
        picked && "✓ ",
        option.name,
        isRecommended(question, option) && [" ", h.span.class("badge").children("lead recommends")]
      ),
      option.happens !== null && Part(h, "What happens", option.happens, option.cost === null ? "part grow" : "part"),
      option.cost !== null && Part(h, "What it costs", option.cost, "part grow"),
      click !== null &&
        (click === undefined
          ? h.button
              .attr("type", "button")
              .class(isRecommended(question, option) ? "button primary" : "button")
              .children(accept(option.name))
          : h.button
              .attr("type", "button")
              .class(isRecommended(question, option) ? "button primary" : "button")
              .attr("aria-pressed", picked ? "true" : "false")
              .on("click", click(option))
              .children(picked ? "Picked" : accept(option.name)))
    )

/** What a review's one Accept does and costs, laid out as an option's parts, beside the Accept button. */
export const AcceptParts = <M>(h: H<M>, accept: Accept) =>
  h.div.class("pair accept").children(Part(h, "What happens", accept.happens), Part(h, "What it costs", accept.cost))

export const Bullets = <M>(h: H<M>, label: string, lines: ReadonlyArray<string>) =>
  lines.length > 0 &&
  h.div
    .class("part list")
    .children(
      h.div.class("label").children(label),
      h.ul.class("bullets").children(lines.map((line) => h.li.children(line)))
    )

/**
 * A question opened: why it is the director's (with the lead's name), its options as cards, and what the lead knows. With no
 * `click` (nothing left to answer) the cards have no buttons; `picked` marks the director's held pick on a question of several.
 */
export const QuestionBody = <M>(
  h: H<M>,
  question: Question,
  lead: string | null,
  click: ((option: QuestionOption) => M) | null,
  picked: string | null = null
) => [
  question.why !== null &&
    h.div
      .class("part")
      .children(
        h.div.class("label").children("Why this is yours"),
        h.div.class("lead-line").children(question.why, lead && [" ", h.span.class("by quiet").children(lead)])
      ),
  ...Facts(h, question.details, { question, click, picked, label: (name) => name }),
  h.div
    .class("options")
    .children(
      question.options.map((option) =>
        OptionCard(h, question, option, (name) => name, click, picked !== null && picked === option.name)
      )
    ),
  (question.know.length > 0 || question.dontKnow.length > 0) &&
    h.div
      .class("pair")
      .children(
        Bullets(h, "What the lead knows", question.know),
        Bullets(h, "What the lead does not know", question.dontKnow)
      )
]

export const Details = <M>(h: H<M>, text: string | Markdown.Document | null, label = "Details") =>
  text !== null &&
  h.details.class("fold").children(h.summary.children(label), h.div.class("folded").children(Doc(h, text)))

export const LinkTo = <M>(h: H<M>, link: Link, extra?: string) =>
  link.task !== null
    ? h.a
        .class(extra ? `link ${extra}` : "link")
        .attr("href", AppRoute.Task.href({ params: { id: link.task } }))
        .children(link.label)
    : h.a
        .class(extra ? `link ${extra}` : "link")
        .attr("href", link.href ?? "#")
        .children(link.label)

export const threadLabel = (n: number) => `${n} message${n === 1 ? "" : "s"}`

const size = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`

/** A file's note: what it is and its size, "image · 12 KB". */
export const fileNote = (file: Pick<Attachment, "kind" | "subtype" | "bytes">): string =>
  `${file.kind === "other" ? (file.subtype ?? "file") : file.kind} · ${size(file.bytes)}`

// --- Headlines -----------------------------------------------------------------

export const Headline = <M>(h: H<M>, parts: { mark: string | null; plain: string; rest: string | null }) =>
  h.h1
    .class("headline")
    .children(
      parts.mark !== null && h.span.class("mark").children(parts.mark),
      parts.plain,
      parts.rest !== null && [" ", h.span.class("rest").children(parts.rest)]
    )

// --- The projects rail -------------------------------------------------------

const counts = (project: Project) =>
  project.active + project.parked === 0
    ? "Nothing is open"
    : project.parked > 0
      ? `${project.active} active, ${project.parked} parked`
      : `${project.active} active`

export const ProjectRow = <M>(h: H<M>, project: Project, now: string) => {
  const line = projectLine(project)
  return h.div
    .class("project-entry")
    .key(project.channel)
    .children(
      h.a
        .class("row")
        .attr("href", AppRoute.Project.href({ params: { channel: project.channel } }))
        .children(
          h.div.class("line1").children(h.span.class("name").children(project.channel), StateMarks(h, project, "row")),
          h.div.class("text").children(line ?? `${counts(project)}.`),
          line !== null && h.div.class("meta").children(`note ${ago(project.noteUpdatedAt, now)} · ${counts(project)}`)
        ),
      Ready(h, [project], "row")
    )
}

// --- PRs ---------------------------------------------------------

const prBadge = { accent: "badge", stuck: "badge also-stuck", plain: "badge plain" } as const

const checksFact = ({ checks }: PrStatus): Option.Option<string> => {
  if (checks.state === "failure")
    return Option.some(checks.failing.length > 0 ? `CI red: ${checks.failing.join(", ")}` : "CI red")
  if (checks.state === "pending") return Option.some("CI running")
  return checks.state === "success" ? Option.some("CI green") : Option.none()
}

/** A PR's facts in a few words each: its checks, its review, the queue, the merge, and how long it has been quiet. */
export const prFacts = (status: PrStatus, now: string): Array<string> => {
  const facts = Option.toArray(checksFact(status))
  const { review } = status
  if (review.decision === "approved") facts.push("approved")
  else if (review.decision === "changes_requested") facts.push("changes requested")
  if (review.requested.length > 0) facts.push(`review requested from ${review.requested.join(", ")}`)
  if (review.unresolved > 0)
    facts.push(`${review.unresolved} unresolved ${review.unresolved === 1 ? "thread" : "threads"}`)
  if (status.queue !== null) facts.push(`in the merge queue, position ${status.queue.position}`)
  if (status.merge === "conflict") facts.push("merge conflict")
  else if (status.merge === "behind") facts.push("behind its base")
  if (status.quiet !== null) facts.push(`quiet ${age(status.quiet.since, now)}`)
  return facts
}

/** What a quiet PR waits for, as a sentence. */
export const quietLine = (item: Pick<QuietPr, "what" | "on">) =>
  item.what === "review"
    ? `Waiting for a review from ${item.on.join(", ") || "its reviewers"}.`
    : item.what === "merge"
      ? "Approved, and waiting for the merge."
      : `Changes requested, waiting on ${item.on.join(", ") || "its author"}.`

/** A task's PRs, one row each: the PR (to GitHub), the follower's word, its title and its facts. */
export const PrStrip = <M>(h: H<M>, prs: ReadonlyArray<PrCard>, now: string) =>
  h.div.class("prs-strip").children(
    prs.map(({ ref, status }) => {
      const shown = badgeOf(status, status.review)
      return h.div
        .key(ref.key)
        .class("pr-row")
        .children(
          h.div
            .class("pr-row-head")
            .children(
              h.a
                .class("pr-row-name")
                .attr("href", status.url)
                .attr("target", "_blank")
                .attr("rel", "noreferrer")
                .children(short(ref)),
              h.span.class(prBadge[shown.tone]).children(shown.word)
            ),
          h.div.class("pr-row-title").children(status.title),
          h.div.class("pr-row-facts").children([...prFacts(status, now), `read ${ago(status.at, now)}`].join(" · "))
        )
    })
  )

export const taskLabel = (task: string, title: string) => {
  const id = `#${task}`
  return title === id ? id : `${id} ${title}`.trimEnd()
}

/** Quiet PRs, longest first: the PR (to GitHub), whom it waits on, and its task. */
export const QuietPrs = <M>(h: H<M>, quiet: ReadonlyArray<QuietPr>, now: string, withChannel: boolean) => [
  h.h2.class("rail-head quiet-prs").children(quiet.length === 1 ? "A quiet PR" : `Quiet PRs · ${quiet.length}`),
  ...quiet.map((item) =>
    h.div
      .key(item.ref.key)
      .class("quiet-pr")
      .children(
        h.div.class("kicker").children(`${withChannel ? `${item.channel} · ` : ""}quiet ${age(item.since, now)}`),
        h.a
          .class("title")
          .attr("href", item.url)
          .attr("target", "_blank")
          .attr("rel", "noreferrer")
          .children(`${short(item.ref)} ${item.title}`),
        h.div.class("outcome").children(quietLine(item)),
        LinkTo(h, { label: taskLabel(item.task, item.taskTitle), task: item.task, href: null }, "quiet-task")
      )
  )
]

export const PrWords = <M>(h: H<M>, prs: WorkItem["prs"]) =>
  (prs ?? []).length > 0 &&
  h.div.class("pr-words").children(
    (prs ?? []).map(({ ref, status }) => {
      const shown = badgeOf(status, status.review)
      return h.span
        .key(ref.key)
        .class(shown.tone === "plain" ? "pr-word" : `pr-word pr-word-${shown.tone}`)
        .children(h.span.class("pr-word-name").children(short(ref)), ` ${shown.word}`)
    })
  )

export const Ready = <M>(
  h: H<M>,
  projects: ReadonlyArray<Project>,
  mode: "row" | "today" | "project",
  work: ReadonlyArray<WorkItem> = []
) => {
  const tasks = projects.flatMap((p) => p.ready.map((t) => ({ ...t, channel: p.channel })))
  const first = tasks[0]
  if (!first) return false
  const label = tasks.length + " ready" + (mode === "today" ? "" : " to start")
  if (mode === "row" || (mode === "today" && tasks.length === 1)) {
    const destination = tasks.length === 1 ? first.title : first.channel
    return h.a
      .class("ready-link")
      .attr("aria-label", label + " · " + destination)
      .attr(
        "href",
        tasks.length === 1
          ? AppRoute.Task.href({ params: { id: first.id } })
          : AppRoute.Project.href({ params: { channel: first.channel } })
      )
      .children(label + " ›")
  }
  const groups = projects
    .filter((p) => p.ready.length)
    .map((p) =>
      h.div
        .key(p.channel)
        .class("launch-group")
        .children(
          mode === "today" && h.strong.children(p.channel),
          p.ready.map((t) =>
            h.a
              .key(t.id)
              .class("launch")
              .attr("href", AppRoute.Task.href({ params: { id: t.id } }))
              .children(
                h.div.children(
                  h.strong.children(t.title),
                  PrWords(h, work.find((item) => item.id === t.id)?.prs),
                  h.div
                    .class("meta")
                    .children(
                      (t.needs.length
                        ? taskRefs(t.needs) + " completed"
                        : t.previouslyClaimed
                          ? "Back in queue"
                          : "New task") +
                        " · #" +
                        t.id
                    )
                ),
                "›"
              )
          )
        )
    )
  return mode === "today"
    ? h.details.class("ready-list").children(h.summary.class("ready-link").children(label), groups)
    : h.section
        .class("ready-list")
        .children(
          h.h2.class("section-title").children("Ready to start ", h.span.children(String(tasks.length))),
          groups
        )
}

export const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export const Section = <M, C extends View.Children<M>>(h: Html.H<M>, title: string, tone: string | null, children: C) =>
  h.section.class("section").children(h.h2.class(tone ?? "").children(title), children)
