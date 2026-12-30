import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import type { Message } from "../src/Domain.ts"
import * as Latest from "../src/Latest.ts"
import { message } from "./fixtures.ts"

const owner = "local:user:dev"
const by = (profile: string | null) => ({ actor: owner, principal: owner, profile })
const root = message({ id: "10", labels: { wake: "recipes-lead" } })
const post = (id: string, profile: string | null, deleted = false): Message =>
  message({ id, re: "10", by: by(profile), deleted })
const thread = (...replies: ReadonlyArray<Message>) => ({ message: root, replies })
const ids = (found: Option.Option<Message>) => Option.map(found, (m) => m.id)

describe("Latest.newer", () => {
  const worker = Latest.instructsWorker(root, owner)

  test("a lead post after the one read supersedes it", () => {
    const t = thread(post("11", "recipes-lead"), post("12", "recipes-fix"), post("13", "recipes-lead"))
    expect(ids(Latest.newer(t, "12", worker))).toEqual(Option.some("13"))
  })

  test("The director's post counts; the worker's own, the follower's and a deleted one do not", () => {
    const t = thread(post("11", null), post("12", "recipes-fix"), post("13", "github"), post("14", null, true))
    expect(ids(Latest.newer(t, "10", worker))).toEqual(Option.some("11"))
    expect(Latest.newer(t, "11", worker)).toEqual(Option.none())
  })

  test("another lead's post does not instruct this task's worker", () => {
    expect(Latest.newer(thread(post("11", "other-lead")), "10", worker)).toEqual(Option.none())
  })

  test("ids compare as numbers, not text", () => {
    expect(ids(Latest.newer(thread(post("100", "recipes-lead")), "99", worker))).toEqual(Option.some("100"))
  })

  test("only the director instructs the lead", () => {
    const t = thread(post("11", null), post("12", "recipes-lead"))
    const lead = Latest.instructsLead(owner)
    expect(ids(Latest.newer(t, "10", lead))).toEqual(Option.some("11"))
    expect(Latest.newer(t, "11", lead)).toEqual(Option.none())
  })
})
