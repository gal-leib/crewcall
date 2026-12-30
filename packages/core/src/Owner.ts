/**
 * What a lead writes for the director, as typed data on the Board: a block in a
 * message, a fenced `json#<name>@<version>` the Board checks against a
 * registered schema when the message is posted or edited, and returns parsed
 * in `message.blocks`. The app lays out these fields; it never parses a
 * message's text for them. `owner` in these names means the director (AGENTS.md):
 * live data uses them, so they stay.
 *
 * - `owner-note@2`: what only a lead knows of its project (direction, stuck,
 *   next), in its `state=current` note.
 * - `owner-question@1`: a question for the director, in the lead's reply on the task
 *   that waits for it.
 * - `owner-question@2`: related questions for the director (up to 3) put to them as one
 *   ask: one pick each, sent as one answer once every question has one.
 * - `owner-review@2`: the lead's verdict on a worker's submission it passes
 *   to the director, with what their one Accept does (`accept`) or the choice left to
 *   them (`choice`).
 * - `pr-status@2`: a followed PR's state, in the root of its PR thread
 *   (channel `prs`), which the PR follower edits in place (`Pr.status`).
 * - `pr-line@1`: a PR comment the follower reported on a task.
 * - `pr-merged@1`: a merge the follower reported on a task.
 * - `park@1`: what a later task waits for, in the lead's reply when it parks
 *   the task (`park`): words, and a time (`until`, which the watcher
 *   releases it on) or tasks (`after`, which the Board's own `needs` waits on).
 * - `owner-action@1`: what the director did from the app (`Action`), in the reply the
 *   app writes as the Board's owner: its kind, what they picked, and their words. `@5` is a start on any program.
 * - Retired: `owner-note@1`, `owner-review@1`, `pr-status@1`, `owner-action@3` (Continue on a paused task),
 *   `owner-step@1` with its answer `owner-action@4` (a to-do for the director, now an `owner-question@1`), and `owner-alert@1`
 *   with its acknowledgment `owner-action@2` (an urgent alert, now an `owner-question@1`).
 *   Boards keep them registered, so never reuse the versions.
 * - `ask-closure@1`: how a lead closed an ask with no answer of the director's in the
 *   app, in its reply (`answered` and `withdraw`): their whole answer at
 *   the terminal, the note of theirs it took as their answer, or why it took the ask back.
 *
 * The text around a block is a document for whoever reads the thread (the
 * lead's own notes, a question's details): markdown, shown folded but for a question's tables.
 *
 * The limits are in characters because the Board checks lengths, not words:
 * about 7 a word. Each schema here is also the Board's definition
 * (`definitions`), so the two cannot drift.
 */
import { block as boardBlock, findBlocks } from "@vercel/board/schemas"
import { Array, Option, Record, Schema } from "effect"
import type { Message } from "./Domain.ts"
import { Runtime } from "./Ids.ts"
import { programs } from "./Program.ts"

const line = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max))
// A Board message's ID: 4254.
const messageId = Schema.String.check(Schema.isPattern(/^\d+$/))

/** Make options that build a block's data unchecked, where its limits are held elsewhere. */
export const unchecked = { disableChecks: true }

/**
 * `owner-note@2`: what only the lead knows about its project. The app shows the rest from the Board: whether it waits
 * on the director, what is being worked on, what landed.
 */
export const Note = Schema.Struct({
  // Where the project is going: at most 2 sentences (about 30 words). The app shows its first sentence as the line.
  direction: line(220),
  // What is stuck, and who or what it waits on: at most 2, about 15 words each.
  stuck: Schema.Array(line(110)).check(Schema.isMaxLength(2)),
  // The lead's next move unless the director says otherwise (about 20 words).
  next: Schema.optionalKey(line(150))
})
export type Note = typeof Note.Type

export const Option_ = Schema.Struct({
  // About 5 words. Lists such as tenant names go in the text around the block.
  name: line(40),
  // What happens if the director picks it (about 20 words).
  happens: line(150),
  // What it costs (about 15 words).
  cost: line(110)
})

export const Recommend = Schema.Struct({
  // One of the options' names, exactly.
  option: line(40),
  // About 15 words.
  because: line(110)
})

