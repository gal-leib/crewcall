/**
 * Each Board step's input Schema (LeadSteps.ts, WorkerSteps.ts): one per step the MCP server will serve, each a plain
 * JSON Schema object with a description on it and on each of its own fields, which decodes what an agent would give
 * and refuses what the step would.
 */
import { describe, expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { Tool } from "effect/ai"
import { LeadInputs } from "../src/LeadSteps.ts"
import { WorkerProfile } from "../src/StepInputs.ts"
import { WorkerInputs } from "../src/WorkerSteps.ts"

const steps = { ...LeadInputs, ...WorkerInputs }

// Decoded, not `Schema.is`: an optional field decodes to an Option.
const fits = (schema: Schema.Codec<unknown, unknown>, input: unknown) =>
  Option.isSome(Schema.decodeUnknownOption(schema)(input))

const option = (name: string) => ({ name, happens: "it happens", cost: "it costs" })
const question = {
  question: "Which way?",
  why: "It is their call",
  options: [option("A"), option("B")],
  recommend: { option: "A", because: "it is simpler" },
  know: [],
  dontKnow: []
}

describe("step inputs", () => {
  test("every step of the design has its input, by its tool's name", () => {
    expect(Object.keys(LeadInputs).sort()).toEqual(
      [
        "accept",
        "answered",
        "ask_owner",
        "note_show",
        "note_write",
        "park",
        "wait_on_prs",
        "launch_worker",
        "resume_worker",
        "close_worker",
        "make_checkout",
        "withdraw"
      ].sort()
    )
    expect(Object.keys(WorkerInputs).sort()).toEqual(
      ["ask_lead", "claim", "fail", "make_checkout", "reply", "submit", "task", "track_pr"].sort()
    )
  })

  for (const [name, schema] of Object.entries(steps))
    test(`${name}: a described plain object, each of its fields described`, () => {
      const json = Tool.getJsonSchema(Tool.make(name, { parameters: schema })) as {
        readonly type?: string
        readonly description?: string
        readonly properties?: Record<string, { readonly description?: string }>
      }
      expect(json.type).toBe("object")
      // A rule across fields stays out of it: not every client takes a combinator at the top.
      for (const combinator of ["anyOf", "oneOf", "allOf", "not"]) expect(json).not.toHaveProperty(combinator)
      expect(json.description ?? "").not.toBe("")
      for (const [field, property] of Object.entries(json.properties ?? {}))
        expect([field, property.description ?? ""]).not.toEqual([field, ""])
    })

  test("ask_owner takes each owner block, and refuses one that does not fit", () => {
    const ask = LeadInputs.ask_owner
    expect(fits(ask, { task: "12", data: question })).toBe(true)
    expect(fits(ask, { task: "12", data: { about: "Two things", questions: [question] } })).toBe(true)
    expect(fits(ask, { task: "12", data: { verdict: "It works" } })).toBe(true)
    expect(fits(ask, { decision: "Pick a name", part_of: "12", data: question })).toBe(true)
    expect(fits(ask, { decision: "Pick a name", data: question })).toBe(false)
    expect(fits(ask, { task: "12", data: { ...question, options: [option("A")] } })).toBe(false)
    expect(fits(ask, { task: "#12", data: question })).toBe(false)
    expect(fits(ask, { task: "012", data: question })).toBe(false)
    expect(fits(ask, { task: "12", decision: "Pick a name", part_of: "none", data: question })).toBe(false)
    expect(fits(ask, { task: "12", part_of: "40", data: question })).toBe(false)
    expect(fits(ask, { data: question })).toBe(false)
    expect(fits(ask, { decision: "  ", part_of: "none", data: question })).toBe(false)
  })

  test("launch_worker takes a worker's profile, never a lead's", () => {
    const start = LeadInputs.launch_worker
    expect(Tool.getJsonSchema(Tool.make("launch_worker", { parameters: start }))).toMatchObject({
      properties: { profile: { maxLength: 32 } }
    })
    expect(
      fits(start, { task: "12", part_of: "none", level: "hard", profile: "proj-lease-research", runtime: "codex" })
    ).toBe(true)
    expect(fits(start, { task: "12", part_of: "none", level: "hard", profile: "proj-lead" })).toBe(false)
    expect(fits(start, { task: "12", part_of: "none", level: "hard", profile: "Proj" })).toBe(false)
    expect(fits(start, { task: "12", part_of: "none", level: "hard", profile: "proj-x", runtime: "gpt" })).toBe(false)
    // Required, so that a lead always judges how hard the work is.
    expect(fits(start, { task: "12", part_of: "none", profile: "proj-x" })).toBe(false)
    // Required, so that a lead always says which request it serves.
    expect(fits(start, { task: "12", level: "hard", profile: "proj-x" })).toBe(false)
  })

  test("park takes a time in either form, or tasks, not both", () => {
    const park = LeadInputs.park
    expect(fits(park, { task: "12", when: "step 2 lands", until: "2026-12-04 18:45 UTC" })).toBe(true)
    expect(fits(park, { task: "12", when: "step 2 lands", after: ["#4", "5"] })).toBe(true)
    expect(fits(park, { task: "12", when: "step 2 lands", until: "tomorrow" })).toBe(false)
    expect(fits(park, { task: "12", when: "x", until: "2026-12-04T18:45Z", after: ["4"] })).toBe(false)
    expect(fits(park, { task: "12", when: "x", after: [] })).toBe(false)
    expect(fits(park, { task: "12", when: "x", after: ["abc"] })).toBe(false)
    expect(fits(park, { task: "12", when: "x".repeat(111) })).toBe(false)
  })

  test("the worker's steps refuse blank words and malformed IDs", () => {
    expect(fits(WorkerInputs.submit, { round: "3", seen: "41", check: "the tests", reply: "40" })).toBe(true)
    expect(fits(WorkerInputs.submit, { round: "3", seen: "41", check: "the tests", result: "PR #3, green" })).toBe(true)
    expect(fits(WorkerInputs.submit, { round: "3", seen: "41", check: "the tests" })).toBe(false)
    expect(
      fits(WorkerInputs.submit, { round: "3", seen: "41", check: "the tests", result: "PR #3", reply: "40" })
    ).toBe(false)
    expect(fits(WorkerInputs.submit, { round: " ", seen: "41", check: "the tests", reply: "40" })).toBe(false)
    expect(fits(WorkerInputs.submit, { round: " 3", seen: "41", check: "the tests", reply: "40" })).toBe(false)
    expect(fits(WorkerInputs.ask_lead, { round: "3", seen: "41", question: "Which?", recommendation: "A" })).toBe(true)
    expect(fits(WorkerInputs.submit, { round: "3", check: "the tests", reply: "40" })).toBe(false)
    expect(fits(WorkerInputs.ask_lead, { round: "3", seen: "#41", question: "Which?", recommendation: "A" })).toBe(
      false
    )
    expect(fits(WorkerInputs.reply, { text: "" })).toBe(false)
    expect(fits(WorkerInputs.track_pr, { pr: "acme/orchestration#37" })).toBe(true)
    expect(fits(WorkerInputs.track_pr, { pr: "acme/orchestration#0" })).toBe(false)
    expect(fits(WorkerInputs.track_pr, { pr: "https://github.com/acme/orchestration/pull/37" })).toBe(false)
    expect(fits(WorkerInputs.claim, {})).toBe(true)
  })

  // launch_worker's and launch's check are one Schema: a name one took and the other refused would let a start release
  // its task and then fail to launch its worker.
  const workers: ReadonlyArray<readonly [string, boolean]> = [
    ["proj-lease-research", true],
    ["p2p-sync", true],
    ["orchestration-retry-top-three", true],
    ["a2-b3", true],
    ["proj-v2", true],
    [`proj-${"x".repeat(27)}`, true], // 32
    [`proj-${"x".repeat(28)}`, false], // 33
    ["demo-17", false],
    ["proj-leases-4254", false],
    ["proj", false],
    ["proj--leases", false],
    ["proj-leases-", false],
    ["-proj-leases", false],
    ["2fa-leases", false], // the Board takes no profile with a digit first
    ["Proj-leases", false],
    ["proj_leases-x", false],
    ["proj/x-leases", false]
  ]

  test("a worker's profile: <project>-<slug>, 32 characters at most, no task number, not a lead's", () => {
    for (const [worker, takes] of workers) expect([worker, Schema.is(WorkerProfile)(worker)]).toEqual([worker, takes])
    expect(Schema.is(WorkerProfile)("proj-lead")).toBe(false)
    expect(Schema.is(WorkerProfile)("orchestration-lead")).toBe(false)
  })
})
