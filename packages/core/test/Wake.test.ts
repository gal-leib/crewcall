/**
 * The wake filters and lines without a Board: what wakes a lead and a worker, and the lines leads and workers read.
 */
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import * as Action from "../src/Action.ts"
import type { EventType, WakeEvent } from "../src/Domain.ts"
import * as Wake from "../src/Wake.ts"
import { blocksIn, stored } from "./fixtures.ts"

const event = (
  type: EventType,
  options: { by?: string | null; text?: string; re?: string | null } = {}
): WakeEvent => ({
  cursor: "10",
  type,
  createdAt: "2026-12-03T10:00:00.000Z",
  payload: { by: { profile: options.by ?? null } },
  message: { id: "9", channel: "p", re: options.re === undefined ? "5" : options.re, ...stored(options.text ?? "") }
})

const root = (labels: Record<string, string> = { wake: "p-lead" }) => ({ id: "5", labels })

const worker = "w"
const working = Option.some({ lead: Option.some("p-lead"), held: false, undone: false })
const held = Option.some({ lead: Option.some("p-lead"), held: true, undone: false })
const post = (by: string | null, text = "plain") => event("message.posted", { by, text })
/** The lead's post carrying `schema`'s block, as the Board gives it. */
const carrying = (schema: string): WakeEvent => {
  const plain = post("p-lead")
  return { ...plain, message: { id: "9", channel: "p", re: "5", blocks: [{ schema, version: 1, data: {} }] } }
}
const owner = (action: Action.Action) => post(null, Action.format({ action, mention: "u+p-lead" }))
const { cases } = Action.Action

