/** A state note's text as lead.sh note takes it: its one owner-note@2 block found as the Board finds blocks. */
import { describe, expect, test } from "bun:test"
import { Owner } from "@orchestration/core"
import { Effect, Exit } from "effect"
import { noteText } from "../src/LeadSteps.ts"

const note = { direction: "Make the sample page clear.", stuck: [], next: "Review the sample PR." }
const block = Owner.noteBlock(note)
const run = (file: string) => Effect.runSyncExit(noteText(file))
const refusal = (file: string) => {
  const exit = run(file)
  return Exit.isFailure(exit) ? String(exit.cause) : null
}

describe("noteText", () => {
  test("takes the one block of a markdown note", () => {
    const exit = run(`${block}\n\n## Lead notes\n\nMine.`)
    expect(Exit.isSuccess(exit) && exit.value.note.direction).toBe(note.direction)
  })

  test("an owner block shown inside another fence is an example, not a second block", () => {
    const exit = run(`${block}\n\n## Lead notes\n\nThe shape:\n\n\`\`\`\`md\n${block}\n\`\`\`\``)
    expect(Exit.isSuccess(exit)).toBe(true)
  })

  test("an indented block is the note's block, as the Board reads it", () => {
    const indented = block
      .split("\n")
      .map((line) => `   ${line}`)
      .join("\n")
    expect(Exit.isSuccess(run(`Intro.\n\n${indented}`))).toBe(true)
  })

  test("a second owner block, or a block whose JSON does not parse, is refused", () => {
    expect(refusal(`${block}\n\n${block}`)).toContain("this one has 2")
    expect(refusal(`${block}\n\n${Owner.block(Owner.names.review, { verdict: "x" })}`)).toContain("and 1 other")
    expect(refusal("```json#owner-note@2\n{bad\n```")).toContain("isn't JSON: ")
    // An `@1` note is no longer written: its state words are the Board's now.
    expect(refusal(Owner.block(Owner.names.note, { ...note, headline: "x", state: "Moving", since: [] }))).toContain(
      "json#owner-note@2"
    )
    expect(refusal(`> ${block.split("\n").join("\n> ")}`)).toContain("this one has 0")
  })
})
