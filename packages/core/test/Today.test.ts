import { beforeEach, describe, expect, test } from "bun:test"
import { Option, Schema } from "effect"
import * as Action from "../src/Action.ts"
import { blockedOf, Hold, holdOfBlocked, Message, type Thread, type ThreadSummary } from "../src/Domain.ts"
import * as Owner from "../src/Owner.ts"
import * as StateNote from "../src/StateNote.ts"
import * as Today from "../src/Today.ts"
import {
  askText,
  blocked,
  completedAsk,
  hold as heldBy,
  message,
  noteText,
  openAsk,
  ownerReply,
  ownersReply,
  stored,
  task,
  thread,
  withReplies
} from "./fixtures.ts"

const now = "2026-12-02T12:00:00.000Z"

describe("needsOwner", () => {
  test("lists open ask=owner tasks as the director's decisions", () => {
    const asks = Today.needsOwner([
      thread({
        id: "1",
        text: "Task: pick the first kitchen\nmore detail",
        labels: { ask: "owner", wake: "recipes-lead" },
        task: blocked("decision", "Kitchens: 3 options, recommend acme")
      })
    ])
    expect(asks).toEqual([
      {
        id: "1",
        channel: "recipes",
        title: "Pick the first kitchen",
        reason: "Kitchens: 3 options, recommend acme",
        body: Today.AskBody.cases.Unread.make({}),
        waitingOn: "owner",
        state: "blocked",
        lead: "recipes-lead",
        request: Option.none(),
        replies: 0,
        since: "2026-12-01T10:00:00.000Z",
        responseVersion: Option.none(),
        pictures: [],
        prs: [],
        word: Option.none(),
        lastActivityAt: "2026-12-01T10:00:00.000Z",
        links: []
      }
    ])
  })

  test("a review the lead passed on with ask=owner is the director's review", () => {
    const [ask] = Today.needsOwner([thread({ labels: { ask: "owner" }, task: blocked("review", "the PR body") })])
    expect(ask && Today.askKind(ask.body)).toBe("review")
    expect(ask).toMatchObject({ waitingOn: "owner" })
  })

  test("a review awaiting approval without ask=owner waits on the lead", () => {
    const [ask] = Today.needsOwner([thread({ task: blocked("review", "milestone 1") })])
    expect(ask && Today.askKind(ask.body)).toBe("review")
    expect(ask).toMatchObject({ waitingOn: "lead", reason: "milestone 1" })
  })

  test("an ask=owner task that is not blocked still needs the director", () => {
    const [ask] = Today.needsOwner([thread({ labels: { ask: "owner" }, task: task("ready") })])
    expect(ask && Today.askKind(ask.body)).toBe("decision")
    expect(ask).toMatchObject({ waitingOn: "owner", state: "ready", reason: null })
  })

  test("leaves out finished tasks, questions for the lead, later tasks and plain work", () => {
    const asks = Today.needsOwner([
      thread({ labels: { ask: "owner" }, task: task("completed") }),
      thread({ labels: { ask: "owner" }, task: task("canceled") }),
      thread({ labels: { ask: "owner" }, task: task("failed") }),
      thread({ labels: { later: "1" }, task: blocked("park", "when #64 merges") }),
      thread({ task: blocked("question", "which kitchen?") }),
      thread({ task: task("claimed") }),
      thread({ labels: { ask: "lead" }, task: task("ready") })
    ])
    expect(asks).toEqual([])
  })

  test("leaves out deleted threads and messages that are not tasks", () => {
    const deleted = thread({ labels: { ask: "owner" }, task: task("ready") })
    const asks = Today.needsOwner([
      { ...deleted, message: { ...deleted.message, deleted: true } },
      { message: message({ labels: { ask: "owner" } }), replies: 0, last: null }
    ])
    expect(asks).toEqual([])
  })

  test("The director's items come first, each group by oldest activity", () => {
    const asks = Today.needsOwner([
      thread({ id: "lead-old", task: blocked("review", "a"), createdAt: "2026-11-01T00:00:00Z" }),
      thread({
        id: "owner-new",
        labels: { ask: "owner" },
        task: task("ready"),
        createdAt: "2026-11-01T00:00:00Z",
        lastAt: "2026-12-02T00:00:00Z"
      }),
      thread({ id: "owner-old", labels: { ask: "owner" }, task: task("ready"), createdAt: "2026-11-20T00:00:00Z" })
    ])
    expect(asks.map((ask) => ask.id)).toEqual(["owner-old", "owner-new", "lead-old"])
  })

  test("uses the latest reply as the last activity", () => {
    const [ask] = Today.needsOwner([
      thread({ labels: { ask: "owner" }, task: task("ready"), lastAt: "2026-12-02T09:00:00.000Z", replies: 4 })
    ])
    expect(ask).toMatchObject({ lastActivityAt: "2026-12-02T09:00:00.000Z", replies: 4 })
  })
})

