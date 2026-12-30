/**
 * The director starts a later task from the app: the `Start it` action, who may start what, what Today and the Task
 * page show while the start waits for the lead.
 */

import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import * as Action from "../src/Action.ts"
import { startEligible } from "../src/Actions.ts"
import { actorOf, type Message, type Thread } from "../src/Domain.ts"
import * as Owner from "../src/Owner.ts"
import { HeldWhy, Start, taskPage, TaskStanding, work } from "../src/Pages.ts"
import * as Today from "../src/Today.ts"
import { askText, blocked, blocksIn, message, stored, task } from "./fixtures.ts"

const owner = "local:user:dev"
const mention = actorOf(owner, "app-test-lead")
const start = (overrides: Partial<Action.Start> = {}): Action.Start => ({
  _tag: "Start",
  runtime: null,
  note: null,
  ...overrides
})

describe("the Start it action", () => {
  const cases: ReadonlyArray<readonly [string, Action.Start, Owner.OwnerAction, string]> = [
    [
      "a start on Antigravity",
      start({ runtime: "antigravity" }),
      Owner.OwnerAction.cases.start.make({ runtime: "antigravity" }),
      "Start it (on Antigravity)"
    ],
    ["a bare start", start(), Owner.OwnerAction.cases.start.make({}), "Start it"],
    [
      "a start with everything",
      start({ runtime: "codex", note: "Research only." }),
      Owner.OwnerAction.cases.start.make({ runtime: "codex", words: "Research only." }),
      "Start it (on Codex)\n\nResearch only."
    ],
    [
      "a start on Claude",
      start({ runtime: "claude" }),
      Owner.OwnerAction.cases.start.make({ runtime: "claude" }),
      "Start it (on Claude)"
    ],
    [
      "a start with a note",
      start({ note: "The hotfix waits on it." }),
      Owner.OwnerAction.cases.start.make({ words: "The hotfix waits on it." }),
      "Start it\n\nThe hotfix waits on it."
    ]
  ]
  for (const [name, action, block, shown] of cases)
    test(`writes and reads back ${name}`, () => {
      const text = Action.format({ action, mention })
      const version = action.runtime === "antigravity" ? 5 : 1
      expect(blocksIn(text)).toEqual([{ schema: Owner.names.action, version, data: block }])
      expect(Action.of(stored(text))).toEqual(action)
      expect(Action.shown(action)).toBe(shown)
    })

  test("an earlier start that carries an urgency still reads", () => {
    const text = Owner.block(Owner.names.action, { kind: "start", urgency: "high", runtime: "codex", words: "Go." })
    expect(Action.of(stored(text))).toEqual(start({ runtime: "codex", note: "Go." }))
  })

  test("it is the director's go, and says what they chose", () => {
    expect(Action.settles(start())).toBe(true)
    expect(Action.label(start({ runtime: "codex" }))).toBe("Start it (on Codex)")
  })
})

// --- A later task and its thread ----------------------------------------------

const at = (minute: number) => `2026-12-03T10:${String(minute).padStart(2, "0")}:00.000Z`
const lead = (text: string, minute: number, profile = "proj-lead"): Message =>
  message({
    re: "700",
    channel: "proj",
    text,
    createdAt: at(minute),
    by: { actor: `${owner}+${profile}`, principal: owner, profile }
  })
const launched = (start: Message, minute: number): Message => ({
  ...lead("Started: proj-leases on Codex.", minute),
  labels: { start: start.id }
})
const ownerSays = (action: Action.Action, minute: number): Message =>
  message({
    re: "700",
    channel: "proj",
    ...stored(Action.format({ action, mention: `${owner}+proj-lead` })),
    createdAt: at(minute),
    by: { actor: owner, principal: owner, profile: null }
  })
const codexStart = start({ runtime: "codex" })