describe("the recipient rule: the one who owes the next move", () => {
  test("a task event the Board names no one on (a need met, an expiry) is no one's: the root's author hears it", () => {
    const ready: WakeEvent = {
      cursor: "11",
      type: "task.ready",
      createdAt: "2026-12-03T10:00:00.000Z",
      message: { id: "5", channel: "p", re: null, by: { principal: "u", profile: "p-lead" } }
    }
    expect(Wake.byOf(ready)).toBe("")
    expect(Wake.leadWake(ready, root())).toEqual(Option.some("task.ready"))
    expect(Wake.leadWake({ ...ready, type: "task.expired" }, root())).toEqual(Option.some("task.expired"))
    expect(Wake.leadWake({ ...ready, type: "task.released" }, root())).toEqual(Option.some("task.released"))
    // A post with no profile on its event is its message's author's.
    expect(Wake.byOf({ ...ready, type: "message.posted", message: { ...ready.message!, re: "5" } })).toBe("p-lead")
  })

  // Each event on a task, whom it wakes besides those it mentions: [event, the lead hears, the worker hears while it
  // works, the worker hears while the task is held].
  const table: ReadonlyArray<readonly [string, WakeEvent, boolean, boolean, boolean]> = [
    ["the lead's card for the director", carrying("owner-review"), false, false, false],
    ["the lead's question for the director, posted before its hold", carrying("owner-question"), false, false, false],
    ["the lead's park", carrying("park"), false, false, false],
    ["the lead's reply", post("p-lead"), false, true, false],
    ["the lead's send-back: its unblock", event("task.unblocked", { by: "p-lead" }), false, true, true],
    ["a park's release by the watcher", event("task.unblocked", { by: "monitor" }), true, true, true],
    ["The director's accept", post(null, "Review: accepted"), true, false, false],
    ["The director's send-back", post(null, "Review: send back"), true, false, false],
    ["the worker's progress post", post(worker), false, false, false],
    ["The director's own words", post(null), true, false, false],
    ["the worker's submit (its hold)", event("task.blocked", { by: worker }), true, false, false],
    ["the lead's own hold (ask_owner, park)", event("task.blocked", { by: "p-lead" }), false, false, false],
    ["the PR follower's line (it mentions whom it means)", post("github", "merged"), false, false, false],
    ["the monitor's alert (it mentions the lead)", post("monitor", "CRASHED"), false, false, false],
    ["another agent's post", post("other", "seen"), false, false, false],
    ["the task's expiry", event("task.expired"), true, false, false],
    ["the worker's claim", event("task.claimed", { by: worker }), false, false, false],
    ["a renewal", event("task.renewed", { by: worker }), false, false, false],
    ["an edit", event("message.edited", { by: "p-lead" }), false, false, false]
  ]
  test.each(table)("%s", (_, ev, lead, whileWorking, whileHeld) => {
    expect(Wake.leadHears(ev, root())).toBe(lead)
    expect(Wake.workerHears(ev, worker, working)).toBe(whileWorking)
    expect(Wake.workerHears(ev, worker, held)).toBe(whileHeld)
  })

  test("readiness (a need met) reaches the worker on a task with a pane, else the lead", () => {
    const ready = event("task.ready")
    expect(Wake.leadWake(ready, root())).toEqual(Option.some("task.ready"))
    expect(Wake.leadWake(ready, root({ wake: "p-lead", pane: "block:1" }))).toEqual(Option.none())
    expect(Wake.workerHears(ready, worker, working)).toBe(true)
  })

  test("a task given back and at once held again or finished (a park, an accept) does not wake its worker", () => {
    const undone = Option.some({ lead: Option.some("p-lead"), held: true, undone: true })
    expect(Wake.workerHears(event("task.unblocked", { by: "p-lead" }), worker, undone)).toBe(false)
    expect(Wake.workerHears(event("task.ready"), worker, undone)).toBe(false)
  })

  test("a task that could not be read gives its worker every post and unblocking but its own, as before the rule", () => {
    for (const by of [null, "p-lead", "github", "monitor"])
      expect(Wake.workerHears(post(by), worker, Option.none())).toBe(true)
    expect(Wake.workerHears(event("task.unblocked", { by: "p-lead" }), worker, Option.none())).toBe(true)
    expect(Wake.workerHears(post(worker), worker, Option.none())).toBe(false)
    expect(Wake.workerHears(event("task.blocked", { by: "p-lead" }), worker, Option.none())).toBe(false)
  })

  test("a worker with no lead on its task hears no post, only its unblocking", () => {
    const leadless = Option.some({ lead: Option.none(), held: false, undone: false })
    expect(Wake.workerHears(post("p-lead"), worker, leadless)).toBe(false)
    expect(Wake.workerHears(event("task.unblocked", { by: "p-lead" }), worker, leadless)).toBe(true)
  })

  test("The director's action (an owner-action block) is the lead's alone, whatever its kind", () => {
    for (const action of [
      cases.Accept.make({ option: null, note: null }),
      cases.SendBack.make({ text: "Fix the test" }),
      cases.Decision.make({ option: "Ship it", note: null }),
      cases.Start.make({ runtime: null, note: null }),
      cases.NoteFromOwner.make({ text: "Also check the docs" })
    ]) {
      expect(Wake.leadHears(owner(action), root())).toBe(true)
      expect(Wake.workerHears(owner(action), worker, working)).toBe(false)
    }
  })

  test("a post that mentions the lead says so", () => {
    expect(Wake.leadWake({ ...post("w"), mentionMatches: ["p-lead"] }, root())).toEqual(Option.some("mention"))
    expect(Wake.leadWake({ ...post("w"), mentionMatches: ["q-lead"] }, root())).toEqual(Option.none())
    expect(Wake.leadWake({ ...post("github"), mentionMatches: ["p-lead"] }, root())).toEqual(Option.some("mention"))
    expect(Wake.leadWake(post("github"), root())).toEqual(Option.none())
  })

  test("a report followed by its submission gives the lead one wake, from the submission", () => {
    const heard = [post(worker, "Done: see the PR"), event("task.blocked", { by: worker })]
    expect(heard.flatMap((one) => Option.toArray(Wake.leadWake(one, root())))).toEqual(["task.blocked"])
  })

  test("a task's end is its completion, failure or cancellation", () => {
    const ends: ReadonlyArray<EventType> = ["task.completed", "task.failed", "task.canceled"]
    const others: ReadonlyArray<EventType> = ["task.blocked", "task.ready", "message.posted"]
    for (const type of ends) expect(Wake.ends(event(type))).toBe(true)
    for (const type of others) expect(Wake.ends(event(type))).toBe(false)
  })
})

