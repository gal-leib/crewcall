/**
 * An ask with several questions (`owner-question@2`): each question takes one
 * pick, and the picks go to the lead as one answer once every question has one.
 * The Outbox keeps the picks on every page (`picksOf`), and the pick that
 * completes them queues the answer. These are the pieces each page draws it
 * with: the short card's rows and the open detail.
 */
import type { AskVersion, Question, QuestionOption } from "@orchestration/core/Question"
import { isRecommended, recommendationLine } from "@orchestration/core/Question"
import { askedIn } from "@orchestration/core/Today"
import { Option } from "effect"
import type { Html } from "effect/ui/html"
import { Answer, type AnswerSend, type AnswerTarget, type AskLike, draftFor, leadOf, targetOf } from "./actions.ts"
import { type OutboxRead, picksOf } from "./outbox.ts"
import { QuestionBody } from "./ui.ts"

type H<M> = Html.H<M>

/** An ask with several questions as a page draws it: what a pick answers, the questions, and the director's picks so far. */
export interface Several {
  readonly target: AnswerTarget
  readonly questions: ReadonlyArray<Question>
  readonly version: AskVersion
  readonly picks: ReadonlyArray<string | null>
}

/** The ask's questions with the director's picks, when it has more than one; null for one question, answered by one tap. */
export const severalOf = (ask: AskLike, outbox: OutboxRead): Several | null => {
  const asked = Option.getOrNull(askedIn(ask.body))
  if (asked === null || asked.questions.length < 2) return null
  const target = targetOf(ask)
  return {
    target,
    questions: asked.questions,
    version: asked.version,
    picks: picksOf(draftFor(outbox.answers, target), asked.version, asked.questions.length)
  }
}

const picked = (several: Several) => several.picks.filter((pick) => pick !== null).length

const pick = <M>(send: AnswerSend<M>, several: Several, question: number, option: QuestionOption) =>
  send(
    Answer.cases.Picked.make({
      target: several.target,
      askVersion: several.version,
      questionCount: several.questions.length,
      question,
      option: option.name
    })
  )

const Label = <M>(h: H<M>, several: Several, i: number) => {
  const chosen = several.picks[i] ?? null
  return h.div
    .class("label")
    .children(
      `Question ${i + 1} of ${several.questions.length}`,
      chosen !== null && h.span.class("chosen").children(` · you picked ${chosen}`)
    )
}

export const Recommends = <M>(h: H<M>, lead: string, question: Question) =>
  h.div
    .class("lead-line")
    .children(h.span.class("by").children(`${lead}:`), " ", recommendationLine(question.recommendation))

/** How many are picked, and that they go together. */
export const Progress = <M>(h: H<M>, several: Several) => {
  const n = several.questions.length
  const k = picked(several)
  return h.div
    .class("picks-line")
    .attr("aria-live", "polite")
    .children(
      k === 0
        ? `Pick one option for each of the ${n} questions: they go to ${leadOf(several.target)} as one answer.`
        : `${k} of ${n} picked · sent as one answer when ${n === 2 ? "both are" : `all ${n} are`}`
    )
}

/** The short card: each question with the lead's pick and one button per option. */
export const Rows = <M>(h: H<M>, send: AnswerSend<M>, several: Several) =>
  several.questions.map((question, i) =>
    h.div
      .key(`q${i}`)
      .class("question")
      .children(
        Label(h, several, i),
        h.div.class("question-title").children(question.question),
        Recommends(h, leadOf(several.target), question),
        h.div.class("buttons stack").children(
          question.options.map((option) => {
            const on = several.picks[i] === option.name
            return h.button
              .attr("type", "button")
              .attr("aria-pressed", on ? "true" : "false")
              .class(`${isRecommended(question, option) ? "button primary" : "button"}${on ? " picked" : ""}`)
              .on("click", pick(send, several, i, option))
              .children(on ? `✓ ${option.name}` : option.name)
          })
        )
      )
  )

/**
 * The open detail: each question with why it is the director's, its options as cards, and what the lead knows. With no `send`
 * (nothing left to answer) the cards have no buttons.
 */
export const Detail = <M>(h: H<M>, send: AnswerSend<M> | null, several: Several) =>
  several.questions.map((question, i) =>
    h.div
      .key(`q${i}`)
      .class("question")
      .children(
        Label(h, several, i),
        h.div.class("question-title").children(question.question),
        Recommends(h, leadOf(several.target), question),
        QuestionBody(
          h,
          question,
          leadOf(several.target),
          send === null ? null : (chosen) => pick(send, several, i, chosen),
          several.picks[i] ?? null
        )
      )
  )
