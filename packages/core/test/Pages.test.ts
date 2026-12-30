import { describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Option } from "effect"
import * as Action from "../src/Action.ts"
import { startEligible } from "../src/Actions.ts"
import { Hold, type Message, type TaskEvent } from "../src/Domain.ts"
import { Profile } from "../src/Ids.ts"
import * as Owner from "../src/Owner.ts"
import * as Pages from "../src/Pages.ts"
import * as Sample from "../src/Sample.ts"
import { checksHeading } from "../src/TaskText.ts"
import { boardTimeZone, boardWeek, dayOf, defaultTimeZone } from "../src/Time.ts"
import * as Today from "../src/Today.ts"
import {
  askText,
  blocked,
  blocksIn,
  completedAsk,
  message,
  openAsk,
  ownersReply,
  stored,
  task,
  thread,
  withReplies
} from "./fixtures.ts"

const now = "2026-12-02T12:00:00.000Z"
// A page's thread without its markers, and its markers alone.
const messagesOf = (page: Pages.TaskPage) => page.thread.filter(Pages.ThreadRow.guards.Message)
const marksOf = (page: Pages.TaskPage) => page.thread.filter(Pages.ThreadRow.guards.Event).map((row) => row.event)
// Each row of a page's thread: a message by `key`, a marker by its event.
const rowsOf = (page: Pages.TaskPage, key: "id" | "by") =>
  page.thread.map((row) => (Pages.ThreadRow.guards.Event(row) ? row.event : row[key]))
const E = Pages.ThreadEvent.cases
const T = Pages.TaskStanding.cases
// Who wrote a message: a profile of the Board's owner, or the director themselves.
const by = (profile: string | null) => ({
  actor: profile === null ? "local:user:dev" : `local:user:dev+${profile}`,
  principal: "local:user:dev",
  profile
})

// The rail's groups as each row's standing, by its case.
const casesOf = (groups: ReadonlyArray<Pages.WorkGroup>) =>
  groups.map((g) => [g.kind, g.items.map((i) => [i.id, i.standing._tag])])
const S = Pages.Standing.cases
const words = (text: string) => Pages.HeldWhy.cases.Words.make({ words: text })

describe("task standing across pages", () => {
  test("sample Up next keeps the date or unfinished dependency on Task", () => {
    const { tasks } = Sample.make("trimmed", Date.parse(now))
    expect(tasks.get("215")?.start?.trigger).toEqual(
      Pages.Start.cases.Dated.make({ until: "2026-12-02T14:00:00.000Z", words: "the old key expires" })
    )
    expect(tasks.get("203")?.start).toMatchObject({
      trigger: Pages.Start.cases.After.make({ needs: ["269"], words: "the test report" }),
      blockedBy: []
    })
    const ordinary = thread({ task: task("waiting", { needs: ["269"] }) })
    expect(Pages.taskPage(ordinary, undefined, now).start?.blockedBy).toEqual(["269"])
    expect(Pages.TaskStanding.guards.Queued(tasks.get("209")?.standing)).toBe(true)
  })

  test("a stale later label never turns a manual or PR hold into a park", () => {
    for (const kind of ["manual", "awaiting_pr"])
      for (const epoch of [0, 1]) {
        const root = thread({ labels: { later: "1" }, task: { ...blocked(kind, "Check the export"), epoch } })
        const note = message({ channel: root.message.channel, labels: { state: "current" } })
        expect(Today.projects(now, [note], [], [root])[0]).toMatchObject({ active: 1, parked: 0 })
        const request = {
          id: "sample-start",
          task: root.message.id,
          channel: root.message.channel,
          seen: null,
          action: Action.Action.cases.Start.make({ runtime: null, note: null })
        }
        expect(startEligible(withReplies(root, []), "local:user:dev", request)?.message).toBe(
          "It is held: write to its lead instead."
        )
        expect(Today.isParked(root.message)).toBe(false)
        expect(Today.isPaused(root.message)).toBe(false)
        expect(Pages.work([root], now)[0]?.kind).toBe("held")
        const page = Pages.taskPage(root, undefined, now)
        expect(Pages.TaskStanding.guards.Held(page.standing)).toBe(true)
        expect(page.start).toBeNull()
      }
  })

  test("a waiting task with a released pane still shows its prerequisite", () => {
    const needs = ["269"]
    const root = thread({ labels: { pane: "block:sample" }, task: task("waiting", { needs, epoch: 1 }) })
    expect(Pages.work([root], now)[0]?.items[0]?.standing).toEqual(S.NotStarted.make({ needs }))
    const page = Pages.taskPage(root, undefined, now)
    expect(page.standing).toEqual(T.Waiting.make({ needs }))
    expect(page.start?.blockedBy).toEqual(needs)
  })

  test("a released worker with a pane is held, not a new queue entry", () => {
    const root = thread({ labels: { pane: "block:sample" }, task: task("ready", { epoch: 1 }) })
    expect(Today.needsOwner([root])).toEqual([])
    expect(casesOf(Pages.work([root], now))).toEqual([["held", [[root.message.id, "Held"]]]])
    expect(Pages.taskPage(root, undefined, now).standing).toEqual(T.Held.make({ why: null }))
  })

  test("a claimed task still has a worker while the director has a separate decision", () => {
    const root = thread({ labels: { ask: "owner" }, task: task("claimed") })
    const [ask] = Today.needsOwner([root])
    expect(ask?.waitingOn).toBe("owner")
    expect(Pages.Standing.guards.Working(Pages.work([root], now)[0]?.items[0]?.standing)).toBe(true)
    const page = Pages.taskPage(root, ask, now)
    expect(page.body).toEqual(ask?.body ?? null)
    expect(page.lead).toBe(`${root.message.channel}-lead`)
    expect(ask?.lead).toBe(page.lead)
    expect(Pages.TaskStanding.guards.Working(page.standing)).toBe(true)
  })

  test("a worker question takes priority over a stale later label", () => {
    const root = thread({ labels: { later: "1" }, task: blocked("question", "Which export?") })
    expect(Today.isLaterWork(root.message)).toBe(false)
    expect(Pages.work([root], now)[0]?.kind).toBe("held")
    expect(Pages.TaskStanding.guards.Held(Pages.taskPage(root, undefined, now).standing)).toBe(true)
  })

  test("what repeats is Ongoing, not Later or Held, and nobody is offered to start it", () => {
    const repeating = (labels: Record<string, string>, state: Parameters<typeof thread>[0]["task"]) =>
      thread({ labels: { repeat: "monday", ...labels }, task: state })
    const watch = repeating({}, blocked("ongoing", "The numbers update every hour"))
    const weekly = repeating({ later: "1" }, blocked("park", "next Monday's look"))
    // Its date passed, and its lead has not run it yet.
    const released = repeating({ later: "1" }, task("ready"))
    const again = repeating({}, { ...blocked("park", "next Monday's look"), epoch: 1 })
    const note = message({ channel: watch.message.channel, labels: { state: "current" } })
    for (const root of [watch, weekly, released, again]) {
      expect(casesOf(Pages.work([root], now))).toEqual([["ongoing", [[root.message.id, "Ongoing"]]]])
      const page = Pages.taskPage(root, undefined, now)
      expect(Pages.TaskStanding.guards.Ongoing(page.standing)).toBe(true)
      expect(page.start).toBeNull()
      expect(Today.startBlock(root.message)).toEqual(Option.some(Today.StartBlock.cases.Repeats.make({})))
      expect(Today.projects(now, [note], [], [root])[0]).toMatchObject({ state: "quiet", active: 0, parked: 1 })
    }
    const start = Pages.Start.cases.Words.make({ words: "The numbers update every hour" })
    expect(Pages.work([watch], now)[0]?.items[0]?.standing).toEqual(S.Ongoing.make({ start }))
  })

  test("a repeating task the director or a worker has goes where any other does", () => {
    const kindOf = (labels: Record<string, string>, state: Parameters<typeof thread>[0]["task"]) =>
      Pages.work([thread({ labels: { repeat: "monday", ...labels }, task: state, lastAt: now })], now)[0]?.kind
    expect(kindOf({ ask: "owner" }, blocked("decision", "which first?"))).toBe("review")
    expect(kindOf({ ask: "owner" }, blocked("park", "next Monday"))).toBe("held")
    expect(kindOf({}, blocked("review", "the report"))).toBe("review")
    expect(kindOf({}, blocked("question", "which kitchen first?"))).toBe("held")
    expect(kindOf({}, task("claimed"))).toBe("working")
    expect(kindOf({ pane: "block:sample" }, task("ready"))).toBe("working")
    expect(kindOf({}, task("completed"))).toBe("done")
  })

  test("a failed task with a leftover later label stays failed", () => {
    const root = thread({ labels: { later: "1" }, task: task("failed"), lastAt: now })
    expect(Pages.work([root], now)[0]?.kind).toBe("working")
    expect(Pages.TaskStanding.guards.Failed(Pages.taskPage(root, undefined, now).standing)).toBe(true)
  })
})

