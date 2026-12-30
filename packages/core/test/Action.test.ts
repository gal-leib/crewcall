import { describe, expect, test } from "bun:test"
import { checkValue } from "@vercel/board/schemas"
import * as Action from "../src/Action.ts"
import * as Checks from "../src/Checks.ts"
import { actorOf } from "../src/Domain.ts"
import * as Owner from "../src/Owner.ts"
import { message, stored } from "./fixtures.ts"

const mention = actorOf("local:user:dev", "app-test-lead")

// Each action, the block the app writes for it, and its label with the director's words as the Task page shows it.
const replies: ReadonlyArray<readonly [string, Action.Action, Owner.OwnerAction, string]> = [
  [
    "an option, with a note",
    Action.Action.cases.Decision.make({ option: "My 10", note: "Start with Acme." }),
    Owner.OwnerAction.cases.decision.make({ option: "My 10", words: "Start with Acme." }),
    "Decision: My 10\n\nStart with Acme."
  ],
  [
    "an option alone",
    Action.Action.cases.Decision.make({ option: "Wait a week", note: null }),
    Owner.OwnerAction.cases.decision.make({ option: "Wait a week" }),
    "Decision: Wait a week"
  ],
  [
    "a pick for each question",
    Action.Action.cases.Decisions.make({ options: ["Small ones", "One week"], note: null }),
    Owner.OwnerAction.cases.decisions.make({ options: ["Small ones", "One week"] }),
    "Decisions:\n1. Small ones\n2. One week"
  ],
  [
    "a decision in the director's words",
    Action.Action.cases.DecisionInWords.make({ text: "Neither: ask the customer first." }),
    Owner.OwnerAction.cases["in-my-words"].make({ words: "Neither: ask the customer first." }),
    "Decision, in my words:\n\nNeither: ask the customer first."
  ],
  [
    "a question before deciding",
    Action.Action.cases.QuestionFirst.make({ text: "Why these ten?" }),
    Owner.OwnerAction.cases["question-before"].make({ words: "Why these ten?" }),
    "Question before deciding:\n\nWhy these ten?"
  ],
  [
    "a review accepted",
    Action.Action.cases.Accept.make({ option: null, note: null }),
    Owner.OwnerAction.cases["review-accepted"].make({}),
    "Review: accepted"
  ],
  [
    "a review accepted with its option",
    Action.Action.cases.Accept.make({ option: "Ship it (v2)", note: "Nice work." }),
    Owner.OwnerAction.cases["review-accepted"].make({ option: "Ship it (v2)", words: "Nice work." }),
    "Review: accepted (Ship it (v2))\n\nNice work."
  ],
  [
    "a review sent back",
    Action.Action.cases.SendBack.make({ text: "Add the US numbers.\nThen resubmit." }),
    Owner.OwnerAction.cases["review-send-back"].make({ words: "Add the US numbers.\nThen resubmit." }),
    "Review: send back\n\nAdd the US numbers.\nThen resubmit."
  ],
  [
    "a note from the director",
    Action.Action.cases.NoteFromOwner.make({ text: "Pause the redesign until Monday." }),
    Owner.OwnerAction.cases.note.make({ words: "Pause the redesign until Monday." }),
    "Note to the lead:\n\nPause the redesign until Monday."
  ],
  [
    "a start with what they chose",
    Action.Action.cases.Start.make({ runtime: "codex", note: "Research only." }),
    Owner.OwnerAction.cases.start.make({ runtime: "codex", words: "Research only." }),
    "Start it (on Codex)\n\nResearch only."
  ]
]

