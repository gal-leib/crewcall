/**
 * A lead's question for the director (`ask=owner`) and a review the lead passes on to
 * them, as the app shows them. `readAsked` and `readReview` take them from the
 * message's `owner-question@2` (related questions, one ask), `owner-question@1`
 * or `owner-review@2` (or `@1`) block (`Owner`), which the Board checked; the text around
 * the block is the details. A message without one of these blocks holds no
 * ask: the Board checked the block's shape, and `ask_owner` checked its
 * recommendation names one of its options.
 */
import { Option, Schema } from "effect"
import { type Message, MessageId, Revision } from "./Domain.ts"
import * as Owner from "./Owner.ts"

export const QuestionOption = Schema.Struct({
  // At most 5 words. Lists such as tenant names belong in the details.
  name: Schema.String,
  // At most 20 words; a lead may leave it out.
  happens: Schema.NullOr(Schema.String),
  // At most 15 words.
  cost: Schema.NullOr(Schema.String)
})
export type QuestionOption = typeof QuestionOption.Type

export const Recommendation = Schema.Struct({
  // The option's name, as in `options`.
  option: Schema.String,
  // At most 15 words.
  reason: Schema.String
})
export type Recommendation = typeof Recommendation.Type

export const Question = Schema.Struct({
  // At most 12 words.
  question: Schema.String,
  // Why it's the director's call: one sentence, at most 20 words.
  why: Schema.NullOr(Schema.String),
  // 2 or 3.
  options: Schema.Array(QuestionOption),
  recommendation: Recommendation,
  // At most 2 bullets of 15 words each.
  know: Schema.Array(Schema.String),
  dontKnow: Schema.Array(Schema.String),
  // Lists and links, shown folded; its tables stand open.
  details: Schema.NullOr(Schema.String)
})
export type Question = typeof Question.Type

// What a review's one Accept does and costs, as the card shows it beside the Accept button.
export const Accept = Schema.Struct({ happens: Schema.String, cost: Schema.String })
export type Accept = typeof Accept.Type

// A review the lead checked and passed to the director: a one-line verdict, the
// longer note behind it, and what their one Accept does or an open choice
// written like a question (never both).
export const Review = Schema.Struct({
  verdict: Schema.String,
  detail: Schema.NullOr(Schema.String),
  accept: Schema.NullOr(Accept),
  choice: Schema.NullOr(Question)
})
export type Review = typeof Review.Type

/** The lead's recommendation as one line: "My 10. They span sizes…". */
export const recommendationLine = (recommendation: Recommendation): string => {
  const reason = recommendation.reason.trim().replace(/^because\s+/i, "")
  return `${recommendation.option}. ${reason.charAt(0).toUpperCase()}${reason.slice(1)}`
}

/** Whether the option is the lead's pick: the one whose name the recommendation is. */
export const isRecommended = (question: Question, option: QuestionOption): boolean =>
  option.name === question.recommendation.option

// --- From a message ----------------------------------------------------------

const around = (message: Pick<Message, "text">): string | null => {
  const text = Owner.prose(message.text)
  return text.length === 0 ? null : text
}

const fromChoice = (
  question: string,
  choice: Pick<Owner.Question, "options" | "recommend">,
  rest: Pick<Question, "why" | "know" | "dontKnow" | "details">
): Question => ({
  question,
  options: choice.options.map((option) => ({ name: option.name, happens: option.happens, cost: option.cost })),
  recommendation: { option: choice.recommend.option, reason: choice.recommend.because },
  ...rest
})

export const AskVersion = Schema.Struct({
  message: MessageId,
  // Older Board responses can give an edit time without a revision.
  revision: Schema.OptionFromNullOr(Revision),
  editedAt: Schema.OptionFromNullOr(Schema.String),
  reasked: Schema.OptionFromNullOr(Schema.String)
})
export type AskVersion = typeof AskVersion.Type

export const sameAskVersion = Schema.toEquivalence(AskVersion)

// The questions of one ask, as the app shows them: one for an `owner-question@1` block, up to 3 for an
// `owner-question@2` block, whose `about` titles them. The director answers each with one pick, all in one answer.
export const Asked = Schema.Struct({
  version: AskVersion,
  // The title over several questions; null for one question, which is its own title.
  about: Schema.NullOr(Schema.String),
  // At least 1. The text around the block, the ask's details, is on the first.
  questions: Schema.Array(Question)
})
export type Asked = typeof Asked.Type

/** What titles an ask: `about` over several questions, else its one question. */
export const askedTitle = (asked: Pick<Asked, "about" | "questions">): string | null =>
  (asked.questions.length > 1 ? asked.about : null) ?? asked.questions[0]?.question ?? null

const fromBlock = (found: Owner.Question, details: string | null): Question =>
  fromChoice(found.question, found, { why: found.why, know: [...found.know], dontKnow: [...found.dontKnow], details })

/** A message's ask for the director: its `owner-question@2` or `@1` block, when it carries one. */
export const readAsked = (message: Pick<Message, "text" | "blocks">): Option.Option<Omit<Asked, "version">> =>
  Owner.questionsOf(message).pipe(
    Option.map((several) => ({
      about: several.about,
      questions: several.questions.map((found, i) => fromBlock(found, i === 0 ? around(message) : null))
    })),
    Option.orElse(() =>
      Owner.questionOf(message).pipe(
        Option.map((found) => ({ about: null, questions: [fromBlock(found, around(message))] }))
      )
    )
  )

/** Whether a message holds an ask for the director: a question or a review verdict block, checked without reading it whole. */
export const isAsk = (message: Pick<Message, "blocks">): boolean =>
  Option.isSome(Owner.questionsOf(message)) ||
  Option.isSome(Owner.questionOf(message)) ||
  Option.isSome(Owner.reviewOf(message))

/**
 * A message's review verdict, when it carries the block: the verdict, the text around the block as its detail (none
 * when that only repeats the verdict), and what Accept does or the choice left to the director.
 */
export const readReview = (message: Pick<Message, "text" | "blocks">): Option.Option<Review> =>
  Owner.reviewOf(message).pipe(
    Option.map((found): Review => {
      const detail = around(message)
      return {
        verdict: found.verdict,
        detail: detail === found.verdict ? null : detail,
        accept: found.accept ?? null,
        choice:
          found.choice === undefined
            ? null
            : fromChoice(found.choice.about, found.choice, { why: null, know: [], dontKnow: [], details: null })
      }
    })
  )