describe("work", () => {
  test("groups a project's tasks as the rail shows them", () => {
    const groups = Pages.work(
      [
        thread({ id: "1", text: "Task: run it", task: task("claimed"), lastAt: "2026-12-02T11:51:00Z" }),
        thread({ id: "2", labels: { ask: "owner" }, task: blocked("review", "design") }),
        thread({ id: "3", task: blocked("review", "discovery") }),
        thread({ id: "4", task: task("waiting", { needs: ["2"] }) }),
        thread({ id: "5", task: task("completed", { result: "merged" }), lastAt: "2026-12-02T10:00:00Z" }),
        thread({ id: "6", task: task("completed"), lastAt: "2026-11-20T10:00:00Z" }),
        thread({ id: "7", labels: { later: "1" }, task: blocked("park", "#64") }),
        thread({ id: "8", labels: { later: "1" }, task: blocked("park", "#788") }),
        thread({ id: "9", task: task("ready") }),
        thread({ id: "10", labels: { wake: "e-lead" }, task: blocked("question", "which kitchen first?") }),
        thread({ id: "11", labels: { ask: "owner" }, task: blocked("question", "keep the export?") }),
        thread({ id: "12", task: blocked("park", "after #789") }),
        thread({ id: "13", task: blocked("awaiting_pr", "pr: CI on #41") })
      ],
      now
    )
    expect(casesOf(groups)).toEqual([
      ["working", [["1", "Working"]]],
      [
        "review",
        [
          ["2", "InReview"],
          ["3", "InReview"]
        ]
      ],
      [
        "held",
        [
          ["10", "Held"],
          ["11", "WithYou"],
          ["13", "Held"]
        ]
      ],
      [
        "notStarted",
        [
          ["4", "NotStarted"],
          ["9", "NotStarted"]
        ]
      ],
      ["done", [["5", "Done"]]],
      [
        "later",
        [
          ["7", "Later"],
          ["8", "Later"],
          ["12", "Later"]
        ]
      ]
    ])
    const standing = new Map(groups.flatMap((g) => g.items.map((i) => [i.id, i.standing] as const)))
    // A review waits on the director once the lead labels it ask=owner, else on the lead.
    expect(standing.get("2")).toMatchObject({ _tag: "InReview", waitingOn: "owner", why: "Design" })
    expect(standing.get("3")).toMatchObject({ waitingOn: "lead", why: "Discovery" })
    // Not started has what it waits on; Held, why and on whom.
    expect(standing.get("4")).toEqual(S.NotStarted.make({ needs: ["2"] }))
    expect(standing.get("9")).toEqual(S.NotStarted.make({ needs: [] }))
    expect(standing.get("10")).toEqual(S.Held.make({ why: words("Which kitchen first?"), on: "e-lead" }))
    expect(standing.get("11")).toEqual(S.WithYou.make({ why: words("Keep the export?") }))
    // A PR block waits on GitHub, not on a person.
    expect(standing.get("13")).toMatchObject({ on: null })
    expect(standing.get("5")).toMatchObject({ result: "merged", at: "2026-12-02T10:00:00Z" })
    expect(groups[0]?.items[0]).toMatchObject({
      title: "Run it",
      standing: S.Working.make({ at: "2026-12-02T11:51:00Z" }),
      starting: false
    })
  })

  test("a later task a worker started groups by its hold, as the director's list counts it", () => {
    // A task can still carry later=1 once a worker has it: the hold decides the group, not the label.
    const groups = Pages.work(
      [
        thread({ id: "1", labels: { later: "1", ask: "owner" }, task: blocked("review", "the PR") }),
        thread({ id: "2", labels: { later: "1" }, task: blocked("review", "the tag") }),
        thread({ id: "3", labels: { later: "1", ask: "owner" }, task: blocked("decision", "which first?") }),
        thread({ id: "4", labels: { later: "1" }, task: blocked("park", "when #64 merges") }),
        thread({ id: "5", labels: { later: "1", ask: "owner" }, task: blocked("park", "when #64 merges") })
      ],
      now
    )
    expect(groups.map((g) => [g.kind, g.items.map((i) => [i.id, i.standing])])).toMatchObject([
      [
        "review",
        [
          ["1", { _tag: "InReview", waitingOn: "owner" }],
          ["2", { _tag: "InReview", waitingOn: "lead" }],
          ["3", { _tag: "InReview", waitingOn: "owner" }]
        ]
      ],
      ["held", [["5", { _tag: "WithYou" }]]],
      ["later", [["4", { _tag: "Later" }]]]
    ])
  })
})

