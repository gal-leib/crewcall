/**
 * An answer of the director's belongs to the ask it answered. A task can be put to them more than once (a review per stage):
 * their accept of an earlier ask must not stand in for a later one, which they never answered.
 *
 * The story, on sample data: the lead puts stage 1 to the director, they accept, the lead takes it, the worker goes on, the
 * lead puts stage 2 to them. While stage 2 is open, and after the lead closes it without an answer of theirs.
 */

import { describe, expect, test } from "bun:test"
import { checkValue } from "@vercel/board/schemas"
import { Option } from "effect"
import * as Action from "../src/Action.ts"
import type { Message, Thread, ThreadSummary } from "../src/Domain.ts"
import * as Owner from "../src/Owner.ts"
import * as Pages from "../src/Pages.ts"
import * as Today from "../src/Today.ts"
import {
  askText,
  blocked,
  message,
  openAsk,
  ownerReply,
  ownersReply,
  stored,
  task,
  thread,
  withReplies
} from "./fixtures.ts"

const owner = "local:user:dev"
const now = "2026-12-01T12:00:00.000Z"
const lead = "recipes-lead"
const accepted = Action.Action.cases.Accept.make({ option: null, note: null })

// The director's action as the app writes it: their words, the owner-action@1 block the Board reads, the lead's mention.
const fromOwner = (action: Action.Action, createdAt: string): Message => ({
  ...ownersReply(action, createdAt),
  re: "7"
})
const noteFromOwner = (text: string, createdAt: string) =>
  fromOwner(Action.Action.cases.NoteFromOwner.make({ text }), createdAt)
const fromLead = (text: string, createdAt: string): Message => message({ re: "7", ...stored(text), createdAt })
// The lead's replies that close an ask, as `answered` and `withdraw` write them (ask-closure@1).
const Closure = Owner.AskClosure.cases
const review = (verdict: string, createdAt: string): Message => {
  const data = { verdict }
  return message({
    re: "7",
    text: Owner.block("owner-review", data, 2),
    blocks: [{ schema: "owner-review", version: 2, data }],
    createdAt
  })
}

const stage1 = [
  review("Stage 1 is done. Accept, and stage 2 is next.", "2026-12-01T08:00:00.000Z"),
  fromOwner(Action.Action.cases.Accept.make({ option: null, note: null }), "2026-12-01T08:05:00.000Z"),
  fromLead("Stage 1 accepted; the worker goes on to stage 2.", "2026-12-01T08:06:00.000Z")
]
const stage2 = review("Stage 2 is the last. On accept: merge.", "2026-12-01T09:00:00.000Z")

const root = (summary: ThreadSummary) => summary.message
const whole = (summary: ThreadSummary, replies: ReadonlyArray<Message>): Thread => ({
  message: root(summary),
  replies: [...replies]
})
const summaryOf = (labels: Record<string, string>, state: ReturnType<typeof task>, replies: ReadonlyArray<Message>) => {
  const summary = thread({ id: "7", labels, task: state, text: "Task: sample stages" })
  return { ...summary, replies: replies.length, last: replies.at(-1) ?? null }
}

