import { describe, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { Board, BoardError } from "@orchestration/core"
import { BoardId, Channel, Cursor, Profile } from "@orchestration/core/Ids"
import { SessionAgent } from "@orchestration/core/LaunchRecord"
import { Deferred, Effect, Fiber, Layer, Option } from "effect"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"
import { agentOf } from "../src/Agent.ts"
import { agentOfRow } from "../src/LaunchedAgent.ts"
import { failureNotice, hookCursor, listen, obsoleteWorker, startOf, waitForFloor } from "../src/Listener.ts"
import { Job } from "../src/Registry.ts"
import { sessionsAbove } from "../src/Sessions.ts"
import { event, feed, feedRoot } from "./WakeFeed.ts"
import { migrate, onWake, workerLaunch, writeLaunch } from "./WakeFiles.ts"

const lead = "proj-lead"
const worker = "proj-worker"
const onTask = (task: string, cursor: string) => ({ job: Job.cases.Worker.make({ task }), cursor })
const leadOf = (channels: ReadonlyArray<string>) => Job.cases.Lead.make({ channels })
describe("the hook's session and saved cursor", () => {
  test("a session started inside another runs under two sessions", () => {
    const tree: Record<number, { name: string; parent: number }> = {
      40: { name: "sh", parent: 30 },
      30: { name: "codex", parent: 20 },
      20: { name: "bash", parent: 10 },
      10: { name: "codex", parent: 5 },
      5: { name: "claude", parent: 2 },
      2: { name: "herdr-core", parent: 1 }
    }
    const read = (pid: number) => (tree[pid] === undefined ? undefined : { ...tree[pid], started: "1" })
    expect(sessionsAbove(40, read)).toBe(3)
    expect(sessionsAbove(20, read)).toBe(2)
    expect(sessionsAbove(10, read)).toBe(2)
    expect(sessionsAbove(2, read)).toBe(0)
    expect(sessionsAbove(99, read)).toBe(0)
  })

  test("it goes on from the profile's last listener when that did the same job, else from its launch", () => {
    const launched = SessionAgent.cases.Worker.make({
      profile: Profile.make(worker),
      task: BoardId.make("12"),
      since: Option.some(Cursor.make("40"))
    })
    const job = Job.cases.Worker.make({ task: "12" })
    expect(startOf(launched, onTask("12", "55"))).toEqual({ job, cursor: "55" })
    // The profile's last listener was on another task, or a lead's: the launch says.
    expect(startOf(launched, onTask("9", "55"))).toEqual({ job, cursor: "40" })
    expect(startOf(launched, { job: leadOf(["proj"]), cursor: "55" })).toEqual({ job, cursor: "40" })
    expect(startOf(launched, undefined)).toEqual({ job, cursor: "40" })
    expect(
      startOf(
        SessionAgent.cases.Worker.make({
          profile: Profile.make(worker),
          task: BoardId.make("12"),
          since: Option.none()
        }),
        undefined
      )
    ).toEqual({ job })
    // A lead keeps the channels its last listener had: it widens them with lead.sh join.
    const leading = SessionAgent.cases.Lead.make({
      profile: Profile.make(lead),
      channel: Channel.make("proj"),
      since: Option.some(Cursor.make("40"))
    })
    const wider = { job: leadOf(["proj", "other"]), cursor: "55" }
    expect(startOf(leading, wider)).toEqual(wider)
    // A session bound by hand has only its last listener.
    const bound = SessionAgent.cases.Bound.make({ profile: Profile.make(lead) })
    expect(startOf(bound, { job: leadOf(["proj"]), cursor: "55" })).toEqual({
      job: leadOf(["proj"]),
      cursor: "55"
    })
    expect(startOf(bound, undefined)).toBeUndefined()
  })
})

test("a hook's launch or binding identifies the job and its first unread cursor", () => {
  const session = "11111111-2222-4333-8444-555555555555"
  for (const fixed of [session, null]) {
    for (const role of ["lead", "worker"] as const) {
      const row = {
        role,
        profile: role === "worker" ? worker : lead,
        channel: "proj",
        task: "12",
        cursor: "40",
        agent_session: fixed,
        closed_at: null
      }
      const who = agentOfRow(row, session)
      expect(who && SessionAgent.guards[role === "worker" ? "Worker" : "Lead"](who)).toBe(true)
      if (who)
        expect(startOf(who, undefined)).toEqual({
          job: role === "worker" ? onTask("12", "40").job : leadOf(["proj"]),
          cursor: "40"
        })
      expect(agentOfRow(row, "99999999-2222-4333-8444-555555555555") !== undefined).toBe(fixed === null)
    }
  }
})

test("a bound session resumes its own job and an unbound nested session cannot inherit the pane's launch", async () => {
  const dir = repoTestDir("hook-binding-")
  try {
    const at = { database: Path.join(dir, "state.db") }
    const pane = "block:01a2feed-0000-7000-8000-000000000001"
    const session = crypto.randomUUID()
    const env = { REX_BLOCK: pane }
    expect(await agentOf(session, env, at, () => false)).toBeUndefined()
    expect(Fs.existsSync(at.database)).toBe(false)
    const broken = Path.join(dir, "broken.db")
    Fs.writeFileSync(broken, "invalid database")
    expect(await agentOf(session, env, { database: broken }, () => false)).toBeUndefined()
    await migrate(at.database)
    expect(await agentOf(session, env, at, () => false)).toBeUndefined()
    writeLaunch(at.database, pane, session, workerLaunch({ profile: worker, task: "12", cursor: "40" }))
    const launched = await agentOf(session, env, at, () => false)
    expect(launched && SessionAgent.guards.Worker(launched)).toBe(true)
    expect(await agentOf(session, env, at, () => true)).toBeUndefined()
    const bound = crypto.randomUUID()
    await onWake(at.database)((wake) => wake.bind(bound, lead))
    const who = await agentOf(bound, env, at, () => true)
    const saved = { job: leadOf(["proj", "other"]), cursor: "50" }
    expect(who && startOf(who, saved)).toEqual(saved)
    expect(await agentOf(crypto.randomUUID(), {}, at)).toBeUndefined()
  } finally {
    Fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the first hook records the head before listening; a saved cursor skips the lookup", async () => {
  const calls: Array<string> = []
  const board = Layer.mock(Board, {
    head: Effect.sync(() => {
      calls.push("head")
      return "12"
    })
  })
  const remember = (first: string) =>
    Effect.sync(() => {
      calls.push(first)
    })
  expect(await Effect.runPromise(hookCursor(Option.some("7"), remember).pipe(Effect.provide(board)))).toBe("7")
  expect(calls).toEqual([])
  expect(await Effect.runPromise(hookCursor(Option.none(), remember).pipe(Effect.provide(board)))).toBe("12")
  expect(calls).toEqual(["head", "12"])
})

test("own posts are skipped and the whole backlog forms one wake after the floor", async () => {
  const messages = [
    event("2", "message.posted", "1", worker),
    event("3", "message.posted", "1", lead),
    event("4", "task.unblocked", "1", lead)
  ]
  const cursors: Array<string> = []
  const end = await Effect.runPromise(
    listen({ job: onTask("1", "1").job, cursor: "1" }, worker, { onCursor: (c) => cursors.push(c) }).pipe(
      Effect.provide(feed(messages, [feedRoot("1")]))
    )
  )
  expect(end._tag).toBe("Wake")
  expect(end.cursor).toBe("4")
  expect(cursors).toContain("2")
  expect(end.log).toBe("WAKE task.unblocked thread=#1 by=proj-lead cursor=4")
  let now = 450
  await waitForFloor(now, async (ms) => {
    now += ms
  })
  expect(now).toBe(3000)
  await waitForFloor(now, async (ms) => {
    expect(ms).toBe(0)
  })
})

test("a stale worker leaves a finished or moved task alone, including when its profile now holds another job", () => {
  const old = feedRoot("1", "completed")
  const fresh = feedRoot("2")
  for (const [m, block, expected] of [
    [old, "old", "completed"],
    [{ ...fresh, labels: { pane: "new" } }, "old", "in pane new"],
    [fresh, "new", undefined]
  ] as const) {
    expect(obsoleteWorker(m, Option.some(block))).toEqual(Option.fromUndefinedOr(expected))
  }
})

test("a failed wait keeps its cursor; a short outage retries in silence and a sustained failure or daily renewal wakes", async () => {
  const end = await Effect.runPromise(
    listen({ job: leadOf(["proj"]), cursor: "7" }, lead).pipe(
      Effect.provide(
        Layer.mock(Board, { wait: () => Effect.fail(new BoardError({ operation: "wait", message: "unavailable" })) })
      )
    )
  )
  expect(end._tag).toBe("Failed")
  expect(end.cursor).toBe("7")
  expect(end.log).toContain("unavailable")
  const since = Date.parse("2026-12-04T10:00:00Z")
  for (const [count, seconds] of [
    [0, 900],
    [1, 1800],
    [2, 3600],
    [6, 28800]
  ] as const) {
    const due = since + seconds * 1000
    const detail = end.log
    expect(failureNotice(since, due - 1, 900, count, detail)).toEqual(Option.none())
    expect(Option.getOrThrow(failureNotice(since, due, 900, count, detail)).join("\n")).toContain("unavailable")
  }
})

test("interrupting a read before deciding an event leaves the acknowledged cursor behind that event", async () => {
  const read = Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const reported: Array<string> = []
    const layer = Layer.mock(Board, {
      wait: () => Effect.succeed(event("9", "message.posted", "5", worker)),
      poll: () => Effect.succeed({ events: [], cursor: "9" }),
      thread: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
    })
    const fiber = yield* Effect.forkChild(
      listen({ job: leadOf(["proj"]), cursor: "7" }, lead, { onCursor: (c) => reported.push(c) }).pipe(
        Effect.provide(layer)
      )
    )
    yield* Deferred.await(entered)
    yield* Fiber.interrupt(fiber)
    return reported
  })
  expect(await Effect.runPromise(read)).toEqual(["7"])
})