describe("a task's hold: decoded once from the Board's block, apart from its words", () => {
  // A root as the Board sends it, its task held by `block`, decoded as `Board` decodes it.
  const fromBoard = (block: { readonly kind: string | null; readonly reason: string } | null) => {
    const sent = Schema.encodeSync(Message)(message({ task: task(block === null ? "claimed" : "blocked") }))
    return Schema.decodeUnknownSync(Message)({ ...sent, task: { ...sent.task, blocked: block } }).task?.blocked ?? null
  }
  const hold = (reason: string, kind: string) => fromBoard({ kind, reason })

  test("the kind says it, and the reason is only the words", () => {
    expect(hold("Review: which day works?", "decision")).toEqual({
      _tag: "Decision",
      words: "Review: which day works?"
    })
    expect(hold("the PR", "review")).toEqual({ _tag: "Review", words: "the PR" })
    expect(hold("Trigger: should I wait?", "question")).toEqual({ _tag: "Question", words: "Trigger: should I wait?" })
    expect(hold("the KB job lands", "park")).toEqual({ _tag: "Park", words: "the KB job lands" })
    expect(hold("the root was edited", "edited")).toEqual({
      _tag: "Other",
      kind: "edited",
      words: "the root was edited"
    })
  })

  test("a submission or a park by kind is listed or parked by it", () => {
    const submitted = thread({ task: blocked("review", "the PR") })
    expect(Today.needsOwner([submitted])).toMatchObject([
      { body: Today.AskBody.cases.Submission.make({}), waitingOn: "lead", reason: "the PR" }
    ])
    expect(Today.isParked(message({ task: blocked("park", "the KB job lands") }))).toBe(true)
  })

  test("a later task held with no purpose (no kind, or edited) is parked; held on a question, it is not", () => {
    const later = (kind: string | null) =>
      message({ labels: { later: "1" }, task: task("blocked", { blocked: heldBy(kind, "after the KB job") }) })
    expect(Today.isParked(later(null))).toBe(true)
    expect(Today.isParked(later("edited"))).toBe(true)
    expect(Today.isParked(later("question"))).toBe(false)
    expect(Today.isParked(message({ task: blocked("edited", "after the KB job") }))).toBe(false)
    // The director can start it, as they can a park; a question waits on its lead.
    expect(Today.startBlock(later("edited"))).toEqual(Option.none())
    expect(Today.startBlock(later("question"))).toEqual(
      Option.some(Today.StartBlock.cases.Held.make({ question: true }))
    )
  })

  test("a hold of a kind it does not know, an old one's too, keeps its kind and all its words", () => {
    for (const kind of ["awaiting_approval", "needs_input", "awaiting_pr"])
      expect(hold("trigger: CI", kind)).toEqual({ _tag: "Other", kind, words: "trigger: CI" })
    expect(fromBoard(null)).toBeNull()
  })

  test("the kind is the purpose: written as the purpose's kind with the words alone, and read back", () => {
    const decision = Hold.cases.Decision.make({ words: "Review: which day works?" })
    expect(blockedOf(decision)).toEqual({ kind: "decision", reason: "Review: which day works?" })
    expect(blockedOf(Hold.cases.Park.make({ words: "the KB job lands" }))).toEqual({
      kind: "park",
      reason: "the KB job lands"
    })
    for (const held of [
      decision,
      Hold.cases.Review.make({ words: "review: the PR" }),
      Hold.cases.Park.make({ words: "the KB job lands" }),
      Hold.cases.Question.make({ words: "Trigger: should I wait for #812?" }),
      Hold.cases.Other.make({ kind: "edited", words: "the root was edited" }),
      Hold.cases.Other.make({ kind: null, words: "held" })
    ])
      expect(holdOfBlocked(blockedOf(held))).toEqual(held)
  })

  test("a lead's question that starts Review: is a decision for the director, listed by its words", () => {
    const asked = thread({
      labels: { ask: "owner", wake: "recipes-lead" },
      task: blocked("decision", "Review: which day works?")
    })
    expect(Today.kindOf(asked.message)).toBe("decision")
    expect(Today.needsOwner([asked])).toMatchObject([
      { body: Today.AskBody.cases.Unread.make({}), reason: "Review: which day works?" }
    ])
    const submitted = thread({ labels: { ask: "owner" }, task: blocked("review", "the PR") })
    expect(Today.kindOf(submitted.message)).toBe("review")
  })
})

