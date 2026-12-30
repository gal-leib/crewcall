import { describe, expect, test } from "bun:test"
import { checkDefinition, checkValue } from "@vercel/board/schemas"
import { Array, Option } from "effect"
import * as Owner from "../src/Owner.ts"
import * as Question from "../src/Question.ts"
import * as StateNote from "../src/StateNote.ts"

// What only the lead knows (`owner-note@2`).
const note = {
  direction: "Make the Board app beautiful and clear, then move the wake scripts onto its shared core.",
  stuck: [],
  next: "Review #1582 with you when it submits."
}

const question = {
  question: "Which kitchens should try the recipe book first?",
  why: "Real cooks work from it, and you know which kitchens have a calm week.",
  options: [
    {
      name: "My 10 kitchens",
      happens: "Broad mix of sizes; the grant request goes out today.",
      cost: "A few big names."
    },
    { name: "Start with 3 small ones", happens: "Safer if something breaks.", cost: "The trial proves less." }
  ],
  recommend: { option: "My 10 kitchens", because: "they span sizes and ovens, which the trial has to show" },
  know: ["26 kitchens asked."],
  dontKnow: ["Which accounts are sensitive right now."]
}

// What the Board answers for a message: its text, and the blocks it parsed from it.
const withBlock = (
  name: "owner-note" | "owner-question" | "owner-review",
  data: Record<string, unknown>,
  before = "",
  after = "",
  version = 1
) => ({
  text: [before, Owner.block(name, data, version), after].filter((part) => part.length > 0).join("\n\n"),
  blocks: [{ schema: name, version, data }]
})

const retryChoice = {
  about: "the retry limit",
  options: [
    { name: "Stop after 3 tries", happens: "A failing kitchen stops.", cost: "One manual restart." },
    { name: "Keep retrying", happens: "The job never stops.", cost: "A broken kitchen goes unnoticed." }
  ],
  recommend: { option: "Stop after 3 tries", because: "you hear about a failure the same day" }
}

const merge = { happens: "The PR merges and the app deploys tonight.", cost: "Nothing more: CI is green." }

describe("the Board's definitions", () => {
  test("the Board would register each one", () => {
    for (const definition of Owner.definitions) {
      expect(checkDefinition(definition.schema)).toBeNull()
    }
  })

  const schemaOf = (name: string) => Owner.definitions.find((d) => d.name === name)?.schema ?? {}

  test("the Board takes what the app reads, and refuses what it would not", () => {
    expect(checkValue(schemaOf("owner-question"), question)).toBeNull()
    expect(checkValue(schemaOf("owner-note"), note)).toBeNull()
    expect(checkValue(schemaOf("owner-note"), { direction: note.direction, stuck: [] })).toBeNull()
    // A key it does not know, such as a typo, is refused, not dropped.
    expect(checkValue(schemaOf("owner-note"), { ...note, state: "Moving" })).not.toBeNull()
    expect(checkValue(schemaOf("owner-note"), { ...note, stuck: ["a", "b", "c"] })).toContain("stuck")
    expect(checkValue(schemaOf("owner-note"), { ...note, direction: "word ".repeat(50) })).toContain("direction")
    expect(checkValue(schemaOf("owner-question"), { ...question, options: [question.options[0]] })).toContain("options")
  })

  test("a park says what it waits for in words, with a time or tasks", () => {
    expect(checkValue(schemaOf("park"), { when: "oven check", until: "2026-12-04T18:45:00Z" })).toBeNull()
    expect(checkValue(schemaOf("park"), { when: "step 2 lands", after: ["4246"] })).toBeNull()
    expect(checkValue(schemaOf("park"), { until: "2026-12-04T18:45:00Z" })).not.toBeNull()
    expect(checkValue(schemaOf("park"), { when: "step 2 lands", after: [] })).not.toBeNull()
    expect(checkValue(schemaOf("park"), { when: "x", untill: "2026-12-04T18:45:00Z" })).not.toBeNull()
  })

  test("a park takes a time or tasks, never both, and only a real UTC time to the second", () => {
    const both = { when: "x", until: "2026-12-04T18:45:00Z", after: ["2"] }
    expect(checkValue(schemaOf("park"), both)).not.toBeNull()
    for (const until of ["2026-02-30T00:00:00Z", "2026-12-04T18:45:00+02:00", "2026-12-04T18:45Z"])
      expect(checkValue(schemaOf("park"), { when: "x", until })).not.toBeNull()
    expect(Owner.parkOf({ blocks: [{ schema: "park", version: 1, data: both }] })).toEqual(Option.none())
    const impossible = { when: "x", until: "2026-02-30T00:00:00Z" }
    expect(Owner.parkOf({ blocks: [{ schema: "park", version: 1, data: impossible }] })).toEqual(Option.none())
  })

  test("owner-review@2 says what its one Accept does, or offers a choice, never both", () => {
    const verdict = "Checked against the spec; it matches."
    expect(checkValue(schemaOf("owner-review"), { verdict, accept: merge })).toBeNull()
    expect(checkValue(schemaOf("owner-review"), { verdict, choice: retryChoice })).toBeNull()
    expect(checkValue(schemaOf("owner-review"), { verdict })).toBeNull()
    expect(checkValue(schemaOf("owner-review"), { verdict, accept: merge, choice: retryChoice })).not.toBeNull()
    expect(checkValue(schemaOf("owner-review"), { verdict, accept: { ...merge, cost: "word ".repeat(30) } })).toContain(
      "cost"
    )
    expect(checkValue(schemaOf("owner-review"), { verdict, accept: { happens: merge.happens } })).not.toBeNull()
  })
})