describe("work: Later", () => {
  const after = (id: string, needs: ReadonlyArray<string>) =>
    thread({ id, labels: { later: "1" }, task: task("waiting", { needs: [...needs] }) })

  test("sends every later task, oldest first when each waits on words, with its trigger", () => {
    const later = Array.from({ length: 30 }, (_, i) =>
      thread({
        id: String(100 + i),
        labels: { later: "1" },
        task: blocked("park", `when #${i} merges`),
        createdAt: `2026-11-${String(30 - i).padStart(2, "0")}T10:00:00.000Z`
      })
    )
    const [group] = Pages.work(later, now)
    expect(group?.kind).toBe("later")
    expect(group?.items.length).toBe(30)
    const start = (words: string) => S.Later.make({ start: Pages.Start.cases.Words.make({ words }) })
    expect(group?.items[0]).toMatchObject({ id: "129", standing: start("When #29 merges") })
    expect(group?.items[29]).toMatchObject({ id: "100", standing: start("When #0 merges") })
  })

  test("orders Later by when each starts: dated, then after other tasks in chains, then on words", () => {
    const parked = (id: string, createdAt = "2026-11-28T10:00:00.000Z") =>
      thread({ id, labels: { later: "1" }, task: blocked("park", "parked"), createdAt })
    // Not started, so the tasks after them stay in Later (a need in progress would make them up next).
    const tasks = [
      thread({ id: "10", task: task("ready"), lastAt: "2026-12-02T11:00:00Z" }),
      thread({ id: "11", task: task("waiting", { needs: ["9"] }), lastAt: "2026-12-02T10:00:00Z" }),
      parked("20"),
      parked("21"),
      after("22", ["11"]),
      // Parked the old way: no park@1, its needs on the Board.
      after("23", ["10"]),
      after("24", ["22"]),
      after("25", ["24"]),
      parked("26", "2026-11-20T10:00:00.000Z"),
      // No park@1: the hold's words.
      thread({
        id: "27",
        task: blocked("park", "when the probe reads out"),
        createdAt: "2026-11-25T10:00:00.000Z"
      }),
      after("28", ["26"])
    ]
    const parks = new Map<string, Owner.Park>([
      ["20", { when: "the freeze lifts", until: "2026-12-15T09:00:00Z" }],
      ["21", { when: "the quiet hours", until: "2026-12-09T09:00:00Z" }],
      ["22", { when: "the design lands", after: ["11"] }],
      ["24", { when: "step 2", after: ["22"] }],
      ["25", { when: "step 3", after: ["24"] }],
      ["26", { when: "the director says start" }],
      ["28", { when: "the director's go lands", after: ["26"] }]
    ])
    const later = Pages.work(tasks, now, undefined, undefined, new Map(), undefined, parks).find(
      (group) => group.kind === "later"
    )
    const { Dated, After, Words } = Pages.Start.cases
    expect(later?.items.map((item) => [item.id, item.standing])).toEqual([
      ["21", S.Later.make({ start: Dated.make({ until: "2026-12-09T09:00:00Z", words: "the quiet hours" }) })],
      ["20", S.Later.make({ start: Dated.make({ until: "2026-12-15T09:00:00Z", words: "the freeze lifts" }) })],
      ["23", S.Later.make({ start: After.make({ needs: ["10"], words: null }) })],
      ["22", S.Later.make({ start: After.make({ needs: ["11"], words: "the design lands" }) })],
      ["24", S.Later.make({ start: After.make({ needs: ["22"], words: "step 2" }) })],
      ["25", S.Later.make({ start: After.make({ needs: ["24"], words: "step 3" }) })],
      ["26", S.Later.make({ start: Words.make({ words: "the director says start" }) })],
      ["27", S.Later.make({ start: Words.make({ words: "When the probe reads out" }) })],
      ["28", S.Later.make({ start: After.make({ needs: ["26"], words: "the director's go lands" }) })]
    ])
  })

  test("needs the Board no longer waits on, or a park on words, do not make a task wait on others", () => {
    const tasks = [
      // Its needs met: the Board made it ready, and the park ended.
      thread({ id: "40", labels: { later: "1" }, task: task("ready", { needs: ["10"] }) }),
      thread({
        id: "41",
        labels: { later: "1" },
        task: { ...blocked("park", "when the probe reads out"), needs: ["10"] }
      }),
      thread({ id: "42", labels: { later: "1" }, task: task("waiting", { needs: ["10"] }) })
    ]
    const parks = new Map<string, Owner.Park>([["42", { when: "the director says start" }]])
    const groups = Pages.work(tasks, now, undefined, undefined, new Map(), undefined, parks)
    const standings = (kind: Pages.WorkGroupKind) =>
      groups.find((group) => group.kind === kind)?.items.map((item) => [item.id, item.standing])
    const { Words } = Pages.Start.cases
    expect(standings("upNext")).toEqual([["40", S.UpNext.make({ why: Pages.UpNext.cases.Ready.make({}) })]])
    expect(standings("later")).toEqual([
      ["41", S.Later.make({ start: Words.make({ words: "When the probe reads out" }) })],
      ["42", S.Later.make({ start: Words.make({ words: "the director says start" }) })]
    ])
  })

  test("a start date reads as the day in the Board's time zone, with three-letter months", () => {
    expect(dayOf("2026-09-14T22:30:00Z", "Asia/Jerusalem")).toBe("Tue 15 Sep")
    expect(dayOf("2026-09-14T22:30:00Z", "America/New_York")).toBe("Mon 14 Sep")
    expect(dayOf("2026-12-14T08:00:00Z", "Asia/Jerusalem")).toBe("Mon 14 Dec")
  })

  test("BOARD_TIME_ZONE sets the Board's time zone: this machine's when unset, refused when not a zone", () => {
    const read = (env: Record<string, string>) =>
      Effect.runSync(Effect.result(boardTimeZone.parse(ConfigProvider.fromEnv({ env }))))
    expect(read({})).toMatchObject({ _tag: "Success", success: defaultTimeZone })
    expect(read({ BOARD_TIME_ZONE: "Europe/London" })).toMatchObject({ _tag: "Success", success: "Europe/London" })
    expect(read({ BOARD_TIME_ZONE: "Etc/UTC" })).toMatchObject({ _tag: "Success", success: "Etc/UTC" })
    expect(read({ BOARD_TIME_ZONE: "Mars/Olympus" })._tag).toBe("Failure")
  })

  test("BOARD_WEEKEND names the days off: Saturday and Sunday when unset, refused when not days", () => {
    const read = (env: Record<string, string>) =>
      Effect.runSync(Effect.result(boardWeek.parse(ConfigProvider.fromEnv({ env }))))
    expect(read({})).toMatchObject({ _tag: "Success", success: { weekend: ["Sat", "Sun"] } })
    expect(read({ BOARD_WEEKEND: "Fri, Sat" })).toMatchObject({ _tag: "Success", success: { weekend: ["Fri", "Sat"] } })
    expect(read({ BOARD_WEEKEND: "Friday" })._tag).toBe("Failure")
  })

  test("a chain that loops has no start and goes after the others it waits with", () => {
    const later = Pages.work([after("31", ["30"]), after("30", ["31"]), after("32", ["99"])], now)[0]
    expect(later?.items.map((item) => item.id)).toEqual(["32", "30", "31"])
  })
})