describe("projects", () => {
  const note = (channel: string, text: string, extra: Partial<Parameters<typeof message>[0]> = {}) =>
    message({ channel, ...stored(text), labels: { state: "current", wake: `${channel}-lead` }, ...extra })

  test("one project per channel with a state=current note, its lead from wake", () => {
    const projects = Today.projects(
      now,
      [note("billing", "Current lead: Errands."), note("errands", "One-off work.")],
      []
    )
    expect(projects.map((p) => [p.channel, p.lead, p.note._tag, p.state])).toEqual([
      ["billing", "billing-lead", "FreeText", "quiet"],
      ["errands", "errands-lead", "FreeText", "quiet"]
    ])
  })

  test("old tabs receive the same state words and new tabs can read them", () => {
    const codec = Schema.Struct({ state: Today.Project.fields.state, also: Today.Project.fields.also })
    const old = Schema.Struct({ state: StateNote.StateWord, also: Schema.NullOr(Schema.Literal("Stuck")) })
    for (const [state, word] of [
      ["waiting", "Waiting on you"],
      ["stuck", "Stuck"],
      ["moving", "Moving"],
      ["quiet", "Quiet"]
    ] as const) {
      const value = codec.make({ state, also: state === "waiting" ? "stuck" : null })
      const wire = old.make({ state: word, also: state === "waiting" ? "Stuck" : null })
      expect(Schema.decodeSync(old)(Schema.encodeSync(codec)(value))).toEqual(wire)
      expect(Schema.decodeSync(codec)(Schema.encodeSync(old)(wire))).toEqual(value)
    }
  })

  test("a project without a wake label or author profile has no lead", () => {
    const root = note("sample", "A note", {
      labels: { state: "current" },
      by: { actor: "local:user:dev", principal: "local:user:dev", profile: null }
    })
    expect(Today.projects(now, [root], [])[0]?.lead).toBeNull()
  })

  test("keeps the newest note when a channel has two", () => {
    const [project] = Today.projects(
      now,
      [
        note("billing", "old", { createdAt: "2026-11-01T00:00:00Z" }),
        note("billing", "new", { createdAt: "2026-11-01T00:00:00Z", editedAt: "2026-12-01T00:00:00Z" })
      ],
      []
    )
    expect(project?.note).toEqual(StateNote.NoteBody.cases.FreeText.make({ text: "new" }))
    expect(project?.noteUpdatedAt).toBe("2026-12-01T00:00:00Z")
  })

  test("falls back to the author's profile when the note has no wake label", () => {
    const [project] = Today.projects(now, [message({ channel: "x", labels: { state: "current" } })], [])
    expect(project?.lead).toBe("recipes-lead")
  })

  test("past three days a note is old: the Board speaks for the project, and its stuck no longer counts", () => {
    const stuck = noteText("Rollout first.", ["A reviewer must approve."])
    const at = (createdAt: string) => Today.projects(now, [note("billing", stuck, { createdAt })], [])[0]
    expect(at("2026-11-29T13:00:00.000Z")).toMatchObject({ state: "stuck", note: { _tag: "Structured" } })
    expect(at("2026-11-29T11:00:00.000Z")).toMatchObject({
      state: "quiet",
      note: { _tag: "Old", direction: "Rollout first.", stuck: ["A reviewer must approve."] }
    })
  })

  test("ignores replies, deleted notes and other labels", () => {
    const projects = Today.projects(
      now,
      [
        note("a", "reply", { re: "5" }),
        note("b", "gone", { deleted: true }),
        message({ channel: "c", labels: { state: "old" } })
      ],
      []
    )
    expect(projects).toEqual([])
  })

  test("a project's state is the Board's: an ask for the director, then what its note says is stuck, then open work", () => {
    const open = [
      thread({ channel: "billing", labels: { ask: "owner" }, task: task("ready") }),
      thread({ channel: "errands", task: blocked("review", "x") }),
      thread({ channel: "z", task: task("claimed") })
    ]
    const projects = Today.projects(
      now,
      [
        note("billing", "free text"),
        note("errands", "free"),
        note("z", noteText("Moving well.")),
        note("y", noteText("Stuck.", ["The menu waits on the printer."])),
        note("x", noteText("Both.", ["A reviewer must approve."]))
      ],
      Today.needsOwner([...open, thread({ channel: "x", labels: { ask: "owner" }, task: task("ready") })]),
      open
    )
    expect(projects.map((p) => [p.channel, p.state, p.also, p.asks])).toEqual([
      ["billing", "waiting", null, 1],
      ["errands", "moving", null, 0],
      ["x", "waiting", "stuck", 1],
      ["y", "stuck", null, 0],
      ["z", "moving", null, 0]
    ])
  })
})