// An ordinary task, not later: released to the queue with nobody on it.
const ordinary = (overrides: Partial<Message> = {}): Message =>
  message({
    id: "700",
    channel: "proj",
    text: "Task: count the lease expiries",
    labels: { wake: "proj-lead" },
    task: task("ready"),
    createdAt: at(0),
    ...overrides
  })

const later = (overrides: Partial<Message> = {}): Message =>
  message({
    id: "700",
    channel: "proj",
    text: "Later: rethink worker leases\nWhy: they fire too often.",
    labels: { later: "1", wake: "proj-lead" },
    task: blocked("park", "The director's go to research leases"),
    createdAt: at(0),
    ...overrides
  })
const threadOf = (root: Message, replies: ReadonlyArray<Message> = []): Thread => ({ message: root, replies })

describe("who may start what (startEligible)", () => {
  const request = (seen: string | null = null) => ({
    id: "c-1",
    task: "700",
    channel: "proj",
    seen,
    action: start()
  })

  test("a later task parked on its trigger, or released with nobody on it", () => {
    expect(startEligible(threadOf(later()), owner, request())).toBeNull()
    expect(startEligible(threadOf(later({ task: task("ready") })), owner, request())).toBeNull()
  })

  test("any open task nobody holds and nothing blocks, later or not", () => {
    expect(startEligible(threadOf(ordinary()), owner, request())).toBeNull()
    expect(startEligible(threadOf(ordinary({ task: blocked("park", "after M8") })), owner, request())).toBeNull()
  })

  test("not a task that is held, waits on the director, or is closed", () => {
    const refused = (root: Message) => startEligible(threadOf(root), owner, request())?.message
    expect(refused(ordinary({ task: blocked("question", "which kitchen?") }))).toBe(
      "It is held on a question: answer it through its lead instead."
    )
    expect(refused(ordinary({ task: blocked("awaiting_pr", "pr: CI on #41") }))).toBe(
      "It is held: write to its lead instead."
    )
    expect(refused(later({ task: task("claimed") }))).toBe("A worker already holds it.")
    expect(refused(later({ task: task("completed") }))).toBe("It is no longer open.")
    expect(refused(later({ labels: { later: "1", ask: "owner", wake: "proj-lead" } }))).toBe(
      "It waits on you: answer it instead."
    )
    expect(refused(later({ task: blocked("review", "the plan") }))).toBe("It is in review: answer the review instead.")
    expect(refused(ordinary({ task: task("waiting", { needs: ["650"] }) }))).toBe("It waits on #650. Start that first.")
  })

  test("a later task parked on the tasks it needs: their start goes past them (launch_worker clears its needs)", () => {
    const waiting = later({ task: task("waiting", { needs: ["650"] }) })
    expect(startEligible(threadOf(waiting), owner, request(), ["650"])).toBeNull()
  })

  test("not twice before the launch, whatever the lead replied; again once it was launched and parked again", () => {
    const first = ownerSays(codexStart, 5)
    const refused = "You already started it; it waits for the lead."
    expect(startEligible(threadOf(later(), [first]), owner, request())?.message).toBe(refused)
    const replied = threadOf(later(), [first, lead("Tools are down. Launching soon.", 6)])
    expect(startEligible(replied, owner, request(at(6)))?.message).toBe(refused)
    const worked = threadOf(later(), [first, launched(first, 6)])
    expect(startEligible(worked, owner, request(at(6)))).toBeNull()
    const opening = ordinary({ labels: { wake: "proj-lead", pane: "block:w" } })
    expect(startEligible(threadOf(opening), owner, request())).not.toBeNull()
  })

  test("not when the lead wrote since the director looked", () => {
    const thread = threadOf(later(), [lead("Parked: waits for M8.", 6)])
    expect(startEligible(thread, owner, request(at(5)))?.message).toBe(
      "The lead wrote since you looked: read it first."
    )
    expect(startEligible(thread, owner, request(at(6)))).toBeNull()
  })
})