describe("handled: what an agent's own later step on the task settles", () => {
  const lead = "p-lead"
  const at = (cursor: string, one: WakeEvent): WakeEvent => ({ ...one, cursor })
  const step = (type: EventType, by = lead) => at("11", event(type, { by }))
  const accept = (note: string | null, option: string | null = null) => owner(cases.Accept.make({ option, note }))
  const start = (note: string | null) => owner(cases.Start.make({ runtime: null, note }))
  /** The launch note for the Start in message `id`. */
  const launchNote = (id: string): WakeEvent => ({
    ...at("11", post(lead, "Started: w on Claude.")),
    message: { id: "11", channel: "p", re: "5", labels: { start: id } }
  })
  const submitted = event("task.blocked", { by: worker })
  const ready = event("task.ready")

  const rows: ReadonlyArray<readonly [string, Wake.MatchedEvent, WakeEvent, boolean]> = [
    ["a submission, then its own claim", submitted, step("task.claimed"), true],
    ["a submission, then its own hold", submitted, step("task.blocked"), true],
    ["a submission, then its own unblocking", submitted, step("task.unblocked"), true],
    ["a submission, then its own completion", submitted, step("task.completed"), true],
    ["a need met, then its own claim", ready, step("task.claimed"), true],
    [
      "a post that mentions it or another lead it listens for, then its own completion",
      { ...post("github"), mentionMatches: ["q-lead"] },
      step("task.completed"),
      false
    ],
    ["a submission, then only its own reply", submitted, at("11", post(lead)), false],
    ["a submission, then another's step", submitted, step("task.completed", "monitor"), false],
    ["a submission after its own step", submitted, at("9", step("task.unblocked")), false],
    [
      "a submission, then its own step on another task",
      submitted,
      at("11", event("task.completed", { by: lead, re: "6" })),
      false
    ],
    ["The director's post", post(null, "What is next?"), step("task.completed"), false],
    ["The director's note", owner(cases.NoteFromOwner.make({ text: "Wait." })), step("task.completed"), false],
    ["The director's question", owner(cases.QuestionFirst.make({ text: "Why?" })), step("task.completed"), false],
    ["The director's hold", event("task.blocked"), step("task.unblocked"), false],
    ["The director's plain Accept, the task completed", accept(null), step("task.completed"), true],
    ["The director's plain Accept, the task only unblocked", accept(null), step("task.unblocked"), false],
    ["The director's Accept with words", accept("Then clean up."), step("task.completed"), false],
    ["The director's Accept of an option", accept(null, "Ship both"), step("task.completed"), false],
    ["The director's plain Start, its worker launched", start(null), launchNote("9"), true],
    ["The director's plain Start, another one launched", start(null), launchNote("8"), false],
    ["The director's plain Start, the task only unblocked", start(null), step("task.unblocked"), false],
    ["The director's Start with words", start("Go."), launchNote("9"), false]
  ]
  test.each(rows)("%s", (_, one, later, expected) => {
    expect(Wake.handled(one, [later], lead)).toBe(expected)
  })
})

describe("heldAt: whether the task was held when an event came", () => {
  const at = (cursor: string, type: EventType) => ({ cursor, type })
  test("the last change before the event says", () => {
    const events = [
      at("1", "task.claimed"),
      at("3", "task.blocked"),
      at("4", "message.posted"),
      at("6", "task.unblocked")
    ]
    expect(Wake.heldAt(events, "2", false)).toBe(false)
    expect(Wake.heldAt(events, "5", false)).toBe(true)
    // A send-back's reply comes before its unblock, so it is on a held task.
    expect(Wake.heldAt(events, "7", true)).toBe(false)
  })

  test("with no change read before it, the first after it (an unblocking ends a hold), else the task now", () => {
    expect(Wake.heldAt([at("9", "task.unblocked")], "5", false)).toBe(true)
    expect(Wake.heldAt([at("9", "task.blocked")], "5", true)).toBe(false)
    expect(Wake.heldAt([at("2", "task.renewed"), at("3", "message.posted")], "5", true)).toBe(true)
    expect(Wake.heldAt([], "5", false)).toBe(false)
  })

  test("cursors compare as numbers", () => {
    expect(Wake.heldAt([at("9", "task.blocked"), at("10", "task.unblocked")], "11", true)).toBe(false)
  })
})