describe("an answer belongs to the ask it answered", () => {
  // Stage 2 waits on the director. Today has it right (the newer verdict puts the ask back); the Task page does not.
  const replies = [...stage1, stage2]
  const open = summaryOf({ ask: "owner", wake: lead }, blocked("review", "stage 2"), replies)

  test("Today lists stage 2 as waiting on the director, with its verdict", () => {
    const today = Today.make({ now, open: [open], notes: [], threads: [whole(open, replies)], owner })
    expect(
      today.asks.map((ask) => [ask.id, ask.waitingOn, Option.getOrNull(Today.verdictIn(ask.body))?.verdict])
    ).toEqual([["7", "owner", "Stage 2 is the last. On accept: merge."]])
  })

  test("the Task page does not show their stage 1 accept as their answer to stage 2", () => {
    const ask = Today.needsOwner([open])[0]
    const page = Pages.taskPage(open, ask, now, { launchedWorker: Option.none(), thread: whole(open, replies), owner })
    expect(page.waitingOn).toBe("owner")
    // Today: { outcome: "You accepted it.", at: 08:05, pending: false } is drawn as "Your answer" above the verdict.
    expect(page.answer).toBeNull()
  })

  test("a note answers an ask only when it came after the lead's question", () => {
    const early = noteFromOwner("Keep stage 2 small", "2026-12-01T08:30:00.000Z")
    expect(Today.noteOn(whole(open, [...stage1, early, stage2]), owner)).toBeNull()
    expect(Today.noteOn(whole(open, [...stage1, early]), owner)?.text).toBe("Keep stage 2 small")
    // An ask put by label alone has no question to date a note against: no note answers it.
    expect(Today.noteOn(whole(open, [early]), owner)).toBeNull()
  })
})

describe("their answer to the ask as it stands", () => {
  const taken = summaryOf({ wake: lead }, task("ready"), stage1)

  test("an answer the lead took stays their answer while no newer ask follows it", () => {
    const thread = whole(taken, stage1)
    expect(Today.answerOf(thread, owner)?.action).toEqual({ _tag: "Accept", option: null, note: null })
    expect(Pages.taskPage(taken, undefined, now, { launchedWorker: Option.none(), thread, owner }).answer).toEqual({
      action: accepted,
      at: "2026-12-01T08:05:00.000Z",
      pending: false
    })
    expect(Today.make({ now, open: [taken], notes: [], threads: [thread], owner }).pending).toEqual([])
  })

  // The lead put ask=owner back by hand, with no question or verdict: only the Board's events tell (the label came
  // off after their answer, and is on again).
  const again = summaryOf({ ask: "owner", wake: lead }, blocked("review", "stage 2"), stage1)
  const thread = whole(again, stage1)
  const off = (createdAt: string) => ({ cursor: "1", type: "labels.changed", createdAt, payload: { unset: ["ask"] } })
  const events = [
    { cursor: "0", type: "labels.changed", createdAt: "2026-12-01T08:00:01.000Z", payload: {} },
    off("2026-12-01T08:06:01.000Z"),
    { cursor: "2", type: "labels.changed", createdAt: "2026-12-01T09:00:00.000Z", payload: {} }
  ]

  test("ask=owner put on again after their answer, with no question, is a new ask", () => {
    const times = Today.askTimes(events, again.message)
    expect(times).toEqual({ reasked: "2026-12-01T08:06:01.000Z", unasked: null })
    expect(Today.answerOf(thread, owner, times)).toBeNull()
    // Without the events the old accept still reads as their answer, waiting for the lead: the ask hid from their list.
    expect(Today.make({ now, open: [again], notes: [], threads: [thread], owner }).asks).toEqual([])
    const today = Today.make({
      now,
      open: [again],
      notes: [],
      threads: [thread],
      owner,
      times: new Map([["7", { waitingSince: null, completedAt: null, ...times }]])
    })
    expect(today.asks.map((ask) => ask.id)).toEqual(["7"])
    expect(today.pending).toEqual([])
    const ask = Today.needsOwner([again])[0]
    expect(Pages.taskPage(again, ask, now, { launchedWorker: Option.none(), thread, owner, events }).answer).toBeNull()
  })

  test("ask times: with the label off, the newest ask began after the time before the last it came off", () => {
    const root = taken.message
    expect(Today.askTimes(events, root)).toEqual({ reasked: null, unasked: "2026-12-01T08:06:01.000Z" })
    const twice = [...events, off("2026-12-01T10:00:00.000Z")]
    expect(Today.askTimes(twice, root)).toEqual({
      reasked: "2026-12-01T08:06:01.000Z",
      unasked: "2026-12-01T10:00:00.000Z"
    })
    // Closed again by hand: their stage 1 accept is not the answer to what was asked after it.
    const times = { waitingSince: null, completedAt: null, ...Today.askTimes(twice, root) }
    expect(Today.answerOf(whole(taken, stage1), owner, times)).toBeNull()
  })
})