const options = Schema.Array(Option_).check(Schema.isMinLength(2), Schema.isMaxLength(3))
const facts = Schema.Array(line(110)).check(Schema.isMaxLength(2))

export const Question = Schema.Struct({
  // About 12 words.
  question: line(90),
  // Why it is the director's call (about 20 words).
  why: line(150),
  options,
  recommend: Recommend,
  know: facts,
  dontKnow: facts
})
export type Question = typeof Question.Type

// Related decisions put to the director together: each question settles one thing, and they answer it with one pick.
export const Questions = Schema.Struct({
  // What the questions are about together, the card's title (about 12 words).
  about: line(90),
  questions: Schema.Array(Question).check(Schema.isMinLength(1), Schema.isMaxLength(3))
})
export type Questions = typeof Questions.Type

// The one choice left to the director: two or three real ways to accept. Send back is always their own button, never an option.
const Choice = Schema.Struct({
  // What the choice is about: "the retry limit" (about 8 words).
  about: line(60),
  options,
  recommend: Recommend
})

// What a review's one Accept does, when there is one way to accept: an option's fields without its name.
export const Accept = Schema.Struct({ happens: Option_.fields.happens, cost: Option_.fields.cost })
export type Accept = typeof Accept.Type

const verdict = line(190)

/** `owner-review@2`: a review has one Accept (`accept`) or a choice, never both. */
export const Review = Schema.Struct({
  // What the lead checked and found, in a sentence or two (about 25 words).
  verdict,
  // What the one Accept does and costs, when there is one way to accept.
  accept: Schema.optionalKey(Accept),
  // The choice left to the director, when there are two or three real ways to accept.
  choice: Schema.optionalKey(Choice)
}).check(
  Schema.makeFilter((review) => review.accept === undefined || review.choice === undefined, {
    expected: "accept or choice, not both",
    toJsonSchema: () => ({ not: { required: ["accept", "choice"] } })
  })
)
export type Review = typeof Review.Type

// What a parked task waits for. `when` always says it in words; `until` or `after` (never both) is what a machine
// checks. Neither: words no machine can check ("a Start in the app").
/** A park's `until` as the block keeps it: a UTC time to the second, `2026-12-04T18:45:00Z`. */
const untilPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/

/**
 * Whether `text` is a real UTC time in the block's form: JavaScript reads 2026-02-30 as March 2nd, so the time must
 * come back the same. The Board checks a calendar `date-time` of that length.
 */
const isUntil = Schema.makeFilter<string>(
  (text) => untilPattern.test(text) && new Date(Date.parse(text) || 0).toISOString() === text.replace("Z", ".000Z"),
  {
    expected: "a UTC time to the second, 2026-12-04T18:45:00Z",
    toJsonSchema: () => ({ format: "date-time", minLength: 20, maxLength: 20 })
  }
)

/** A park's `until`: a real UTC time in the block's form. */
export const Until = Schema.String.check(isUntil)

export const Park = Schema.Struct({
  // What it waits for (about 15 words): "oven check", "step 2 lands", "a Start in the app".
  when: line(110),
  // A UTC time, `2026-12-04T18:45:00Z`: the watcher releases the task once it passes.
  until: Schema.optionalKey(Until),
  // Task IDs: the task waits for them on the Board (`needs`) and turns ready when they complete.
  after: Schema.optionalKey(Schema.Array(messageId).check(Schema.isMinLength(1), Schema.isMaxLength(10)))
}).check(
  Schema.makeFilter((park) => park.until === undefined || park.after === undefined, {
    expected: "until or after, not both",
    toJsonSchema: () => ({ not: { required: ["until", "after"] } })
  })
)
export type Park = typeof Park.Type

// A followed PR, as the app shows it: the PR follower writes it (Pr.ts).
export const Tone = Schema.Literals(["plain", "stuck", "accent"])
export type Tone = typeof Tone.Type

const logins = Schema.Array(line(100)).check(Schema.isMaxLength(10))

export const PrState = Schema.Literals(["draft", "open", "merged", "closed"])
export const ChecksState = Schema.Literals(["none", "pending", "success", "failure"])
export const Decision = Schema.Literals(["none", "review_required", "approved", "changes_requested"])
export const Merge = Schema.Literals(["clean", "blocked", "behind", "conflict", "unknown"])
// What a quiet PR waits for: a review, the merge (on whoever holds the task), or the author's changes.
export const QuietWhat = Schema.Literals(["review", "merge", "changes"])