describe("counts and settled asks", () => {
  const note = (channel: string, text: string) =>
    message({ channel, ...stored(text), labels: { state: "current", wake: `${channel}-lead` } })

  test("counts each project's active and parked tasks", () => {
    const open = [
      thread({ channel: "e", task: task("claimed") }),
      thread({ channel: "e", task: task("ready") }),
      thread({ channel: "e", labels: { later: "1" }, task: blocked("park", "wait") }),
      thread({ channel: "other", task: task("claimed") })
    ]
    const [project] = Today.projects(now, [note("e", noteText("Up for review."))], [], open)
    expect(project).toMatchObject({ state: "moving", also: null, active: 2, parked: 1 })
  })

  test("a later task in review or asked of the director counts as active, as the project page shows it", () => {
    const open = [
      thread({ channel: "e", labels: { later: "1" }, task: blocked("review", "the PR") }),
      thread({ channel: "e", labels: { later: "1", ask: "owner" }, task: blocked("park", "when #64 merges") }),
      thread({ channel: "e", labels: { later: "1" }, task: blocked("park", "when #64 merges") })
    ]
    const [project] = Today.projects(now, [note("e", noteText("Up."))], [], open)
    expect(project).toMatchObject({ active: 2, parked: 1 })
  })

  test("a project waits on the director only while an ask of theirs is open in it, whatever its note says", () => {
    const open = [
      thread({ channel: "asked", labels: { ask: "owner" }, task: task("ready") }),
      thread({ channel: "answered", labels: { ask: "owner" }, task: task("completed") }),
      thread({ channel: "answered", task: task("claimed") })
    ]
    const waits = noteText("Waiting on you.")
    const projects = Today.projects(now, [note("asked", waits), note("answered", waits)], Today.needsOwner(open), open)
    expect(projects.map((p) => [p.channel, p.state])).toEqual([
      ["answered", "moving"],
      ["asked", "waiting"]
    ])
    expect(Today.projectCounts(projects)).toEqual({ projects: 2, stuck: 0, waiting: 1 })
  })

  test("an ask the director answered and the lead has not taken still counts as asked", () => {
    const open = [thread({ channel: "e", labels: { ask: "owner" }, task: task("blocked") })]
    const [project] = Today.projects(now, [note("e", noteText("x."))], Today.needsOwner(open), open)
    expect(project).toMatchObject({ state: "waiting" })
  })
})