describe("how a lead closed an ask: the ask-closure@1 block of its reply", () => {
  test("their answer at the terminal is kept whole, quoted, then what the lead did", () => {
    const words = "Proceed.\n\nOnly after approval."
    expect(Owner.prose(Today.closureReply(Closure.terminal.make({ words }), "Waiting for the approval."))).toBe(
      "Answered at the terminal:\n\n> Proceed.\n>\n> Only after approval.\n\nWaiting for the approval."
    )
  })

  test("the block the Board checks takes each closure", () => {
    const schema = Owner.definitions.find((d) => d.name === "ask-closure")?.schema ?? {}
    for (const closure of [
      Closure.terminal.make({ words: "a" }),
      Closure.note.make({ note: "12" }),
      Closure.withdrawn.make({ why: "b" })
    ])
      expect(checkValue(schema, closure)).toBeNull()
    expect(checkValue(schema, { kind: "note" })).not.toBeNull()
    expect(checkValue(schema, { kind: "terminal", words: "a", extra: 1 })).not.toBeNull()
  })
})

describe("reading answers from the thread", () => {
  const question = askText("Which kitchens first?", ["Small ones", "All"])

  const fromLead = (text: string, createdAt: string): Message => message({ ...stored(text), createdAt })

  const ask = (id: string, reason = "Which kitchens first?") => openAsk(id, reason)

  const make = (open: ReadonlyArray<ThreadSummary>, threads: ReadonlyArray<Thread>) =>
    Today.make({ now, open, notes: [], threads, owner })

  test("a question before deciding leaves the ask on the list, before and after the lead answers", () => {
    const initial = ask("1")
    const open = make([initial], [withReplies(initial, [fromLead(question, "2026-12-01T10:00:00.000Z")])])
    const first = open.asks[0]?.body
    expect(first && Option.getOrNull(Today.askedIn(first))?.questions[0]?.options.map((o) => o.name)).toEqual([
      "Small ones",
      "All"
    ])
    const a = ask("5")
    const asked = [
      fromLead(question, "2026-12-01T10:00:00.000Z"),
      ownersReply(Action.Action.cases.QuestionFirst.make({ text: "Why small?" }), "2026-12-01T11:00:00.000Z")
    ]
    const waiting = make([a], [withReplies(a, asked)])
    expect(waiting.asks.map((x) => x.id)).toEqual(["5"])
    expect(waiting.pending).toEqual([])

    const answered = make(
      [a],
      [withReplies(a, [...asked, fromLead("Because the bill is smaller.", "2026-12-01T11:10:00.000Z")])]
    )
    expect(answered.asks.map((x) => x.id)).toEqual(["5"])
    expect(answered.pending).toEqual([])
  })

  test("replies from the director that are no action, and actions by a profile, do not count", () => {
    const a = ask("6")
    const replies = [
      ownerReply("accepted. main is pushed.", "2026-12-01T11:00:00.000Z"),
      message({ text: "Decision: All", createdAt: "2026-12-01T11:01:00.000Z" })
    ]
    const today = make([a], [withReplies(a, replies)])
    expect(today.asks.map((x) => x.id)).toEqual(["6"])
    expect(today.pending).toEqual([])
  })
})

