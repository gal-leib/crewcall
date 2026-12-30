import { expect, test } from "bun:test"
import { Board, BoardError, Owner, Pr } from "@orchestration/core"
import type { WakeEvent } from "@orchestration/core/Domain"
import { isRunning } from "@orchestration/core/Proc"
import { Effect, Layer, Option } from "effect"
import { Ending, listen } from "../src/Listener.ts"
import { Job } from "../src/Registry.ts"
import { scenarioBoard } from "./ScenarioBoard.ts"
import { event, feed, feedRoot } from "./WakeFeed.ts"

const lead = "proj-lead"
const worker = "proj-worker"
const job = Job.cases.Worker.make({ task: "1" })
const linesOf = (end: typeof Ending.Type) => (Ending.guards.Wake(end) ? end.lines : [])

test("a lead receives the selected foreign mentions and one ordered burst across its parked and finished tasks", async () => {
  const foreign = event("3", "message.posted", "2", "author", "@both", "other")
  const posts = [
    foreign,
    event("4", "message.posted", "1", worker, "result"),
    event("5", "task.blocked", "1", worker),
    event("6", "message.posted", "4", worker, "late update")
  ]
  const roots = [feedRoot("2", "ready", "other"), feedRoot("1", "blocked"), feedRoot("4", "completed")]
  const recipients = { "3": [lead, "other-lead", worker] }
  for (const profile of [lead, "other-lead", worker]) {
    const mode = profile === worker ? job : Job.cases.Lead.make({ channels: [profile.replace("-lead", "")] })
    const end = await Effect.runPromise(
      listen({ job: mode, cursor: "2" }, profile).pipe(Effect.provide(feed(posts, roots, recipients, profile)))
    )
    expect(end._tag).toBe("Wake")
    expect(end.cursor).toBe("6")
    expect(end.log).toStartWith("WAKE mention thread=#2 ")
    expect(end.log).toEndWith(" cursor=3")
    expect(linesOf(end)).toContain("> @both")
    if (profile === lead) expect(linesOf(end)).toContain(`${worker} blocked the task.`)
  }
})

const merged = Owner.prMergedBlock(Owner.PrMerged.make({ pr: "acme/demo#2" }))
test.each([
  ["a merge", "completed", "since the lead completed the task: its own landing", `${merged}\n\n`, false],
  [
    "a merge",
    "ready",
    "on an open task: the director's own, or a landing that stopped after it",
    `${merged}\n\n`,
    true
  ],
  ["a merge", "blocked", "on a task held for review", `${merged}\n\n`, true],
  ["CI red", "completed", "even when the task was completed since", "", true],
  ["merge conflict", "completed", "even when the task was completed since", "", true]
] as const)("the follower's news for a lead: %s, task %s, %s", async (news, state, _, block, wakes) => {
  const line = `demo#2: ${news}`
  const events = [
    event("2", "message.posted", "1", Pr.profile, `${block}${line}`),
    // The director's note after it wakes the lead in every case: a notice that is skipped takes nothing with it.
    event("3", "message.posted", "1", null, "What is next?"),
    ...(state === "completed" ? [event("4", "task.completed", "1", lead)] : [])
  ]
  const end = await Effect.runPromise(
    listen({ job: Job.cases.Lead.make({ channels: ["proj"] }), cursor: "1" }, lead).pipe(
      Effect.provide(feed(events, [feedRoot("1", state)], { "2": [lead] }, lead))
    )
  )
  expect(linesOf(end).some((one) => one.includes(line))).toBe(wakes)
  expect(linesOf(end)).toContain("> What is next?")
})

test("a finished task stops a worker before polling or at its completion; a repeatedly refused wait fails at its original cursor", async () => {
  const finished = await Effect.runPromise(
    listen({ job, cursor: "3" }, worker).pipe(Effect.provide(feed([], [feedRoot("1", "completed")])))
  )
  expect([finished._tag, finished.cursor]).toEqual(["Stopped", "3"])
  const ending = await Effect.runPromise(
    listen({ job, cursor: "3" }, worker).pipe(
      Effect.provide(feed([event("4", "task.completed", "1", lead)], [feedRoot("1")]))
    )
  )
  expect([ending._tag, ending.cursor]).toEqual(["Stopped", "4"])
  let attempts = 0
  const mode = Job.cases.Lead.make({ channels: ["proj"] })
  const end = await Effect.runPromise(
    listen({ job: mode, cursor: "3" }, "monitor").pipe(
      Effect.provide(
        Layer.mock(Board, {
          me: Effect.succeed({ profile: "monitor", actor: "local:user:dev+monitor", principal: "local:user:dev" }),
          wait: (filters) => {
            if (filters.mentions) return Effect.never
            attempts += 1
            return Effect.fail(new BoardError({ operation: "wait", message: "bad credential", code: "unauthorized" }))
          }
        })
      )
    )
  )
  expect([end._tag, end.cursor, attempts]).toEqual(["Failed", "3", 2])
})