describe("headlines", () => {
  const p = (channel: string, state: Today.Project["state"], also: Today.Project["also"] = null): Today.Project => ({
    channel,
    lead: null,
    noteId: "1",
    shown: "1@0",
    noteUpdatedAt: "2026-12-02T10:00:00Z",
    note: StateNote.NoteBody.cases.FreeText.make({ text: "x" }),
    state,
    also,
    asks: state === "waiting" ? 1 : 0,
    active: state === "moving" ? 1 : 0,
    ready: [],
    parked: 0
  })
  const asks = (owner: number) =>
    Today.needsOwner(Array.from({ length: owner }, () => thread({ labels: { ask: "owner" }, task: task("ready") })))

  test("the day: the count of asks, then the projects by state word", () => {
    const projects = [p("recipes", "waiting", "stuck"), p("billing", "waiting"), p("errands", "quiet")]
    expect(Today.day(asks(3), projects)).toEqual({
      asks: 3,
      stuck: Today.Subjects.cases.Named.make({ channels: ["recipes"] }),
      moving: null,
      quiet: Today.Subjects.cases.Named.make({ channels: ["errands"] })
    })
  })

  test("an empty day: more than two projects in a state are counted", () => {
    const projects = [p("a", "moving"), p("b", "moving"), p("c", "moving"), p("errands", "quiet")]
    expect(Today.day(asks(0), projects)).toEqual({
      asks: 0,
      stuck: null,
      moving: Today.Subjects.cases.Counted.make({ count: 3 }),
      quiet: Today.Subjects.cases.Named.make({ channels: ["errands"] })
    })
  })

  test("the Projects tab counts stuck and waiting projects", () => {
    const projects = [p("e", "stuck"), p("d", "waiting"), p("o", "waiting"), p("c", "quiet")]
    expect(Today.projectCounts(projects)).toEqual({ projects: 4, stuck: 1, waiting: 2 })
  })
})

describe("reading answers from the thread", () => {
  const owner = "local:user:dev"

  const now = "2026-12-01T12:00:00.000Z"

  const question = askText("Which kitchens first?", ["Small ones", "All"])

  const fromLead = (text: string, createdAt: string): Message => message({ ...stored(text), createdAt })

  const make = (open: ReadonlyArray<ThreadSummary>, threads: ReadonlyArray<Thread>) =>
    Today.make({ now, open, notes: [], threads, owner })

  test("a review's open choice comes from the lead's question", () => {
    const r = thread({
      id: "2",
      labels: { ask: "owner", wake: "recipes-lead" },
      task: blocked("review", "pick the limit")
    })
    const today = make([r], [withReplies(r, [fromLead(question, "2026-12-01T10:00:00.000Z")])])
    const body = today.asks[0]?.body
    expect(body && Today.askKind(body)).toBe("review")
    // No verdict block: the lead's question is the director's choice, and no verdict is made up from the hold's words.
    expect(body !== undefined && Today.AskBody.guards.Choice(body) ? body.choice.question : null).toBe(
      "Which kitchens first?"
    )
  })
})