describe("history from Board events", () => {
  const now = "2026-12-03T12:00:00.000Z"

  const question = (options: ReadonlyArray<string>) => askText("Which first?", options)

  const fromProfile = (profile: string, text: string, createdAt: string): Message =>
    message({ ...stored(text), createdAt, by: { actor: `${owner}+${profile}`, principal: owner, profile } })

  const askedOf = (ask: Today.Ask | undefined) => (ask === undefined ? null : Option.getOrNull(Today.askedIn(ask.body)))

  const make = (
    open: ReadonlyArray<ThreadSummary>,
    threads: ReadonlyArray<Thread>,
    extra: Partial<Parameters<typeof Today.make>[0]> = {}
  ) => Today.make({ now, open, notes: [], threads, owner, ...extra })

  const ask = (id: string, labels: Record<string, string> = { ask: "owner", wake: "recipes-lead" }) =>
    openAsk(id, "Which first?", labels)

  describe("an answer the lead never acts on stays listed", () => {
    test("an answer older than a day still waits for the lead", () => {
      const a = ask("200")
      const replies = [
        fromProfile("recipes-lead", question(["A", "B"]), "2026-12-01T09:00:00.000Z"),
        ownersReply(Action.Action.cases.Decision.make({ option: "A", note: null }), "2026-12-01T10:00:00.000Z")
      ]
      const today = make([a], [withReplies(a, replies)])
      expect(today.asks).toEqual([])
      expect(today.pending).toMatchObject([{ id: "200" }])
    })
  })

  describe("one rule for who the lead is", () => {
    test("with no wake label, <channel>-lead's new question brings the ask back", () => {
      const a = ask("201", { ask: "owner" })
      const replies = [
        fromProfile("recipes-lead", question(["A", "B"]), "2026-12-03T09:00:00.000Z"),
        ownersReply(Action.Action.cases.Decision.make({ option: "A", note: null }), "2026-12-03T10:00:00.000Z"),
        fromProfile("recipes-lead", question(["C", "D"]), "2026-12-03T10:30:00.000Z")
      ]
      const today = make([a], [withReplies(a, replies)])
      expect(today.asks.map((x) => x.id)).toEqual(["201"])
      expect(today.asks[0]?.lead).toBe("recipes-lead")
      expect(askedOf(today.asks[0])?.questions[0]?.options.map((o) => o.name)).toEqual(["C", "D"])
    })

    test("a worker's question in the thread is not the lead's", () => {
      const a = ask("202", { ask: "owner" })
      const replies = [
        fromProfile("recipes-lead", question(["A", "B"]), "2026-12-03T09:00:00.000Z"),
        fromProfile("some-worker", question(["X", "Y"]), "2026-12-03T09:30:00.000Z")
      ]
      expect(askedOf(make([a], [withReplies(a, replies)]).asks[0])?.questions[0]?.options.map((o) => o.name)).toEqual([
        "A",
        "B"
      ])
    })

    test("a review the lead has not labelled for the director does not keep their answer pending", () => {
      const leadsReview = thread({
        id: "203",
        labels: { wake: "recipes-lead" },
        task: blocked("review", "the design"),
        text: "Task: design"
      })
      const replies = [ownersReply(accepted, "2026-12-03T10:00:00.000Z")]
      const today = make([leadsReview], [withReplies(leadsReview, replies)])
      expect(today.pending).toEqual([])
      expect(Today.waitsOnOwner(leadsReview.message)).toBe(false)
    })
  })

  describe("a lead's acknowledgement does not reopen a decided ask", () => {
    const a = ask("206")
    const answeredReplies = [
      fromProfile("recipes-lead", question(["A", "B"]), "2026-12-03T09:00:00.000Z"),
      ownersReply(Action.Action.cases.Decision.make({ option: "A", note: null }), "2026-12-03T10:00:00.000Z")
    ]

    test("an ack before the label change keeps it off the director's list, pending", () => {
      const acked = [
        ...answeredReplies,
        fromProfile("recipes-lead", "Got it, starting on A.", "2026-12-03T10:01:00.000Z")
      ]
      const today = make([a], [withReplies(a, acked)])
      expect(today.asks).toEqual([])
      expect(today.pending).toMatchObject([{ id: "206" }])
    })
  })
})