export const PrStatus = Schema.Struct({
  // `owner/repo#n`.
  pr: line(200),
  url: line(300),
  title: Schema.String.check(Schema.isMaxLength(200)),
  // What the app shows, in a few words: "in merge queue, position 2".
  word: line(40),
  tone: Tone,
  state: PrState,
  // The head commit, 7 characters.
  head: Schema.String.check(Schema.isMaxLength(12)),
  checks: Schema.Struct({
    state: ChecksState,
    failing: Schema.Array(line(80)).check(Schema.isMaxLength(5))
  }),
  review: Schema.Struct({
    decision: Decision,
    requested: logins,
    unresolved: Schema.Finite
  }),
  queue: Schema.NullOr(Schema.Struct({ state: line(40), position: Schema.Finite, since: Schema.String })),
  merge: Merge,
  // Waiting on someone else with nothing happening: since when, on whom, for what.
  quiet: Schema.NullOr(Schema.Struct({ since: Schema.String, on: logins, what: QuietWhat })),
  // The newest changes, oldest first: at most 4 lines.
  changed: Schema.Array(line(120)).check(Schema.isMaxLength(4)),
  at: Schema.String
})
export type PrStatus = typeof PrStatus.Type

export const PrLine = Schema.TaggedUnion({
  Commented: {
    by: Schema.String,
    url: Schema.NonEmptyString,
    count: Schema.Int,
    pr: Schema.String,
    at: Schema.DateTimeUtcFromString
  }
})
export type PrLine = typeof PrLine.Type

/** Tagged, to be told from a `PrLine` where a change carries either. */
export const PrMerged = Schema.TaggedStruct("Merged", { pr: line(200) })
export type PrMerged = typeof PrMerged.Type

// What the director did from the app (Action.ts): one kind each, with what they picked, and their words, which the text around the
// block also shows. The app's own limits (`Actions.validate`) are inside these.

/** A runtime as the director reads it: on the page's chips, their start's label and the lead's `Started:` reply. */
export const runtimeName = Record.map(programs, ({ name }) => name)

/** The longest option name the director can pick: `owner-format.md` asks for at most 5 words, so this is generous. */
export const optionLimit = 200

// An option's name as the director picked it, as the lead offered it.
const pick = line(optionLimit)
/** The most a block keeps of the director's words (or a lead's why): the Board holds a message to 10,000 characters, and the words are in its text as well. */
export const wordsLimit = 5000
// What the director wrote.
const words = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(wordsLimit))

const besidesStart = [
  // The director picked one of the lead's options.
  Schema.Struct({ kind: Schema.tag("decision"), option: pick, words: Schema.optionalKey(words) }),
  // One pick per question of an ask (owner-question@2), in the questions' order.
  Schema.Struct({
    kind: Schema.tag("decisions"),
    options: Schema.Array(pick).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
    words: Schema.optionalKey(words)
  }),
  // They answered in their own words.
  Schema.Struct({ kind: Schema.tag("in-my-words"), words }),
  // A question for the lead: the decision stays open.
  Schema.Struct({ kind: Schema.tag("question-before"), words }),
  // They accepted a review, with the option they chose when it offered one.
  Schema.Struct({
    kind: Schema.tag("review-accepted"),
    option: Schema.optionalKey(pick),
    words: Schema.optionalKey(words)
  }),
  // They sent a review back: what should change.
  Schema.Struct({ kind: Schema.tag("review-send-back"), words }),
  // Their word to the lead, on any task or as a new thread in the project.
  Schema.Struct({ kind: Schema.tag("note"), words })
] as const
// They start a task now, with the worker's CLI when they chose it.
const startOn = <R extends Schema.Top>(runtime: R) =>
  Schema.Struct({ kind: Schema.tag("start"), runtime: Schema.optionalKey(runtime), words: Schema.optionalKey(words) })
export const OwnerAction = Schema.Union([...besidesStart, startOn(Runtime)]).pipe(Schema.toTaggedUnion("kind"))
export type OwnerAction = typeof OwnerAction.Type

