import { describe, expect, test } from "bun:test"
import * as Action from "../src/Action.ts"
import * as Checks from "../src/Checks.ts"
import { Key } from "../src/state/Checks.ts"
import { stored } from "./fixtures.ts"

describe("NO PROFILE", () => {
  test("no profile and not an action from the app", () => {
    expect(Checks.isOwnerWrite({ ...stored("Waking the worker"), by: { profile: null } })).toBe(true)
    const note = Action.format({
      action: Action.Action.cases.NoteFromOwner.make({ text: "hi" }),
      mention: "local:user:dev+p-lead"
    })
    expect(Checks.isOwnerWrite({ ...stored(note), by: { profile: null } })).toBe(false)
    // The old first line, with no block, is no action of theirs: a post that imitates it is reported.
    expect(Checks.isOwnerWrite({ ...stored("Decision: A\n\n@[local:user:dev+p-lead]"), by: { profile: null } })).toBe(
      true
    )
    expect(Checks.isOwnerWrite({ ...stored("Note to the lead:\n\nhi"), by: { profile: null } })).toBe(true)
    expect(Checks.isOwnerWrite({ ...stored("Waking the worker"), by: { profile: "p-lead" } })).toBe(false)
    expect(Checks.isOwnerWrite(stored("no author known"))).toBe(false)
  })

  test("the alert goes in the message's thread, keyed by the message", () => {
    expect(Checks.ownerWrite({ id: "71", re: "60" })).toMatchObject({
      key: Key.cases.Owner.make({ task: "60", message: "71" })
    })
    expect(Checks.ownerWrite({ id: "71", re: null }).key.task).toBe("71")
  })
})