describe("a review's result, from its thread", () => {
  const day = (hour: number) => `2026-12-02T${String(hour).padStart(2, "0")}:00:00.000Z`
  const png = (id: string) => ({ id, name: `${id}.png`, type: "image/png", size: 10 })
  const worker = { actor: "local:user:dev+worker", principal: "local:user:dev", profile: "worker" }
  const submitted = (hour: number, names: ReadonlyArray<string>) =>
    message({ by: worker, createdAt: day(hour), attachments: names.map(png) })
  const verdict = (hour: number) =>
    message({ ...stored(Owner.block("owner-review", { verdict: "Ready." }, 2)), createdAt: day(hour) })
  const back = (hour: number, text: string) => ownersReply(Action.Action.cases.SendBack.make({ text }), day(hour))
  const root = thread({
    id: "9",
    labels: { ask: "owner", wake: "recipes-lead", pr: "acme/demo#7,acme/demo#8" },
    task: blocked("review", "check it")
  })
  const status = Schema.decodeSync(Owner.PrStatus)({
    pr: "acme/demo#7",
    url: "https://github.com/acme/demo/pull/7",
    title: "Demo",
    word: "Ready",
    tone: "accent",
    state: "open",
    head: "abc1234",
    checks: { state: "success", failing: [] },
    review: { decision: "none", requested: [], unresolved: 0 },
    queue: null,
    merge: "clean",
    quiet: null,
    changed: [],
    at: day(1)
  })
  const askOn = (replies: ReadonlyArray<Message>) => {
    const [ask] = Today.make({
      now,
      owner: "local:user:dev",
      notes: [],
      open: [root],
      threads: [withReplies(root, replies)],
      statuses: new Map([[status.pr, status]])
    }).asks
    if (ask === undefined) throw new Error("no ask")
    return ask
  }

  test("up to two pictures of the newest submission, the PRs read, and no last word when there was none", () => {
    const ask = askOn([submitted(1, ["old"]), submitted(2, ["before", "after", "third"]), verdict(3)])
    expect(ask.pictures.map(({ name }) => name)).toEqual(["before.png", "after.png"])
    expect(ask.prs.map(({ ref }) => ref.key)).toEqual(["acme/demo#7"])
    expect(ask.word).toEqual(Option.none())
  })

  test("after a Send back: its words, the last ones, and no picture from before it", () => {
    const replies = [submitted(1, ["old"]), verdict(2), back(3, "Bigger."), verdict(4), back(5, "Greener."), verdict(6)]
    const ask = askOn(replies)
    expect(ask.word).toEqual(
      Option.some({ action: Action.Action.cases.SendBack.make({ text: "Greener." }), at: day(5), reply: Option.none() })
    )
    expect(ask.pictures).toEqual([])
  })

  test("the last word is their newest answer before the ask, whatever it was and never a start; pictures the lead sent back are not the result", () => {
    const accept = ownersReply(Action.Action.cases.Accept.make({ option: null, note: null }), day(4))
    const wordOn = (replies: ReadonlyArray<Message>) => Option.map(askOn(replies).word, ({ action }) => action._tag)
    expect(wordOn([submitted(1, []), back(3, "Bigger."), accept, submitted(5, []), verdict(6)])).toEqual(
      Option.some("Accept")
    )
    const start = ownersReply(Action.Action.cases.Start.make({ runtime: null, note: null }), day(4))
    expect(wordOn([submitted(1, []), back(3, "Bigger."), start, submitted(5, []), verdict(6)])).toEqual(
      Option.some("SendBack")
    )
    const leads = message({ text: "Redo it.", createdAt: day(2) })
    expect(askOn([submitted(1, ["old"]), leads, submitted(3, []), verdict(4)]).pictures).toEqual([])
  })

  test("their question, with the lead's newest words since: also those that came with a changed ask", () => {
    const question = ownersReply(Action.Action.cases.QuestionFirst.make({ text: "Why green?" }), day(3))
    const says = (hour: number, text: string) => message({ ...stored(text), createdAt: day(hour) })
    const reply = (...replies: ReadonlyArray<Message>) =>
      Option.flatMap(askOn([submitted(1, ["old"]), verdict(2), question, ...replies]).word, ({ reply }) => reply)
    expect(reply()).toEqual(Option.none())
    expect(reply(says(4, "It reads better."))).toEqual(
      Option.some({ text: Option.some("It reads better."), at: day(4) })
    )
    const changed = says(5, `Blue, then.\n\n${Owner.block("owner-review", { verdict: "Ready in blue." }, 2)}`)
    expect(reply(says(4, "It reads better."), changed)).toEqual(
      Option.some({ text: Option.some("Blue, then."), at: day(5) })
    )
    // A bare new ask has no words of its own, and the words before it are not its explanation.
    expect(reply(says(4, "It reads better."), verdict(6))).toEqual(Option.some({ text: Option.none(), at: day(6) }))
  })

  test("a question goes with the ask it was about, not with one put to them after that closed", () => {
    const question = ownersReply(Action.Action.cases.QuestionFirst.make({ text: "Why green?" }), day(3))
    const thread = withReplies(root, [submitted(1, []), verdict(2), question, submitted(5, []), verdict(6)])
    const wordAt = (reasked: string | null) =>
      Today.make({
        now,
        owner: "local:user:dev",
        notes: [],
        open: [root],
        threads: [thread],
        times: new Map([["9", { waitingSince: null, completedAt: null, reasked, unasked: null }]])
      }).asks.map(({ word }) => Option.isSome(word))
    expect(wordAt(null)).toEqual([true])
    expect(wordAt(day(5))).toEqual([false])
  })

  test("two titles in another script are the same only when their letters are", () => {
    expect(Today.plain("Какой цвет?")).toBe(Today.plain("какой ЦВЕТ"))
    expect(Today.plain("Какой цвет?")).not.toBe(Today.plain("Новый сайт"))
  })
})