describe("the rail's lines", () => {
  const line = (text: string, reason: string) =>
    Pages.work([thread({ id: "1", text, task: blocked("review", reason) })], now)[0]?.items[0]

  test("a title loses its tags, a reason its own", () => {
    expect(line("Task: Review: the retry policy", "review: pick the limit")).toMatchObject({
      title: "The retry policy",
      standing: { _tag: "InReview", why: "Pick the limit" }
    })
  })

  test("a reason that only repeats the title is left out", () => {
    expect(line("Task: Keep the nightly CSV export?", "keep the nightly CSV export")?.standing).toMatchObject({
      why: null
    })
  })
})

describe("work since the director last looked", () => {
  const done = (id: string, at: string) => thread({ id, task: task("completed", { result: "merged" }), lastAt: at })
  const tasks = [
    done("1", "2026-12-02T11:30:00Z"),
    done("2", "2026-12-02T08:00:00Z"),
    done("3", "2026-11-30T12:00:00Z"),
    thread({ id: "4", task: task("failed", { reason: "boom" }), lastAt: "2026-12-02T06:00:00Z" })
  ]
  const ids = (groups: ReadonlyArray<Pages.WorkGroup>, kind: Pages.WorkGroupKind) =>
    groups.find((g) => g.kind === kind)?.items.map((i) => i.id) ?? []

  test("Done starts at the director's last visit, a day ago when not given", () => {
    expect(ids(Pages.work(tasks, now), "done")).toEqual(["1", "2"])
    expect(ids(Pages.work(tasks, now, undefined, "2026-12-02T10:00:00.000Z"), "done")).toEqual(["1"])
    // A visit three days ago reaches past the last day.
    expect(ids(Pages.work(tasks, now, undefined, "2026-11-29T12:00:00.000Z"), "done")).toEqual(["1", "2", "3"])
  })

  test("a failure stays for a day even when the director looked since", () => {
    expect(ids(Pages.work(tasks, now, undefined, "2026-12-02T10:00:00.000Z"), "working")).toEqual(["4"])
  })
})