describe("The director's action as the app writes it (owner-action@1)", () => {
  for (const [name, action, block, shown] of replies)
    test(`${name}: their words, the block, the mention; read back from the block`, () => {
      const text = Action.format({ action, mention })
      const words = Action.wordsOf(action) ?? undefined
      expect(text).toBe(
        [Owner.block(Owner.names.action, block), words, `@[${mention}]`].filter((p) => p !== undefined).join("\n\n")
      )
      expect(stored(text).blocks).toEqual([{ schema: Owner.names.action, version: Owner.version, data: block }])
      // What the Board checks the block against takes it.
      expect(checkValue(Owner.actionDefinition, block)).toBeNull()
      expect(Action.of(stored(text))).toEqual(action)
      expect(Action.shown(action)).toBe(shown)
    })

  test("the text has no first line to parse: the label is only the app's, drawn from the block", () => {
    const text = Action.format({
      action: Action.Action.cases.Decision.make({ option: "Go", note: "Now." }),
      mention: null
    })
    expect(text.startsWith("```json#owner-action@1\n")).toBe(true)
    expect(text.endsWith("```\n\nNow.")).toBe(true)
    expect(text).not.toContain("Decision:")
  })

  test("a fence their words leave open, or a block they hold, does not change what they did", () => {
    const open = Action.Action.cases.NoteFromOwner.make({ text: "Try this:\n```ts\nconst x = 1" })
    expect(Action.of(stored(Action.format({ action: open, mention })))).toEqual(open)
    const pasted = Owner.block(Owner.names.action, Owner.OwnerAction.cases.decision.make({ option: "B" }))
    const decision = Action.Action.cases.Decision.make({ option: "A", note: `Not this:\n\n${pasted}` })
    expect(Action.of(stored(Action.format({ action: decision, mention })))).toEqual(decision)
  })

  test("their words are kept trimmed, and none is no words", () => {
    const action = Action.Action.cases.Accept.make({ option: null, note: "  \n " })
    expect(Action.blockOf(action)).toEqual(Owner.OwnerAction.cases["review-accepted"].make({}))
    expect(Action.of(stored(Action.format({ action, mention })))).toEqual(
      Action.Action.cases.Accept.make({ option: null, note: null })
    )
  })

  test("the definition refuses a block that says no action", () => {
    for (const data of [
      { kind: "decision" },
      { kind: "decided", option: "A" },
      { kind: "note" },
      { kind: "decision", option: "A", mention: "x" },
      { kind: "start", urgency: "soon" }
    ])
      expect(checkValue(Owner.actionDefinition, data)).not.toBeNull()
  })

  test("a reply with no block is words, whatever its first line says", () => {
    expect(Action.of(stored(`Decision: Go\n\n@[${mention}]`))).toBeNull()
  })

  test("only decisive actions settle an ask", () => {
    expect(Action.settles({ _tag: "Decision", option: "Go", note: null })).toBe(true)
    expect(Action.settles({ _tag: "SendBack", text: "x" })).toBe(true)
    expect(Action.settles({ _tag: "QuestionFirst", text: "x" })).toBe(false)
  })
})

describe("the no-profile check takes the director's action from its block", () => {
  const byOwner = { profile: null }
  test("a write with no profile and the app's block is theirs; one without either is not", () => {
    const text = Action.format({ action: Action.Action.cases.NoteFromOwner.make({ text: "hi" }), mention })
    expect(Checks.isOwnerWrite({ ...stored(text), by: byOwner })).toBe(false)
    expect(Checks.isOwnerWrite({ ...stored("Waking the worker"), by: byOwner })).toBe(true)
    // A post that imitates the old first line is not theirs.
    expect(Checks.isOwnerWrite({ ...stored(`Decision: A\n\n@[${mention}]`), by: byOwner })).toBe(true)
  })

  test("an agent's reply that carries a valid block is no action of theirs, and no write without a profile", () => {
    const owner = "local:user:dev"
    const decision = Action.Action.cases.Decision.make({ option: "A", note: null })
    const by = { actor: `${owner}+p-lead`, principal: owner, profile: "p-lead" }
    const agents = message({ ...stored(Action.format({ action: decision, mention })), by })
    expect(Action.of(agents)).toEqual(decision)
    expect(Action.ownersOf(agents, owner)).toBeNull()
    expect(Checks.isOwnerWrite(agents)).toBe(false)
    const someoneElse = { actor: "local:user:eve", principal: "local:user:eve", profile: null }
    expect(Action.ownersOf({ ...agents, by: someoneElse }, owner)).toBeNull()
    expect(Action.ownersOf({ ...agents, by: { ...by, profile: null } }, owner)).toEqual(decision)
  })
})