describe("history from Board events", () => {
  const now = "2026-12-03T12:00:00.000Z"

  const ask = (id: string, labels: Record<string, string> = { ask: "owner", wake: "recipes-lead" }) =>
    openAsk(id, "Which first?", labels)

  test("the last completed tasks, by when the Board says they completed, newest first, five at most", () => {
    const ids = ["1", "2", "3", "4", "5", "6"]
    const times = new Map(
      ids.map((id) => [id, { waitingSince: null, completedAt: `2026-12-03T0${id}:00:00.000Z` }] as const)
    )
    // The first to complete has the newest reply; "7" has no completion the Board dated.
    const settled = [completedAsk("1", now), ...[...ids.slice(1), "7"].map((id) => completedAsk(id))]
    const { completed } = Today.make({ now, open: [], notes: [], settled, times })
    expect(completed.map((item) => item.id)).toEqual(["6", "5", "4", "3", "2"])
  })

  test("an ask waits since it was blocked, not since the task was made", () => {
    const a = ask("213")
    const times = new Map([["213", { waitingSince: "2026-12-03T11:00:00.000Z", completedAt: null }]])
    expect(Today.needsOwner([a], times)[0]?.since).toBe("2026-12-03T11:00:00.000Z")
    expect(Today.needsOwner([a])[0]?.since).toBe(a.message.createdAt)
  })
})

test("Today takes recent results and a line for each task a worker has from the visible summaries", () => {
  const open = Array.from({ length: 6 }, (_, i) =>
    thread({ id: String(i), task: task("claimed", { claim: { actor: "local:user:dev+sample-worker" } }) })
  )
  const today = Today.make({
    now: "2026-12-01T12:00:00.000Z",
    open: [...open, thread({ id: "7", task: task("ready") })],
    notes: [],
    settled: [thread({ id: "8", task: task("completed", { result: "Done." }) })]
  })
  expect(today.assigned.map(({ id }) => id)).toEqual(["5", "4", "3", "2", "1", "0"])
  expect(today.assigned[0]?.worker).toEqual(Option.some("sample-worker"))
  expect(today.completed[0]?.result).toEqual(Option.some("Done."))
})