describe("reading a message", () => {
  test("a park is read with its time, and one whose time is not in the block's form is not read", () => {
    const park = { when: "oven check", until: "2026-12-04T18:45:00Z" }
    expect(Owner.parkOf({ blocks: [{ schema: "park", version: 1, data: park }] })).toEqual(Option.some(park))
    const loose = { when: "oven check", until: "2026-12-04 18:45 UTC" }
    expect(Owner.parkOf({ blocks: [{ schema: "park", version: 1, data: loose }] })).toEqual(Option.none())
  })

  test("a state note is its block; the text around it is the lead's own", () => {
    const body = StateNote.read(withBlock("owner-note", note, "", "## Lead notes\ncursor 1574; workers: #1582", 2))
    const read = StateNote.NoteBody.cases.Structured.make({
      direction: note.direction,
      stuck: [],
      next: note.next,
      leadNotes: "cursor 1574; workers: #1582"
    })
    expect(body).toEqual(read)
  })

  test("a retired @1 note is free text", () => {
    const old = withBlock("owner-note", { ...note, headline: "The app works.", state: "Moving", since: [] })
    expect(StateNote.read(old)).toEqual(StateNote.NoteBody.cases.FreeText.make({ text: old.text }))
  })

  test("a block the app cannot read falls back to the text", () => {
    const body = StateNote.read({
      text: "just words",
      blocks: [{ schema: "owner-note", version: 2, data: { direction: 3 } }]
    })
    expect(body._tag).toBe("FreeText")
  })

  test("a note without a block is free text, even in the old markdown layout", () => {
    const text = "# Fine.\nState: Quiet\n\n## Direction\nKeep going."
    expect(StateNote.read({ text })).toEqual(StateNote.NoteBody.cases.FreeText.make({ text }))
  })

  test("a question is its block; the text around it is the details", () => {
    const read = Question.readAsked(withBlock("owner-question", question, "", "The 10: birch, cedar, maple.")).pipe(
      Option.flatMap((asked) => Array.head(asked.questions)),
      Option.getOrThrow
    )
    expect(read.question).toBe(question.question)
    expect(read.options.map((o) => o.name)).toEqual(["My 10 kitchens", "Start with 3 small ones"])
    expect(read.recommendation).toEqual({ option: "My 10 kitchens", reason: question.recommend.because })
    expect(read.details).toBe("The 10: birch, cedar, maple.")
  })

  test("a review is the lead's verdict and the choice left to the director", () => {
    const review = Option.getOrNull(
      Question.readReview(
        withBlock(
          "owner-review",
          {
            verdict: "The design is sound. One choice is yours: what the job does after repeated failures.",
            choice: {
              about: "the retry limit",
              options: [
                { name: "Stop after 3 tries", happens: "A failing kitchen stops.", cost: "One manual restart." },
                { name: "Keep retrying", happens: "The job never stops.", cost: "A broken kitchen goes unnoticed." }
              ],
              recommend: { option: "Stop after 3 tries", because: "you hear about a failure the same day" }
            }
          },
          "",
          "",
          2
        )
      )
    )
    expect(review?.verdict).toStartWith("The design is sound.")
    expect(review?.choice?.question).toBe("the retry limit")
    expect(review?.choice?.options).toHaveLength(2)
    expect(Question.readReview({ text: "looks good" })).toEqual(Option.none())
  })

  test("a review's detail is the text around its block, and none when it only repeats the verdict", () => {
    const around = (before: string) => withBlock("owner-review", { verdict: "Ready to merge." }, before, "", 2)
    const detail = (before: string) => Option.getOrNull(Question.readReview(around(before)))?.detail
    expect(detail("Checked against the lock model.")).toBe("Checked against the lock model.")
    expect(detail("Ready to merge.")).toBeNull()
  })

  test("a review with one way to accept says what Accept does and costs", () => {
    const verdict = "CI is green and the diff matches the brief."
    expect(Question.readReview(withBlock("owner-review", { verdict, accept: merge }, "", "", 2))).toEqual(
      Option.some({ verdict, detail: null, accept: merge, choice: null })
    )
    // One written as the retired @1 is no review.
    expect(Question.readReview(withBlock("owner-review", { verdict }, "", "", 1))).toEqual(Option.none())
    // Both is no review: decode refuses it.
    expect(
      Question.readReview(withBlock("owner-review", { verdict, accept: merge, choice: retryChoice }, "", "", 2))
    ).toEqual(Option.none())
  })

  test("prose is the text without its blocks", () => {
    const text = `Before.\n\n${Owner.noteBlock(note)}\n\nAfter.\n\n\`\`\`ts\nconst x = 1\n\`\`\``
    expect(Owner.prose(text)).toBe("Before.\n\nAfter.\n\n```ts\nconst x = 1\n```")
  })

  test("prose drops the blocks the Board reads, and keeps a block shown inside another fence", () => {
    const indented = Owner.noteBlock(note)
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")
    expect(Owner.prose(`Before.\n\n${indented}\n\nAfter.`)).toBe("Before.\n\nAfter.")
    const example = `An example:\n\n\`\`\`\`md\n${Owner.noteBlock(note)}\n\`\`\`\``
    expect(Owner.prose(example)).toBe(example)
  })

  test("prose keeps a retired block, which nothing else shows", () => {
    const retired = Owner.block("owner-note", note, 1)
    expect(Owner.prose(`Before.\n\n${retired}`)).toBe(`Before.\n\n${retired}`)
  })
})

describe("selection from a question", () => {
  const markdown = `## Question
Which ten kitchens go first?

Why it's yours: It picks which kitchens see the change before the others.

### Option: My 10
What happens: The ten I listed get it Monday.
Cost: One day of checks.

### Option: Wait a week
What happens: Everyone gets it together next week.
Cost: A week's delay.

Recommendation: My 10, because they span sizes and regions`

  describe("a lead's ask is its block", () => {
    test("text in the old markdown layout, without a block, is no ask", () => {
      expect(Question.readAsked({ text: markdown })).toEqual(Option.none())
    })
  })
})

describe("StateNote", () => {
  test("splitHeadline parts the first sentence from the rest", () => {
    expect(StateNote.splitHeadline("Code is up. Half is approved.")).toEqual({
      lead: "Code is up.",
      rest: "Half is approved."
    })
    expect(StateNote.splitHeadline("One sentence; no rest.")).toEqual({ lead: "One sentence; no rest.", rest: null })
  })
})