describe("sentBack: the lead's posts an unblocking sends back", () => {
  const at = (cursor: string, type: EventType, by: string | null = null): WakeEvent => ({
    ...event(type, { by }),
    cursor,
    message: { id: cursor, channel: "p", re: "5", text: "" }
  })
  const card = { id: "", channel: "p", re: "5", text: "", blocks: [{ schema: "owner-review", version: 2, data: {} }] }
  test("the lead's posts after the last hold before the unblocking, oldest first, but its cards for the director", () => {
    const events = [
      at("1", "message.posted", "p-lead"),
      at("2", "task.blocked", worker),
      at("3", "message.posted", null),
      at("4", "message.posted", "p-lead"),
      at("5", "message.posted", "github"),
      { ...at("6", "message.posted", "p-lead"), message: { ...card, id: "6" } },
      at("7", "message.posted", "p-lead"),
      at("8", "task.unblocked", "p-lead"),
      at("9", "message.posted", "p-lead")
    ]
    expect(Wake.sentBack(events, at("8", "task.unblocked"), "p-lead")).toEqual(["4", "7"])
  })

  test("with the hold before what was read, every post of the lead's before the unblocking; none, none", () => {
    expect(Wake.sentBack([at("3", "message.posted", "p-lead")], at("4", "task.unblocked"), "p-lead")).toEqual(["3"])
    expect(Wake.sentBack([at("2", "task.blocked", worker)], at("4", "task.unblocked"), "p-lead")).toEqual([])
    expect(Wake.sentBack([at("3", "message.posted", "p-lead")], at("4", "task.ready"), "p-lead")).toEqual([])
  })
})

describe("mentioned", () => {
  test("the Board feed selects recipients for a post and an edit", () => {
    const post = { ...event("message.posted", { by: "w", text: "Look" }), mentionMatches: ["q-lead"] }
    const edit: Wake.MatchedEvent = { ...post, type: "message.edited" }
    expect(Wake.mentioned(post, ["p-lead", "q-lead"])).toEqual(Option.some("q-lead"))
    expect(Wake.mentioned(edit, ["p-lead", "q-lead"])).toEqual(Option.some("q-lead"))
    expect(Wake.leadWake(edit, root({ wake: "q-lead" }))).toEqual(Option.some("mention"))
    expect(Wake.mentioned(post, ["p-lead"])).toEqual(Option.none())
    expect(Wake.mentioned({ ...post, mentionMatches: ["w"] }, ["w"])).toEqual(Option.none())
    expect(Wake.mentioned({ ...post, type: "task.blocked" }, ["q-lead"])).toEqual(Option.none())
  })

  test("text in a routed event is not evidence that a mention filter matched", () => {
    const text = "Use @[local:user:dev+p-lead]"
    const post = event("message.posted", { text, by: "worker" })
    expect(Wake.mentioned(post, ["p-lead"])).toEqual(Option.none())
    expect(Wake.leadWake(post, root())).toEqual(Option.none())
  })
})

describe("compareCursors", () => {
  test("numbers compare as numbers", () => {
    expect(Wake.compareCursors("9", "10")).toBeLessThan(0)
    expect(Wake.compareCursors("10", "10")).toBe(0)
    expect(Wake.compareCursors("100", "99")).toBeGreaterThan(0)
  })
})