describe("taskPage", () => {
  test("reads the brief, labels and thread size from the task list", () => {
    const page = Pages.taskPage(
      thread({
        id: "9",
        text: "Task: design the job\nDone when a doc exists.",
        labels: { ask: "owner", wake: "recipes-lead" },
        task: blocked("review", "the design"),
        replies: 23
      }),
      undefined,
      now
    )
    expect(page).toMatchObject({
      id: "9",
      title: "Design the job",
      brief: "Done when a doc exists.",
      messages: 23,
      hold: Hold.cases.Review.make({ words: "the design" }),
      labels: [
        { key: "ask", value: "owner" },
        { key: "wake", value: "recipes-lead" }
      ]
    })
  })

  test("attributes replies and the review hold to the claimed worker", () => {
    const root = message({ id: "40", labels: { wake: "coordinator" }, task: blocked("review", "check the report") })
    const replies = [
      message({
        id: "42",
        re: "40",
        by: by("research-lead"),
        text: "Report ready.",
        createdAt: "2026-12-02T08:01:00Z"
      }),
      message({ id: "44", re: "40", by: by("guest"), text: "A suggestion.", createdAt: "2026-12-02T08:03:00Z" }),
      message({ id: "45", re: "40", by: by("coordinator"), text: "I'll review.", createdAt: "2026-12-02T08:04:00Z" })
    ]
    const events = [
      { cursor: "41", type: "task.claimed", createdAt: "2026-12-02T08:00:00Z", payload: { by: by("research-lead") } },
      {
        cursor: "43",
        type: "task.blocked",
        createdAt: "2026-12-02T08:02:00Z",
        payload: { by: by("research-lead"), kind: "review", reason: "check the report" }
      }
    ]
    const page = Pages.taskPage({ message: root, replies: replies.length, last: null }, undefined, now, {
      launchedWorker: Option.none(),
      thread: { message: root, replies },
      owner: "local:user:dev",
      events
    })
    expect(messagesOf(page).map(({ role }) => role)).toEqual(["worker", "other", "lead"])
    expect(page.submission).toMatchObject({ by: "research-lead", text: "Report ready." })
    expect(marksOf(page)).toEqual([
      E.PickedUp.make({ by: "research-lead", again: false }),
      E.Submitted.make({ by: "research-lead" })
    ])

    const steps = {
      id: "46",
      by: by("research-lead"),
      text: "- [x] Read\n- [ ] Write",
      createdAt: "2026-12-02T08:05:00Z"
    }
    const stepsOn = (state: "blocked" | "completed", moves: ReadonlyArray<TaskEvent> = events) => {
      const thread = {
        message: { ...root, task: task(state) },
        replies: [
          ...replies,
          message(steps),
          message({ ...steps, id: "47", by: by("guest"), text: "- [ ] Not theirs" })
        ]
      }
      const read = { launchedWorker: Option.none(), thread, owner: "local:user:dev", events: moves }
      return Pages.taskPage({ ...thread, replies: 5, last: null }, undefined, now, read)
    }
    // The steps of the worker on it, until the task ends.
    expect(Option.map(stepsOn("blocked").steps, ({ steps }) => steps.map(({ text }) => text))).toEqual(
      Option.some(["Read", "Write"])
    )
    expect(stepsOn("completed").steps).toEqual(Option.none())
    // Claimed again since, its steps are those it posts from then on.
    const again = { cursor: "9", type: "task.claimed", createdAt: "2026-12-02T09:00:00Z" }
    const payload = { unset: [], by: { profile: "research-lead" } }
    expect(stepsOn("blocked", [...events, { ...again, payload }]).steps).toEqual(Option.none())
    // The lead's claim is not the worker's.
    const leads = { unset: [], by: { profile: "coordinator" } }
    expect(Option.isSome(stepsOn("blocked", [...events, { ...again, payload: leads }]).steps)).toBe(true)

    const completed = { ...root, labels: { wake: "new-coordinator" }, task: task("completed") }
    const accepted = Pages.taskPage({ message: completed, replies: replies.length, last: null }, undefined, now, {
      launchedWorker: Option.none(),
      thread: { message: completed, replies },
      owner: "local:user:dev",
      events: [
        ...events,
        { cursor: "46", type: "task.claimed", createdAt: "2026-12-02T08:05:00Z", payload: { by: by("coordinator") } },
        { cursor: "47", type: "task.completed", createdAt: "2026-12-02T08:06:00Z", payload: { by: by("coordinator") } }
      ]
    })
    expect(accepted.worker?.profile).toBe("research-lead")
    expect(accepted.submission?.by).toBe("research-lead")
    expect(marksOf(accepted)).toEqual([
      E.PickedUp.make({ by: "research-lead", again: false }),
      E.Submitted.make({ by: "research-lead" }),
      E.Completed.make({ by: "coordinator" })
    ])
  })

  test("a worker's claim beyond the window still marks when it picked the task up", () => {
    const root = message({ id: "40", labels: { wake: "coordinator" }, task: task("completed") })
    const replies = [
      message({ id: "142", re: "40", by: by("research"), text: "Report ready.", createdAt: "2026-12-02T08:01:00Z" })
    ]
    const page = Pages.taskPage({ message: root, replies: replies.length, last: null }, undefined, now, {
      launchedWorker: Option.none(),
      thread: { message: root, replies },
      owner: "local:user:dev",
      events: [
        { cursor: "146", type: "task.claimed", createdAt: "2026-12-02T08:05:00Z", payload: { by: by("coordinator") } },
        { cursor: "147", type: "task.completed", createdAt: "2026-12-02T08:06:00Z", payload: { by: by("coordinator") } }
      ],
      earlierMoves: [
        {
          cursor: "41",
          type: "task.claimed",
          createdAt: "2026-12-02T08:00:00Z",
          payload: { by: { profile: "research" } }
        }
      ]
    })
    expect(page.worker?.profile).toBe("research")
    expect(marksOf(page)).toEqual([
      E.PickedUp.make({ by: "research", again: false }),
      E.Completed.make({ by: "coordinator" })
    ])
  })

  test("the report is the worker's newest, with files or not, and never the checks submit posts after it", () => {
    const root = message({ id: "9", labels: { wake: "recipes-lead" }, task: blocked("review", "the PR") })
    const file = { id: "a1", name: "before.png", type: "image/png", size: 2048 }
    const replies = [
      message({ re: "9", by: by("photo-design"), text: "Before.", attachments: [file] }),
      message({ re: "9", by: by("photo-design"), text: "Fixed: the PR is ready." }),
      message({ re: "9", by: by("photo-design"), text: `${checksHeading}\n- lint: passed` })
    ]
    const summary = { message: root, replies: replies.length, last: replies.at(-1) ?? null }
    const page = Pages.taskPage(summary, undefined, now, {
      launchedWorker: Option.some(Profile.make("photo-design")),
      thread: { message: root, replies },
      owner: "local:user:dev"
    })
    expect(page.submission?.text).toBe("Fixed: the PR is ready.")
  })

  test("a file's kind is from its type, and a diff's from its name", () => {
    const kind = (name: string, type: string) =>
      Pages.filesOf({ attachments: [{ id: "a1", name, type, size: 1 }] }).map(({ kind, subtype }) => [kind, subtype])[0]
    expect(kind("a.md", "text/markdown; charset=utf-8")).toEqual(["document", "markdown"])
    expect(kind("a.html", "text/html")).toEqual(["page", "html"])
    expect(kind("a.csv", "text/csv")).toEqual(["table", "csv"])
    expect(kind("a.json", "application/json")).toEqual(["text", "json"])
    expect(kind("a.patch", "application/octet-stream")).toEqual(["diff", null])
    expect(kind("a.png", "image/png")).toEqual(["image", "png"])
    expect(kind("a.heic", "image/heic")).toEqual(["other", "heic"])
    expect(kind("a.tgz", "application/octet-stream")).toEqual(["other", null])
  })

  test("from the thread: the worker's report and files, the lead's verdict, and how it got here", () => {
    const root = message({
      id: "9",
      text: "Task: design the job\n\n## Goal\nA design doc.",
      labels: { ask: "owner", wake: "recipes-lead" },
      task: blocked("review", "the design")
    })
    const verdict = { verdict: "The design is sound." }
    const replies = [
      message({
        re: "9",
        by: by("photo-design"),
        text: "Plan: read the flow.",
        createdAt: "2026-12-02T08:00:00.000Z"
      }),
      message({ re: "9", by: by(null), text: "Carry on.", createdAt: "2026-12-02T09:00:00.000Z" }),
      message({
        re: "9",
        by: by("photo-design"),
        text: "Done: **design.md** attached.",
        createdAt: "2026-12-02T10:00:00.000Z",
        attachments: [{ id: "a1", name: "design.md", type: "text/markdown", size: 2048 }]
      }),
      message({
        re: "9",
        by: by("recipes-lead"),
        text: `Checked.\n\n${Owner.block("owner-review", verdict, 2)}`,
        // A block the page does not show above the thread is not named under the message.
        blocks: [
          { schema: "owner-review", version: 2, data: verdict },
          { schema: "pr-status", version: 2, data: {} }
        ],
        createdAt: "2026-12-02T11:00:00.000Z"
      })
    ]
    const whole = { message: root, replies }
    const summary = { message: root, replies: replies.length, last: replies.at(-1) ?? null }
    const ask = Today.needsOwner([summary])[0]
    const page = Pages.taskPage(summary, ask, now, {
      launchedWorker: Option.none(),
      thread: whole,
      owner: "local:user:dev",
      events: [
        {
          cursor: "10",
          type: "task.claimed",
          createdAt: "2026-12-02T07:59:00.000Z",
          payload: { by: by("photo-design") }
        }
      ]
    })
    expect(page.brief).toBe("## Goal\nA design doc.")
    expect(page.submission).toEqual({
      id: replies[2]?.id ?? "",
      text: "Done: **design.md** attached.",
      files: [
        { id: "a1", name: "design.md", kind: "document", subtype: "markdown", bytes: 2048, href: "/files/a1/design.md" }
      ],
      by: "photo-design",
      at: "2026-12-02T10:00:00.000Z"
    })
    expect(page.body).toEqual(
      Today.AskBody.cases.Review.make({
        review: { verdict: "The design is sound.", detail: "Checked.", accept: null, choice: null },
        at: "2026-12-02T11:00:00.000Z"
      })
    )
    // The director writing without a profile is not the director answering from the app.
    expect(page.fromYou).toBe(0)
    expect(messagesOf(page).map((m) => m.by)).toEqual(["photo-design", "dev", "photo-design", "recipes-lead"])
    expect(messagesOf(page)[3]).toMatchObject({ text: "Checked.", data: ["review"] })
    // What happened to the task is marked in the thread, where it happened: no second history.
    expect(rowsOf(page, "by")).toEqual([
      E.PickedUp.make({ by: "photo-design", again: false }),
      "photo-design",
      "dev",
      "photo-design",
      "recipes-lead"
    ])
    // It waits on the director from the lead's verdict.
    expect(page.standing).toEqual(T.Asked.make({ kind: "review", since: "2026-12-02T11:00:00.000Z", answeredAt: null }))
    expect(messagesOf(page).map((m) => m.role)).toEqual(["worker", "other", "worker", "lead"])
  })
})