/** The lead's review card for the director on task #1, as the Board gives its block. */
const ownerCard = (cursor: string): WakeEvent => {
  const posted = event(cursor, "message.posted", "1", lead, "owner-review@2")
  return {
    ...posted,
    message: { id: cursor, channel: "proj", re: "1", blocks: [{ schema: "owner-review", version: 2, data: {} }] }
  }
}

test("a worker sleeps through its card for the director and their accept on its held task; its send-back wakes it once", async () => {
  const replies = (events: ReadonlyArray<WakeEvent>, state: "blocked" | "ready") => {
    const scenario = scenarioBoard(worker, {
      events,
      threads: [{ message: feedRoot("1", state), replies: [] }]
    })
    return scenario.layer
  }
  const held = [event("3", "task.blocked", "1", worker)]
  const card = [...held, ownerCard("4"), event("5", "message.posted", "1", null, "accepted")]
  const quiet = await Effect.runPromise(
    listen({ job, cursor: "2" }, worker).pipe(
      Effect.timeoutOption("200 millis"),
      Effect.provide(replies(card, "blocked"))
    )
  )
  expect(Option.isNone(quiet)).toBe(true)
  // A listener started after the hold reads it from the task as it is now.
  const later = await Effect.runPromise(
    listen({ job, cursor: "3" }, worker).pipe(
      Effect.timeoutOption("200 millis"),
      Effect.provide(replies(card, "blocked"))
    )
  )
  expect(Option.isNone(later)).toBe(true)

  // The send-back: a reply on the held task, then the unblock. One wake, for the unblock.
  const sendBack = [
    ...card,
    event("6", "message.posted", "1", lead, "fix the test"),
    event("7", "task.unblocked", "1", lead)
  ]
  const woken = await Effect.runPromise(
    listen({ job, cursor: "2" }, worker).pipe(Effect.provide(replies(sendBack, "ready")))
  )
  expect(woken._tag).toBe("Wake")
  expect(woken.log).toBe("WAKE task.unblocked thread=#1 by=proj-lead cursor=7")
  expect(linesOf(woken).slice(0, -1)).toEqual([
    "Board update · #1",
    "proj-lead lifted the hold.",
    "send-back: #6",
    "Catch up from your last message ID with `board read 1 --after <id>`."
  ])

  const working = [
    ...sendBack,
    event("8", "task.claimed", "1", worker),
    event("9", "message.posted", "1", lead, "also")
  ]
  const told = await Effect.runPromise(
    listen({ job, cursor: "7" }, worker).pipe(Effect.provide(replies(working, "ready")))
  )
  expect(told.log).toBe("WAKE message.posted thread=#1 by=proj-lead cursor=9")
  expect(linesOf(told)).not.toContain("> fix the test")
})

test("the launch note does not wake the worker that claimed its task after it; the next instruction does", async () => {
  const launched = [
    event("2", "message.posted", "1", lead, "Started: proj-worker on Claude."),
    event("3", "task.claimed", "1", worker),
    event("4", "message.posted", "1", worker, "Reading the code.")
  ]
  const from = { job, cursor: "1" }
  const cursors: Array<string> = []
  const quiet = await Effect.runPromise(
    listen(from, worker, { onCursor: (c) => cursors.push(c) }).pipe(
      Effect.timeoutOption("200 millis"),
      Effect.provide(feed(launched, [feedRoot("1")]))
    )
  )
  expect(Option.isNone(quiet)).toBe(true)
  expect(cursors.at(-1)).toBe("4")

  const told = await Effect.runPromise(
    listen(from, worker).pipe(
      Effect.provide(feed([...launched, event("5", "message.posted", "1", lead, "Also the README")], [feedRoot("1")]))
    )
  )
  expect(told.log).toBe("WAKE message.posted thread=#1 by=proj-lead cursor=5")
  expect(linesOf(told)).toContain("> Also the README")
  expect(linesOf(told)).not.toContain("> Started: proj-worker on Claude.")
})