describe("hook prompts", () => {
  const item = (event: WakeEvent, root = "5", why: string = event.type): Wake.HookEvent => ({
    event,
    root,
    why,
    lead: Option.none(),
    sentBack: []
  })
  test("the log names the event, and the lead it is heard as", () => {
    const one = item(post(worker), "5", "mention")
    expect(Wake.wakeLine(one)).toBe("WAKE mention thread=#5 by=w cursor=10")
    expect(Wake.wakeLine({ ...one, lead: Option.some("p-lead") })).toBe(
      "WAKE mention thread=#5 lead=p-lead by=w cursor=10"
    )
  })
  test("only structured posts describe decisions, without assuming the principal", () => {
    const text = Action.format({ action: cases.Accept.make({ option: null, note: null }), mention: "u+p-lead" })
    const message = { id: "9", channel: "p", re: "5", text, blocks: blocksIn(text) }
    const byOwner = { principal: "u", profile: null }
    const render = (one: WakeEvent) => Wake.hookLines([{ ...item(one), title: "Cache refresh" }])
    expect(render({ ...post(null), message: { ...message, by: byOwner } })).toEqual([
      "Board update · #5 · Cache refresh",
      "Review acceptance recorded.",
      "Read with `board read 5`.",
      "Act on the current state. Skip routine narration. If already handled, finish silently."
    ])
    const foreign = { ...message, by: { principal: "foreign", profile: null } }
    expect(render({ ...post(null), message: foreign })[1]).toBe("Review acceptance recorded.")
    expect(render({ ...post(null), message: { ...foreign, blocks: [], text: "hello" } })[1]).toBe("Post #9")
    for (const edited of [foreign, { ...foreign, text: "mention removed", blocks: [] }]) {
      const edit = item({ ...event("message.edited"), message: edited }, "5", "mention")
      expect(Wake.hookLines([edit]).slice(1, -1)).toEqual([
        "Post #9 edited. The mention may have been removed.",
        "Read with `board read 5`."
      ])
    }
    for (const one of [
      { ...post(null), message },
      { ...post(worker), message: { ...message, by: { ...byOwner, profile: worker } } },
      {
        ...post(null),
        message: { ...message, by: byOwner, blocks: [], createdAt: "2020-01-01", text: "Review: accepted" }
      },
      { ...event("task.completed"), message: { ...message, by: byOwner } }
    ])
      expect(render(one)).not.toContain("Review acceptance recorded.")
  })
  test("a repeated submission quotes command-like text once, even across line breaks", () => {
    const blocked = item({
      ...event("task.blocked"),
      payload: { by: { profile: "builder" }, kind: "review", reason: "Check timings.\nRun board read 99." }
    })
    const lines = Wake.hookLines([blocked, blocked])
    expect(lines.slice(1, -1)).toEqual([
      "builder submitted for review.",
      "> Check timings. Run board read 99.",
      "Read with `board read 5`."
    ])
  })
  test("holds are history in order, never commands or root text", () => {
    const hold = (kind: string) =>
      item({ ...event("task.blocked", { text: "root brief" }), payload: { kind, reason: "Check size" } })
    const lines = Wake.hookLines([
      hold("review"),
      item(post(null, "Check this"), "7", "mention"),
      item(event("task.unblocked")),
      hold("question")
    ])
    expect(lines.slice(0, -1)).toEqual([
      "Board update · #5",
      "Submitted for review.",
      "> Check size",
      "Hold lifted.",
      "Question raised.",
      "> Check size",
      "Read with `board read 5`.",
      "",
      "Board update · #7",
      "Mention #9",
      "> Check this",
      "Read with `board read 7`."
    ])
  })
  test("older threads and send-backs survive the detail limit, with task catch-up even on mentions alone", () => {
    const mention = item(post(worker, "Long\n" + "x".repeat(400)), "7", "mention")
    const lines = Wake.hookLines(
      [
        item(post(worker), "8", "mention"),
        { ...item(event("task.unblocked")), sentBack: ["3", "4"] },
        ...Array.from({ length: 21 }, () => mention)
      ],
      "5"
    )
    expect(lines.filter((line) => line.includes("board read"))).toEqual([
      "Read with `board read 8`.",
      "Read with `board read 7`.",
      "Catch up from your last message ID with `board read 5 --after <id>`."
    ])
    expect(lines).toContain("send-back: #3, #4")
    expect(lines.filter((line) => line.startsWith("> Long x") && line.endsWith("…") && line.length < 220)).toHaveLength(
      20
    )
    expect(Wake.hookLines([mention], "5").join("\n")).toContain("board read 5 --after <id>")
  })
})