// A thread as the director sees it: a watcher's alert first, then a worker that claimed, reported and stopped to ask.
describe("taskPage: a worker's question", () => {
  const at = (minute: number) => `2026-12-02T11:${String(minute).padStart(2, "0")}:00.000Z`
  const reason = "The PR fails its own new test. Fix the wait in the test (recommended) or rerun?"
  const root = (task: ReturnType<typeof blocked>) =>
    message({
      id: "2901",
      text: "Fix the timer\n## Goal\nGet #52 into main.",
      labels: { wake: "recipes-lead", pane: "block:1" },
      createdAt: at(0),
      task
    })
  const long = `BLOCKED: #52 fails its own new test. ${"The test waits a fixed second, so a rerun may pass by luck. ".repeat(6)}Recommendation: wait for the bell instead.`
  const replies = [
    message({
      id: "2902",
      re: "2901",
      by: by("monitor"),
      text: "@[local:user:dev+recipes-lead] NOWAKE: worker pane is idle",
      createdAt: at(1)
    }),
    message({
      id: "2904",
      re: "2901",
      by: by("timer-fix"),
      text: "Plan: read the timer, fix it, test it.",
      createdAt: at(2)
    }),
    message({
      id: "2905",
      re: "2901",
      by: by("timer-fix"),
      text: "Step 1: the timer rings twice.",
      createdAt: at(3)
    }),
    message({ id: "2906", re: "2901", by: by("timer-fix"), text: long, createdAt: at(5) })
  ]
  const claimed = (cursor: string, minute: number, profile: string) => ({
    cursor,
    type: "task.claimed",
    createdAt: at(minute),
    payload: { by: { profile } }
  })
  const page = (
    task: ReturnType<typeof blocked>,
    thread = replies,
    events = [claimed("2903", 2, "timer-fix")],
    launchedWorker: Option.Option<Profile> = Option.none()
  ) => {
    const whole = { message: root(task), replies: thread }
    const summary = { message: whole.message, replies: thread.length, last: thread.at(-1) ?? null }
    return Pages.taskPage(summary, Today.needsOwner([summary])[0], now, {
      thread: whole,
      owner: "local:user:dev",
      events,
      launchedWorker
    })
  }

  test("the worker is who claimed it, never the watcher that wrote first", () => {
    const stopped = page(blocked("question", reason))
    expect(stopped.worker).toEqual({ profile: "timer-fix", state: "awaitingAnswer", pane: Option.some("block:1") })
    expect(rowsOf(stopped, "id")).toEqual([
      "2902",
      E.PickedUp.make({ by: "timer-fix", again: false }),
      "2904",
      "2905",
      "2906",
      // The Board lists no event for a worker blocking its own claim: the task itself says it is held.
      E.StoppedToAsk.make({ by: "timer-fix" })
    ])
    const held = blocked("question", reason)
    expect(page(held, replies, []).submission).toBeNull()
    expect(marksOf(page(held, replies, [], Option.some(Profile.make("timer-fix"))))[0]).toEqual(
      E.PickedUp.make({ by: "timer-fix", again: false })
    )
  })

  test("its block is a question: the reason short, its message whole, and where it stands", () => {
    const stopped = page(blocked("question", reason))
    expect(stopped.state).toBe("blocked")
    expect(stopped.hold).toEqual(Hold.cases.Question.make({ words: reason }))
    expect(stopped.standing).toEqual(T.StoppedToAsk.make({ worker: "timer-fix", at: at(5) }))
    expect(stopped.stopped).toMatchObject({ by: "timer-fix", reason, at: at(5), text: long })
    // Nothing waits on the director: no ask, so no question or verdict of the lead's.
    expect(stopped).toMatchObject({ body: null, waitingOn: null })
  })

  test("a later task's trigger and a review are not a worker's question", () => {
    expect(page(blocked("park", "when #64 merges")).stopped).toBeNull()
    expect(page(blocked("park", "when #64 merges")).standing._tag).toBe("Later")
    const review = page(blocked("review", "the tag"))
    expect(review.stopped).toBeNull()
    expect(review.standing).toEqual(T.InReview.make({ worker: "timer-fix", at: at(5) }))
    expect(marksOf(review).at(-1)).toEqual(E.Submitted.make({ by: "timer-fix" }))
  })

  test("the lead answers, unblocks, and the worker picks it up again", () => {
    const thread = [
      ...replies,
      message({
        id: "2907",
        re: "2901",
        by: by("recipes-lead"),
        text: "The director's go: fix it.",
        createdAt: at(13)
      }),
      message({ id: "2910", re: "2901", by: by("timer-fix"), text: "Ack.", createdAt: at(14) })
    ]
    const events = [
      claimed("2903", 2, "timer-fix"),
      { cursor: "2908", type: "task.unblocked", createdAt: at(13), payload: { by: { profile: "recipes-lead" } } },
      claimed("2909", 14, "timer-fix")
    ]
    const working = page(task("claimed", { claim: { actor: "local:user:dev+timer-fix" } }), thread, events)
    expect(working.standing).toEqual(T.Working.make({ worker: "timer-fix", lastReportAt: at(14) }))
    expect(working.stopped).toBeNull()
    expect(rowsOf(working, "id")).toEqual([
      "2902",
      E.PickedUp.make({ by: "timer-fix", again: false }),
      "2904",
      "2905",
      "2906",
      "2907",
      E.Unblocked.make({ by: "recipes-lead" }),
      E.PickedUp.make({ by: "timer-fix", again: true }),
      "2910"
    ])
  })

  test("once the lead puts it to the director, it is their decision, waiting since the lead asked", () => {
    const ask = {
      question: "Fix the wait in the test, or rerun?",
      why: "The fix changes a test you wrote.",
      options: [
        { name: "Fix the wait", happens: "One line of the test changes.", cost: "One more commit." },
        { name: "Rerun", happens: "The check runs again.", cost: "It can fail again." }
      ],
      recommend: { option: "Fix the wait", because: "a rerun may pass by luck" },
      know: [],
      dontKnow: []
    }
    const thread = [
      ...replies,
      message({
        id: "2911",
        re: "2901",
        by: by("recipes-lead"),
        text: Owner.block("owner-question", ask),
        blocks: [{ schema: "owner-question", version: 1, data: ask }],
        createdAt: at(40)
      })
    ]
    const held = root(blocked("question", reason))
    const whole = { message: { ...held, labels: { ...held.labels, ask: "owner" } }, replies: thread }
    const summary = { message: whole.message, replies: thread.length, last: thread.at(-1) ?? null }
    const put = Pages.taskPage(summary, Today.needsOwner([summary])[0], now, {
      launchedWorker: Option.none(),
      thread: whole,
      owner: "local:user:dev",
      events: [claimed("2903", 2, "timer-fix")]
    })
    // The Board lists no block event for the worker's own block: the wait is counted from the lead's question.
    expect(put.standing).toEqual(T.Asked.make({ kind: "decision", since: at(40), answeredAt: null }))
    expect(
      (put.body && Option.getOrNull(Today.askedIn(put.body)))?.questions[0]?.options.map((option) => option.name)
    ).toEqual(["Fix the wait", "Rerun"])
    // The worker's own question stays on the page, as what it asked.
    expect(put.stopped?.reason).toBe(reason)
    expect(put.thread.at(-1)).toMatchObject({
      id: "2911",
      role: "lead",
      data: ["question"]
    })
  })

  test("the thread: roles, and each message's text as the Board has it", () => {
    const stopped = page(blocked("question", reason))
    expect(messagesOf(stopped).map((m) => [m.id, m.by, m.role])).toEqual([
      ["2902", "monitor", "watcher"],
      ["2904", "timer-fix", "worker"],
      ["2905", "timer-fix", "worker"],
      ["2906", "timer-fix", "worker"]
    ])
    // The page puts a mention as a name and folds a long message.
    expect(messagesOf(stopped)[0]?.text).toBe("@[local:user:dev+recipes-lead] NOWAKE: worker pane is idle")
    expect(messagesOf(stopped)[3]?.text).toBe(long)
    expect(stopped.head).toBe("2906")
  })

  test("The director's note is theirs, shown as its label and their words, and told until the lead replies", () => {
    const text = Action.format({
      action: Action.Action.cases.NoteFromOwner.make({ text: "Fix the wait." }),
      mention: "local:user:dev+recipes-lead"
    })
    const note = message({
      id: "2911",
      re: "2901",
      by: { actor: "local:user:dev", principal: "local:user:dev", profile: null },
      text,
      blocks: blocksIn(text),
      createdAt: at(20)
    })
    const told = page(blocked("question", reason), [...replies, note])
    expect(messagesOf(told).at(-1)).toMatchObject({
      by: "you",
      role: "you",
      text: "Note to the lead:\n\nFix the wait."
    })
    expect(told.told).toEqual({ text: "Fix the wait.", at: at(20), replied: false })
    expect(told.fromYou).toBe(1)
    // A note answers nothing: no answer of theirs is pending.
    expect(told.answer).toBeNull()
    const replied = page(blocked("question", reason), [
      ...replies,
      note,
      message({ id: "2912", re: "2901", by: by("recipes-lead"), text: "Done.", createdAt: at(21) })
    ])
    expect(replied.told?.replied).toBe(true)
  })
})