test("a submission its lead completed in the same turn does not wake it, and the director's note on that task does", async () => {
  const submission = event("2", "task.blocked", "1", worker)
  const completion = event("4", "task.completed", "1", lead)
  const heard = (events: ReadonlyArray<WakeEvent>) =>
    Effect.runPromise(
      listen({ job: Job.cases.Lead.make({ channels: ["proj"] }), cursor: "1" }, lead).pipe(
        Effect.timeoutOption("200 millis"),
        Effect.provide(feed(events, [feedRoot("1", "completed")], {}, lead))
      )
    )
  expect(Option.isNone(await heard([submission, completion]))).toBe(true)
  const noted = await heard([submission, event("3", "message.posted", "1", null, "One more thing"), completion])
  expect(Option.map(noted, linesOf).pipe(Option.getOrElse(() => []))).toContain("> One more thing")
})

test("a worker whose task cannot be read hears every post on it, and the listener logs why", async () => {
  const scenario = scenarioBoard(worker, {
    events: [event("3", "task.blocked", "1", worker), event("4", "message.posted", "1", lead, "card")]
  })
  scenario.refusedReads.add("1")
  const notes: Array<string> = []
  const end = await Effect.runPromise(
    listen({ job, cursor: "2" }, worker, { note: (line) => Effect.sync(() => notes.push(line)) }).pipe(
      Effect.provide(scenario.layer)
    )
  )
  expect(end.log).toBe("WAKE message.posted thread=#1 by=proj-lead cursor=4")
  expect(notes).toEqual([expect.stringMatching(/^no view of task #1, so every post on it is heard: /)])
})

test("a worker whose task cannot be read is woken by its unblocking as before, naming nothing sent back", async () => {
  const scenario = scenarioBoard(worker, {
    events: [
      event("3", "task.blocked", "1", worker),
      event("4", "message.posted", "1", lead, "fix it"),
      event("5", "task.unblocked", "1", lead)
    ]
  })
  scenario.refusedReads.add("1")
  const end = await Effect.runPromise(listen({ job, cursor: "4" }, worker).pipe(Effect.provide(scenario.layer)))
  expect(end.log).toBe("WAKE task.unblocked thread=#1 by=proj-lead cursor=5")
  expect(linesOf(end).some((line) => line.startsWith("send-back:"))).toBe(false)
})

test("the registry rejects reused process IDs and a registration from before reboot", () => {
  const held = { pid: 10, started: "55", boot: "this-boot" }
  for (const [boot, start, expected] of [
    ["this-boot", "55", true],
    ["this-boot", "56", false],
    ["next-boot", "55", false]
  ] as const)
    expect(
      isRunning(
        held,
        () => boot,
        (pid) => (pid === held.pid ? start : undefined)
      )
    ).toBe(expected)
})

test("a lead's accept (unblock, then complete) stops the worker's listener: it is not woken", async () => {
  const accepted = scenarioBoard(worker, {
    events: [
      event("3", "task.blocked", "1", worker),
      ownerCard("4"),
      event("5", "message.posted", "1", null, "accepted"),
      event("6", "task.unblocked", "1", lead),
      event("7", "task.completed", "1", lead)
    ],
    // Read between the unblock and the completion: the burst still holds the end.
    threads: [{ message: feedRoot("1", "ready"), replies: [] }]
  })
  const end = await Effect.runPromise(listen({ job, cursor: "2" }, worker).pipe(Effect.provide(accepted.layer)))
  expect(end._tag).toBe("Stopped")
})

test("a park on a held task (unblock, park post, hold) does not wake the worker; a need met does", async () => {
  const parkBlock = event("5", "message.posted", "1", lead, "Parked")
  const parked = scenarioBoard(worker, {
    events: [
      event("3", "task.blocked", "1", worker),
      event("4", "task.unblocked", "1", lead),
      {
        ...parkBlock,
        message: { id: "5", channel: "proj", re: "1", blocks: [{ schema: "park", version: 1, data: {} }] }
      },
      event("6", "task.blocked", "1", lead)
    ],
    threads: [{ message: feedRoot("1", "blocked"), replies: [] }]
  })
  const quiet = await Effect.runPromise(
    listen({ job, cursor: "2" }, worker).pipe(Effect.timeoutOption("200 millis"), Effect.provide(parked.layer))
  )
  expect(Option.isNone(quiet)).toBe(true)

  const met = scenarioBoard(worker, {
    events: [event("7", "task.ready", "1", null)],
    threads: [{ message: feedRoot("1", "ready"), replies: [] }]
  })
  const woken = await Effect.runPromise(listen({ job, cursor: "6" }, worker).pipe(Effect.provide(met.layer)))
  expect(woken.log).toBe("WAKE task.ready thread=#1 by= cursor=7")
})