describe("what is under way", () => {
  const owner = "local:user:dev"
  const worker = "sample-worker"
  const says = (hour: number, text: string, by = worker) =>
    message({
      id: `${hour}`,
      text,
      by: { actor: `local:user:dev+${by}`, principal: "local:user:dev", profile: by },
      createdAt: `2026-12-02T0${hour}:00:00.000Z`
    })
  const working = (id: string, ...replies: ReadonlyArray<Message>) =>
    withReplies(thread({ id, task: task("claimed", { claim: { actor: `local:user:dev+${worker}` } }) }), replies)
  let claimedAt: string | null = null
  const lines = (...threads: ReadonlyArray<Thread>) =>
    Today.make({
      now,
      open: threads.map(({ message, replies }) => ({
        message,
        replies: replies.length,
        last: replies.at(-1) ?? null
      })),
      notes: [],
      threads,
      owner,
      times: new Map([["5", { waitingSince: null, completedAt: null, claimedAt }]])
    }).assigned
  const line = (...replies: ReadonlyArray<Message>) => {
    const [item] = lines(working("5", ...replies))
    const steps = Option.getOrNull(item?.steps ?? Option.none())
    const marks = steps?.steps.map(({ done, text }) => (done ? `✓ ${text}` : text)) ?? null
    return { at: item?.at, steps: marks, said: Option.getOrNull(item?.said ?? Option.none()) }
  }
  const list = "Going on.\n\n- [x] Read **both** files\n- [ ] Compare `each` copy\n- [ ] Write it up"
  beforeEach(() => {
    claimedAt = null
  })

  test("its steps are the worker's newest list, whatever it wrote since, until all are ticked", () => {
    const steps = ["✓ Read both files", "Compare each copy", "Write it up"]
    const read = line(says(1, "1. [ ] An old plan"), says(2, list), says(3, "Slow going."))
    expect(read).toEqual({ at: "2026-12-02T03:00:00.000Z", steps, said: "Slow going." })
    expect(line(says(1, "1. [x] Read\n2. [ ] Write")).steps).toEqual(["✓ Read", "Write"])
    // Ticked all, and alone in its post: no step is under way, and the words before it are the last.
    expect(line(says(1, "Almost."), says(2, "- [x] Read"))).toMatchObject({ steps: null, said: "Almost." })
  })

  test("words and steps are the worker's own, and so is the time", () => {
    expect(line()).toMatchObject({ steps: null, said: null })
    expect(line(says(1, "@[local:user:dev+recipes-lead] Reading **both** files.\n\nThen more.")).said).toBe(
      "Reading both files."
    )
    const others = [says(2, list, "recipes-lead"), ownerReply(list, "2026-12-02T03:00:00.000Z")]
    const own = { at: "2026-12-02T01:00:00.000Z", steps: null, said: "Reading." }
    expect(line(says(1, "Reading."), ...others)).toEqual(own)
  })

  test("steps, words and time from before the worker's latest claim are not what it does now", () => {
    claimedAt = "2026-12-02T03:00:00.000Z"
    const sentBack = [says(1, list), says(2, "Both match.\n\n**Checks**\n- lint"), says(4, "Again.", "recipes-lead")]
    expect(line(...sentBack)).toEqual({ at: "2026-12-02T04:00:00.000Z", steps: null, said: null })
    // The lead sent it back before that claim: until the worker posts, the time is the claim's.
    const before = says(2, "Again.", "recipes-lead")
    expect(line(says(1, list), before)).toEqual({ at: claimedAt, steps: null, said: null })
    const now = { at: "2026-12-02T05:00:00.000Z", steps: null, said: "Reading the third." }
    expect(line(...sentBack, says(5, "Reading the third."))).toEqual(now)
  })

  test("what the director answered is a line with its lead until the lead acts, once, and lines keep their order", () => {
    const answer = Action.Action.cases.SendBack.make({ text: "Too long." })
    const asked = (id: string) =>
      withReplies(openAsk(id, "Which one?", { ask: "owner" }), [ownersReply(answer, "2026-12-02T09:00:00.000Z")])
    const found = lines(asked("4"), working("5", says(1, "Early.")), working("6", says(2, "Late.")))
    expect(found.map(({ id }) => id)).toEqual(["6", "5", "4"])
    expect(found[2]).toMatchObject({ worker: Option.some("recipes-lead"), answer: Option.some(answer) })
    expect(lines(working("5", says(3, "Late.")), working("6", says(2, "Early."))).map(({ id }) => id)).toEqual([
      "6",
      "5"
    ])
  })
})