describe("the rail after the director answers", () => {
  const owner = "local:user:dev"
  const verdict = message({
    re: "40",
    text: Owner.block("owner-review", { verdict: "Ready to merge." }, 2),
    blocks: [{ schema: "owner-review", version: 2, data: { verdict: "Ready to merge." } }],
    createdAt: "2026-12-02T11:30:00.000Z"
  })
  const accept = ownersReply(Action.Action.cases.Accept.make({ option: null, note: null }), "2026-12-02T11:57:00.000Z")
  const summary = thread({
    id: "40",
    text: "Task: uploader discovery",
    labels: { ask: "owner", wake: "recipes-lead" },
    task: blocked("review", "discovery")
  })
  const rail = (replies: ReadonlyArray<Message>, root = summary) => {
    const today = Today.make({
      now,
      open: [root],
      notes: [],
      threads: [{ message: root.message, replies: [...replies] }],
      owner
    })
    return Pages.work([root], now, undefined, undefined, Today.pendingAnswers(today))[0]?.items[0]
  }

  test("an accepted review the lead has not taken is with the lead, in the review group", () => {
    expect(rail([verdict])?.standing).toMatchObject({ _tag: "InReview", waitingOn: "owner" })
    expect(rail([verdict, accept])?.standing).toEqual(
      S.Answered.make({
        action: Action.Action.cases.Accept.make({ option: null, note: null }),
        at: "2026-12-02T11:57:00.000Z"
      })
    )
    expect(Pages.work([summary], now)[0]?.kind).toBe("review")
  })

  test("a task a worker holds stays Working", () => {
    const claimed = { ...summary, message: { ...summary.message, task: task("claimed") } }
    expect(rail([verdict, accept], claimed)?.standing._tag).toBe("Working")
  })
})