// How a lead closed an ask that the director did not answer in the app.
export const AskClosure = Schema.Union([
  // They answered at the terminal: their words, whole.
  Schema.Struct({ kind: Schema.tag("terminal"), words }),
  // The lead took a note of theirs, written after the ask, as their answer: the note's message ID.
  Schema.Struct({ kind: Schema.tag("note"), note: messageId }),
  // The lead took the ask back: why it no longer needs them.
  Schema.Struct({ kind: Schema.tag("withdrawn"), why: words })
]).pipe(Schema.toTaggedUnion("kind"))
export type AskClosure = typeof AskClosure.Type

// --- On the Board ----------------------------------------------------------

export const version = 1
/** `owner-action@1`, as it is registered: with an `urgency`, which earlier starts have. */
const FirstAction = Schema.Union([
  ...besidesStart,
  Schema.Struct({
    kind: Schema.tag("start"),
    urgency: Schema.optionalKey(Schema.Literals(["critical", "high", "normal", "low"])),
    runtime: Schema.optionalKey(Runtime.pick(["claude", "codex"])),
    words: Schema.optionalKey(words)
  })
])
/** `owner-action@5`: a start that names its program as text, so that the next program needs no version. */
const startVersion = 5
/** A release from before `@5` reads every action but a start on a later program. */
export const actionVersionOf = (action: OwnerAction) => (Schema.is(FirstAction)(action) ? version : startVersion)
/** `owner-question@2`: the ask with several questions. */
export const questionsVersion = 2
/** `owner-review@2`: the review with `accept`. */
export const reviewVersion = 2
/** `owner-note@2` (`Note`). */
export const noteVersion = 2
/** `pr-status@2`: the PR status with finite numeric fields. */
export const statusVersion = 2

export const names = {
  note: "owner-note",
  question: "owner-question",
  review: "owner-review",
  status: "pr-status",
  prLine: "pr-line",
  prMerged: "pr-merged",
  park: "park",
  action: "owner-action",
  closure: "ask-closure"
} as const

/** A block's fence name: `owner-note@2`. */
export const id = (name: (typeof names)[keyof typeof names], at = version) => `${name}@${at}`

// The Board takes structural keywords only; a key it does not know is refused, so a typo is not lost silently.
const strict = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(strict)
  return typeof node === "object" && node !== null ? strictObject(node) : node
}

const strictObject = (node: object): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) out[key] = strict(value)
  if (out.type === "object") out.additionalProperties = false
  return out
}

const definition = (schema: Schema.Top) => strictObject(Schema.toJsonSchemaDocument(schema).schema)

/** `owner-action@1` as the Board registers it: the Board takes an object at the top, so the cases go under it. */
export const actionDefinition: Record<string, unknown> = {
  type: "object",
  ...definition(FirstAction)
}

/** The schemas as the Board registers them: `board schemas create <id>` with each definition. */
export const definitions: ReadonlyArray<{
  readonly name: (typeof names)[keyof typeof names]
  readonly version: number
  readonly description: string
  readonly schema: Record<string, unknown>
}> = [
  {
    name: names.note,
    version: noteVersion,
    description: "What only the lead knows about its project, in its state=current note: direction, stuck, next.",
    schema: definition(Note)
  },
  {
    name: names.question,
    version,
    description: "A lead's question for the director, in its reply on the task that waits for the answer.",
    schema: definition(Question)
  },
  {
    name: names.question,
    version: questionsVersion,
    description: "A lead's related questions for the director, put as one ask: one pick each, answered together.",
    schema: definition(Questions)
  },
  {
    name: names.review,
    version: reviewVersion,
    description:
      "A lead's verdict on a submission it passes to the director, with what their one Accept does or the choice left to them.",
    schema: definition(Review)
  },
  {
    name: names.status,
    version: statusVersion,
    description: "A followed PR's state, in the root of its PR thread.",
    schema: definition(PrStatus)
  },
  {
    name: names.prLine,
    version,
    description: "A PR comment the follower reported on a task.",
    schema: { type: "object", ...definition(PrLine) }
  },
  {
    name: names.prMerged,
    version,
    description: "A merged PR the follower reported on a task.",
    schema: definition(PrMerged)
  },
  {
    name: names.park,
    version,
    description:
      "What a parked task waits for: words, and a UTC time the watcher releases it on or tasks it waits for.",
    schema: definition(Park)
  },
  {
    name: names.action,
    version,
    description: "What the director did from the app: its kind, what they picked, and their words, in their reply.",
    schema: actionDefinition
  },
  {
    name: names.action,
    version: startVersion,
    description: "The director's start of a task from the app, on the program it names, with their words.",
    schema: definition(startOn(line(40)))
  },
  {
    name: names.closure,
    version,
    description:
      "How a lead closed an ask the director did not answer in the app: their words at the terminal, their note, or why withdrawn.",
    // Its cases under an object, as `actionDefinition`'s are.
    schema: { type: "object", ...definition(AskClosure) }
  }
]