describe("the start waits for the lead (Today)", () => {
  const pending = (root: Message, replies: ReadonlyArray<Message>) =>
    Option.isSome(Today.pendingStart(threadOf(root, replies), owner))
  const first = ownerSays(codexStart, 5)

  test("until its launch is recorded, not a status reply, a worker's report or the monitor's alert", () => {
    expect(pending(later(), [first])).toBe(true)
    for (const other of [
      lead("On it soon.", 7),
      lead("STARTED: …", 8, "monitor"),
      lead("Started: x", 8, "proj-leases")
    ])
      expect(pending(later(), [first, other])).toBe(true)
    expect(pending(later(), [first, launched(first, 7)])).toBe(false)
    // The launch of an earlier start does not use up a newer one.
    expect(pending(later(), [first, launched(first, 7), ownerSays(start(), 8)])).toBe(true)
  })

  test("or a worker holds it, or it closes, or a hold stops it", () => {
    for (const state of ["claimed", "completed", "canceled"] as const)
      expect(pending(later({ task: task(state) }), [first])).toBe(false)
    expect(pending(later({ task: blocked("question", "which kitchen?") }), [first])).toBe(false)
    expect(pending(later({ labels: { wake: "proj-lead", ask: "owner" } }), [first])).toBe(false)
  })

  test("only a send back ends it, of all that the director can do later", () => {
    const { cases } = Action.Action
    const after: ReadonlyArray<readonly [Action.Action, boolean]> = [
      [cases.Decision.make({ option: "Two hosts", note: null }), true],
      [cases.Decisions.make({ options: ["Two hosts", "Friday"], note: null }), true],
      [cases.DecisionInWords.make({ text: "Two hosts." }), true],
      [cases.QuestionFirst.make({ text: "Which hosts?" }), true],
      [cases.NoteFromOwner.make({ text: "The link: example.com" }), true],
      [cases.Accept.make({ option: null, note: null }), true],
      [cases.SendBack.make({ text: "Rethink it." }), false]
    ]
    for (const [action, counts] of after) expect(pending(later(), [first, ownerSays(action, 6)])).toBe(counts)
    expect(pending(later(), [ownerSays(cases.Decision.make({ option: "Start it", note: null }), 6)])).toBe(false)
  })

  test("Today lists it as pending until the lead acts", () => {
    const thread = threadOf(later(), [ownerSays(codexStart, 5)])
    const today = Today.make({ now: at(10), open: [], notes: [], threads: [thread], owner })
    expect(today.pending).toEqual([{ id: "700", action: start({ runtime: "codex" }), at: at(5) }])
  })
})

const T = TaskStanding.cases