describe("work: Up next", () => {
  const later = (id: string, state: Parameters<typeof task>[0] = "waiting", needs: ReadonlyArray<string> = []) =>
    thread({ id, labels: { later: "1" }, task: task(state, { needs: [...needs] }) })
  const parkedOn = (id: string) => thread({ id, labels: { later: "1" }, task: blocked("park", "parked") })
  const groupsOf = (tasks: Parameters<typeof Pages.work>[0], parks: ReadonlyMap<string, Owner.Park> = new Map()) => {
    const groups = Pages.work(tasks, now, undefined, undefined, new Map(), undefined, parks)
    return (kind: Pages.WorkGroupKind) =>
      groups.find((group) => group.kind === kind)?.items.map((item) => [item.id, item.standing]) ?? []
  }
  const U = Pages.UpNext.cases

  test("comes right before Later", () => {
    const groups = Pages.work([later("1", "ready"), parkedOn("2"), thread({ id: "3", task: task("ready") })], now)
    expect(groups.map((group) => group.kind)).toEqual(["notStarted", "upNext", "later"])
  })

  test("a released later task nobody holds is ready to start", () => {
    expect(groupsOf([later("1", "ready")])("upNext")).toEqual([["1", S.UpNext.make({ why: U.Ready.make({}) })]])
  })

  test("a task parked only on work in progress is up next, naming the work in progress", () => {
    const tasks = [
      thread({ id: "10", task: task("claimed") }),
      thread({ id: "11", task: blocked("review", "the design") }),
      thread({ id: "12", task: task("completed"), lastAt: "2026-12-02T10:00:00Z" }),
      later("20", "waiting", ["10"]),
      later("21", "waiting", ["11", "12"]),
      // A need not among the project's tasks is not known done: it stays in Later.
      later("23", "waiting", ["10", "99"])
    ]
    const parks = new Map<string, Owner.Park>([["21", { when: "the design lands", after: ["11", "12"] }]])
    const of = groupsOf(tasks, parks)
    expect(of("upNext")).toEqual([
      ["20", S.UpNext.make({ why: U.AfterInProgress.make({ ids: ["10"], words: null }) })],
      ["21", S.UpNext.make({ why: U.AfterInProgress.make({ ids: ["11"], words: "the design lands" }) })]
    ])
    expect(of("later").map(([id]) => id)).toEqual(["23"])
  })

  test("a task parked on one not started stays in Later, even beside one in progress", () => {
    const tasks = [
      thread({ id: "10", task: task("claimed") }),
      thread({ id: "11", task: task("ready") }),
      thread({ id: "12", task: blocked("question", "which kitchen?") }),
      later("20", "waiting", ["11"]),
      later("21", "waiting", ["10", "11"]),
      later("22", "waiting", ["12"])
    ]
    const of = groupsOf(tasks)
    expect(of("upNext")).toEqual([])
    // In Later's order: by their first need's place on the rail (working, held, not started).
    expect(of("later").map(([id]) => id)).toEqual(["21", "22", "20"])
  })

  test("a task due within a day, or overdue and not released, is up next; one due later stays in Later", () => {
    const parks = new Map<string, Owner.Park>([
      ["1", { when: "the key expires", until: "2026-12-02T14:00:00Z" }],
      ["2", { when: "the freeze lifts", until: "2026-12-03T09:00:00Z" }],
      ["3", { when: "the window opens", until: "2026-12-02T08:00:00Z" }],
      ["4", { when: "next week", until: "2026-12-03T12:01:00Z" }]
    ])
    const of = groupsOf([parkedOn("1"), parkedOn("2"), parkedOn("3"), parkedOn("4")], parks)
    const due = (until: string, overdue: boolean, words: string) =>
      S.UpNext.make({ why: U.Due.make({ until, overdue, words }) })
    expect(of("upNext")).toEqual([
      ["3", due("2026-12-02T08:00:00Z", true, "the window opens")],
      ["1", due("2026-12-02T14:00:00Z", false, "the key expires")],
      ["2", due("2026-12-03T09:00:00Z", false, "the freeze lifts")]
    ])
    expect(of("later")).toEqual([
      [
        "4",
        S.Later.make({ start: Pages.Start.cases.Dated.make({ until: "2026-12-03T12:01:00Z", words: "next week" }) })
      ]
    ])
  })

  test("one waiting on the director leaves Later and says so", () => {
    const asked = thread({ id: "1", labels: { later: "1", ask: "owner" }, task: task("ready") })
    expect(groupsOf([asked])("later")).toEqual([])
    expect(groupsOf([asked])("held")).toEqual([["1", S.WithYou.make({ why: null })]])
  })

  test("shows every task, however many", () => {
    const tasks = Array.from({ length: 12 }, (_, i) => later(String(i + 1), "ready"))
    expect(groupsOf(tasks)("upNext").length).toBe(12)
  })
})

describe("reading answers from the thread", () => {
  const owner = "local:user:dev"

  const now = "2026-12-01T12:00:00.000Z"

  const question = askText("Which kitchens first?", ["Small ones", "All"])

  const fromLead = (text: string, createdAt: string): Message => message({ ...stored(text), createdAt })

  const ask = (id: string, reason = "Which kitchens first?") => openAsk(id, reason)

  const askedOf = (body: Today.AskBody | null | undefined) =>
    body == null ? null : Option.getOrNull(Today.askedIn(body))

  test("the task page shows the director's answer and who wrote what", () => {
    const a = ask("8")
    const replies = [
      fromLead(question, "2026-12-01T10:00:00.000Z"),
      ownersReply(Action.Action.cases.Decision.make({ option: "All", note: null }), "2026-12-01T11:00:00.000Z")
    ]
    const page = Pages.taskPage(a, Today.needsOwner([a])[0], now, {
      launchedWorker: Option.none(),
      thread: withReplies(a, replies),
      owner
    })
    expect(page.answer).toMatchObject({
      action: Action.Action.cases.Decision.make({ option: "All", note: null }),
      pending: true
    })
    expect(askedOf(page.body)?.questions[0]?.options.length).toBe(2)
    expect(page.fromYou).toBe(1)
    // A question answers nothing: it is their last word on the ask, which still waits on them.
    const asked = ownersReply(Action.Action.cases.QuestionFirst.make({ text: "Why?" }), "2026-12-01T11:00:00.000Z")
    const open = Pages.taskPage(a, Today.needsOwner([a])[0], now, {
      launchedWorker: Option.none(),
      thread: withReplies(a, [fromLead(question, "2026-12-01T10:00:00.000Z"), asked]),
      owner
    })
    expect(open.answer).toBeNull()
    expect(open.standing).toMatchObject({ _tag: "Asked", answeredAt: null })
    expect(Option.map(open.word, ({ action }) => action._tag)).toEqual(Option.some("QuestionFirst"))
    expect(page.thread.filter(Pages.ThreadRow.guards.Message).map((m) => m.by)).toEqual(["recipes-lead", "you"])
  })
})

describe("history from Board events", () => {
  const now = "2026-12-03T12:00:00.000Z"

  test("the Project rail's Done uses the completion time", () => {
    const done = completedAsk("214")
    const times = new Map([["214", { waitingSince: null, completedAt: "2026-12-03T11:30:00.000Z" }]])
    expect(Pages.work([done], now, times).map((g) => g.kind)).toEqual(["done"])
    expect(Pages.work([done], now, new Map())).toEqual([])
  })

  test("the task completed last comes first, however long ago anyone wrote on it", () => {
    const at = (completedAt: string) => ({ waitingSince: null, completedAt })
    const talked = thread({ id: "1", task: task("completed"), lastAt: "2026-12-03T11:59:00.000Z" })
    const quiet = thread({ id: "2", task: task("completed"), lastAt: "2026-12-02T15:00:00.000Z" })
    const times = new Map([
      ["1", at("2026-12-03T09:00:00.000Z")],
      ["2", at("2026-12-03T11:30:00.000Z")]
    ])
    expect(Pages.work([talked, quiet], now, times)[0]?.items).toMatchObject([
      { id: "2", standing: { at: "2026-12-03T11:30:00.000Z" } },
      { id: "1", standing: { at: "2026-12-03T09:00:00.000Z" } }
    ])
  })

  test("a thread that is not a task has no state", () => {
    const note = { message: message({ id: "215", text: "a note" }), replies: 0, last: null }
    expect(Pages.taskPage(note, undefined, now).state).toBeNull()
  })
})