/** A block as text: the fence the Board reads. Text may go before or after it. */
export const block = (name: (typeof names)[keyof typeof names], data: Record<string, unknown>, at = version): string =>
  boardBlock(id(name, at), data)

export const noteId = id(names.note, noteVersion)
/** A state note's block, always at `noteVersion`. */
export const noteBlock = (note: Note): string => block(names.note, note, noteVersion)

// --- Reading ---------------------------------------------------------------

const read =
  <A>(name: string, decode: (data: unknown) => Option.Option<A>, versions: ReadonlyArray<number> = [version]) =>
  (message: { readonly blocks?: Message["blocks"] | undefined }): Option.Option<A> =>
    Array.findFirst(message.blocks ?? [], (found) =>
      found.schema === name && versions.includes(found.version) ? decode(found.data) : Option.none()
    )

/** The message's state note for the director, when it carries one. */
export const noteOf = read(names.note, Schema.decodeUnknownOption(Note), [noteVersion])
/** The message's question for the director, when it carries one. */
export const questionOf = read(names.question, Schema.decodeUnknownOption(Question))
/** The message's related questions for the director (`owner-question@2`), when it carries them. */
export const questionsOf = read(names.question, Schema.decodeUnknownOption(Questions), [questionsVersion])
/** The message's review verdict (`owner-review@2`), when it carries one. */
export const reviewOf = read(names.review, Schema.decodeUnknownOption(Review), [reviewVersion])
/** A PR thread root's status. */
export const statusOf = read(names.status, Schema.decodeUnknownOption(PrStatus), [statusVersion])
export const prLineOf = read(names.prLine, Schema.decodeUnknownOption(PrLine))
export const prLineBlock = (line: PrLine): string => block(names.prLine, Schema.encodeSync(PrLine)(line))
export const prMergedOf = read(names.prMerged, Schema.decodeUnknownOption(PrMerged))
export const prMergedBlock = (merged: PrMerged): string => block(names.prMerged, merged)
/** What a parked task waits for, when the message carries it. */
export const parkOf = read(names.park, Schema.decodeUnknownOption(Park))
/** What the director did from the app, when the message carries it (`Action.of` reads it as an action). */
export const actionOf = read(names.action, Schema.decodeUnknownOption(OwnerAction), [version, startVersion])
/** How the lead closed an ask they did not answer in the app, when the message carries it. */
export const closureOf = read(names.closure, Schema.decodeUnknownOption(AskClosure))

const defined = new Set<string>(definitions.map((known) => id(known.name, known.version)))

/** Whether the app reads blocks of this schema and version: a retired or foreign one is text to it. */
export const isDefined = (schema: string, version: number): boolean => defined.has(`${schema}@${version}`)

/**
 * A message's text without the blocks of `definitions`: the document around the data. The blocks are the Board's
 * (`findBlocks`): each top-level fence whose info string is `json#<name>@<version>`, indented or
 * not, its JSON good or bad. A fence quoted, in a list item or inside another fence is text, and so is a block of
 * a retired or foreign schema: nothing else shows its data.
 */
export const prose = (text: string): string => {
  const normal = text.replace(/\r\n/g, "\n")
  let out = ""
  let at = 0
  // Most messages hold no block: skip the scan, which also parses each block's JSON.
  for (const found of normal.includes("json#") ? findBlocks(normal) : []) {
    if (!defined.has(found.id)) continue
    out += normal.slice(at, found.start)
    at = found.end
  }
  return (out + normal.slice(at)).replace(/\n{3,}/g, "\n\n").trim()
}