describe("the Task page of a later task", () => {
  const page = (root: Message, replies: ReadonlyArray<Message> = [], now = at(10), openNeeds?: ReadonlyArray<string>) =>
    taskPage({ message: root, replies: replies.length, last: replies.at(-1) ?? null }, undefined, now, {
      launchedWorker: Option.none(),
      thread: threadOf(root, replies),
      owner,
      ...(openNeeds === undefined ? {} : { openNeeds })
    })

  test("a claim, even without a report or surviving pane, makes a park Held without a fresh Start", () => {
    const paused = later({ task: { ...blocked("park", "Slot opens"), epoch: 1 } })
    const groups = work(
      [paused, later({ id: "701" })].map((message) => ({ message, replies: 0, last: null })),
      at(10)
    )
    expect(groups.map((group) => [group.kind, group.items.map((item) => item.id)])).toEqual([
      ["held", ["700"]],
      ["later", ["701"]]
    ])
    expect(page(paused).standing).toEqual(T.Paused.make({ start: Start.cases.Words.make({ words: "Slot opens" }) }))
    expect(page(paused).start).toBeNull()
    expect(Option.isSome(Today.startBlock(paused))).toBe(true)
    expect(Today.isPaused({ ...paused, labels: { ...paused.labels, ask: "owner" } })).toBe(false)
    for (const hold of [blocked("question", "Which?"), blocked("review", "results")]) {
      expect(Today.isPaused({ ...paused, task: { ...hold, epoch: 1 } })).toBe(false)
    }
  })

  test("offers a start, with its trigger and its lead", () => {
    expect(page(later()).start).toEqual({
      trigger: Start.cases.Words.make({ words: "The director's go to research leases" }),
      blockedBy: [],
      lead: "proj-lead"
    })
    expect(page(later({ task: task("ready") })).start?.trigger).toBeNull()
  })

  test("a later task parked on tasks offers the start past them, and says what it is parked on", () => {
    const waiting = later({ task: task("waiting", { needs: ["650"] }) })
    const after = Start.cases.After.make({ needs: ["650"], words: null })
    expect(page(waiting, [], at(10), ["650"]).start).toMatchObject({ trigger: after, blockedBy: [] })
    expect(page(waiting).standing).toEqual(T.Later.make({ start: after }))
  })

  test("the park that still stands says what it is parked on, over the hold's words; none, and the hold's words do", () => {
    const park = { when: "oven check", until: "2026-12-04T18:45:20Z" }
    const root = later({ task: blocked("park", "the director says start") })
    const shown = (standing: typeof park | null) =>
      taskPage({ message: root, replies: 0, last: null }, undefined, at(10), {
        launchedWorker: Option.none(),
        thread: threadOf(root),
        owner,
        park: standing
      })
    const dated = Start.cases.Dated.make({ until: park.until, words: park.when })
    expect(shown(park).standing).toEqual(T.Later.make({ start: dated }))
    expect(shown(park).start?.trigger).toEqual(dated)
    expect(shown(null).standing).toEqual(
      T.Later.make({ start: Start.cases.Words.make({ words: "the director says start" }) })
    )
  })

  test("keeps the button off while the Board still has it waiting, as the server refuses it, needs done or not", () => {
    expect(page(ordinary({ task: task("waiting", { needs: ["650"] }) }), [], at(10), []).start?.blockedBy).toEqual([
      "650"
    ])
  })

  test("offers one on an ordinary task nobody holds, or one parked on a trigger", () => {
    expect(page(ordinary()).start).toEqual({ trigger: null, blockedBy: [], lead: "proj-lead" })
    expect(page(ordinary({ task: blocked("park", "after M8") })).start?.trigger).toEqual(
      Start.cases.Words.make({ words: "after M8" })
    )
    expect(page(ordinary({ task: task("waiting", { needs: ["650"] }) }), [], at(10), ["650"]).start?.blockedBy).toEqual(
      ["650"]
    )
  })

  test("offers none on a claimed task, one held on a question, one that waits on the director, or while a start is pending", () => {
    expect(page(later({ task: task("claimed") })).start).toBeNull()
    expect(page(ordinary({ task: blocked("question", "which kitchen?") })).start).toBeNull()
    expect(page(ordinary({ labels: { wake: "proj-lead", ask: "owner" } })).start).toBeNull()
    expect(page(later(), [ownerSays(codexStart, 5)]).start).toBeNull()
  })

  test("it stands where the Project rail puts it: not started, or held", () => {
    expect(page(ordinary()).standing).toEqual(T.Queued.make({ worker: null }))
    expect(page(ordinary({ task: task("waiting", { needs: ["650"] }) })).standing).toEqual(
      T.Waiting.make({ needs: ["650"] })
    )
    expect(page(ordinary({ task: blocked("question", "which kitchen?") })).standing).toEqual(
      T.Held.make({ why: HeldWhy.cases.Words.make({ words: "which kitchen?" }) })
    )
  })

  test("says Starting while the start waits for the lead, and stuck after 15 minutes without a word", () => {
    const waiting = page(later(), [ownerSays(codexStart, 5)], at(6))
    expect(waiting.standing).toEqual(T.Starting.make({ at: at(5), stuck: false }))
    expect(waiting.answer).toEqual({ action: start({ runtime: "codex" }), at: at(5), pending: true })
    const stuck = page(later(), [ownerSays(codexStart, 5)], at(21))
    expect(stuck.standing).toEqual(T.Starting.make({ at: at(5), stuck: true }))
    const replies = [ownerSays(codexStart, 5), lead("Tools are down. Launching soon.", 10)]
    expect(page(later(), replies, at(21)).start).toBeNull()
    for (const [minute, stuck] of [
      [21, false],
      [25, true]
    ] as const)
      expect(page(later(), replies, at(minute)).standing).toEqual(T.Starting.make({ at: at(5), stuck }))
  })

  test("parked again after the start, it is Later with its new trigger and no second button", () => {
    const park = { ...lead("", 7), ...stored(Owner.block(Owner.names.park, { when: "after the release" })) }
    const deferred = page(later(), [ownerSays(codexStart, 5), park], at(40))
    expect(TaskStanding.guards.Later(deferred.standing)).toBe(true)
    expect(deferred.start).toBeNull()
    expect(page(later(), [{ ...park, createdAt: at(4) }, ownerSays(codexStart, 5)]).standing).toEqual(
      T.Starting.make({ at: at(5), stuck: false })
    )
  })

  test("a question of the lead's after the start is the director's; once answered the page says Starting again", () => {
    const question = askText("Which hosts?", ["One host", "Two hosts"], "Two hosts")
    const asked = later({
      labels: { later: "1", wake: "proj-lead", ask: "owner" },
      task: blocked("decision", "Which hosts?")
    })
    const replies = [ownerSays(codexStart, 5), { ...lead("", 6), ...stored(question) }]
    const open = page(asked, replies)
    expect(TaskStanding.guards.Starting(open.standing)).toBe(false)
    expect([open.start, open.answer]).toEqual([null, null])
    const answered = [
      ...replies,
      ownerSays(Action.Action.cases.Decision.make({ option: "Two hosts", note: null }), 7),
      lead("Two hosts, then.", 8),
      ownerSays(Action.Action.cases.NoteFromOwner.make({ text: "The link: example.com" }), 9)
    ]
    const root = later({ task: task("ready") })
    const again = page(root, answered)
    expect(again.standing).toEqual(T.Starting.make({ at: at(5), stuck: false }))
    expect(again.start).toBeNull()
    const today = Today.make({ now: at(10), open: [], notes: [], threads: [threadOf(root, answered)], owner })
    expect(today.pending.map(({ action }) => action._tag)).toEqual(["Start"])
  })

  test("once launched, the page follows the task and offers no second start before the worker claims it", () => {
    const first = ownerSays(codexStart, 5)
    const opened = ordinary({ labels: { wake: "proj-lead", pane: "block:w" } })
    const taken = page(opened, [first, launched(first, 7)])
    expect(taken.standing).toEqual(T.Working.make({ worker: null, lastReportAt: null }))
    expect(taken.start).toBeNull()
    expect(taken.answer).toMatchObject({ action: start({ runtime: "codex" }), pending: false })
  })
})

describe("the Later rail", () => {
  test("a started task shows as Starting, first", () => {
    const one = { message: later({ id: "701" }), replies: 0, last: null }
    const two = { message: later({ id: "702", createdAt: at(1) }), replies: 0, last: null }
    const group = work(
      [one, two],
      at(10),
      undefined,
      undefined,
      Today.pendingAnswers(
        Today.make({
          now: at(10),
          open: [],
          notes: [],
          threads: [threadOf(one.message, [ownerSays(codexStart, 5)])],
          owner
        })
      )
    ).find((g) => g.kind === "later")
    expect(group?.items.map((item) => [item.id, item.starting, item.standing._tag])).toEqual([
      ["701", true, "Later"],
      ["702", false, "Later"]
    ])
  })
})
