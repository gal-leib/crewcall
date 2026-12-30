/**
 * The hook's listeners against a disposable Board: registry contention, Board restarts, and feed reconnection. One
 * Board for the file, a state database for each test: a listener starts from the Board's cursor then, so it hears
 * nothing of the tests before.
 */
import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { Board } from "@orchestration/core"
import type { WakeEvent } from "@orchestration/core/Domain"
import type { Subprocess } from "bun"
import { Effect, Fiber, Layer, Logger, ManagedRuntime, Queue, Stream } from "effect"
import { fileBoard, owner, ownerEnv, sleep, tempDir, until } from "../../../packages/core/test/LocalBoard.ts"
import { type Again, Job } from "../src/Registry.ts"
import { bound } from "../src/Sessions.ts"
import { migrate, registryIn, untilListening, WAKE_SH } from "./WakeFiles.ts"

const channel = "handoff"
const profile = "handoff-lead"
const worker = "handoff-worker"

const board = await fileBoard()
let stateDir: string
/** The state database the listeners register in. */
let database: string
type Listener = Subprocess<Blob, "ignore", "pipe">
const listeners: Array<Listener> = []
const cleanups: Array<() => Promise<void> | void> = []

beforeEach(async () => {
  stateDir = tempDir("wake-")
  database = Path.join(stateDir, "wake.db")
  await migrate(database)
})

/** A profile's wake registry in this test's database. */
const reg = (who: string) => registryIn(database)(who)
/** Whether no listener is registered for `who`, live or not. */
const unregistered = async (who = profile) => (await reg(who).current()) === undefined

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const listener of listeners.splice(0)) {
    // a failed test must not leave a listener running
    if (listener.exitCode === null) {
      listener.kill()
      await listener.exited
    }
  }
  Fs.rmSync(stateDir, { recursive: true, force: true })
})

// The Board, as the tests drive it.

const cursor = async () => String((await board.exec(undefined, "read", channel)).cursor)
const mention = (text: string, lead = profile) => `@[${owner}+${lead}] ${text}`

const createParkedTask = async () => {
  const task = String(
    (await board.exec(profile, "tasks", "create", channel, "Wait for Product", "--label", `wake=${profile}`)).task.id
  )
  await board.exec(profile, "tasks", "block", task, "Waiting for Product", "--kind", "park")
  return task
}

const claimedTask = async () => {
  const task = String(
    (await board.exec(profile, "tasks", "create", channel, "Do the job", "--label", `wake=${profile}`)).task.id
  )
  await board.exec(worker, "tasks", "claim", task, "--lease", "5m")
  return task
}

const wakeEnv = (extra: Record<string, string> = {}) => ({
  ...ownerEnv(),
  BOARD_URL: board.url,
  ORCH_DB: database,
  WAKE_BUN: process.execPath, // scripts/wake.sh runs this bun, whatever the machine has
  ...extra
})

const leading = (from: string, ...channels: Array<string>): Again => ({
  job: Job.cases.Lead.make({ channels: channels.length > 0 ? channels : [channel] }),
  cursor: from
})

/** Joins the session named as `who` to that profile. */
const join = (from: Again, who = profile) => reg(who).join(who, from)

/** The Stop hook of the session bound to `who`. */
const startListener = (who = profile): Listener => {
  const listener = Bun.spawn(["bash", WAKE_SH, "--hook"], {
    env: wakeEnv(),
    stdin: new Blob([JSON.stringify({ session_id: who, hook_event_name: "Stop" })]),
    stdout: "ignore",
    stderr: "pipe"
  })
  listeners.push(listener)
  return listener
}

const registered = (listener: Subprocess, who = profile) => untilListening(database, who, listener.pid)

/** The hook's exit status, and what it told the model. */
const finish = (listener: Listener): Promise<[number, string]> =>
  Promise.all([listener.exited, new Response(listener.stderr).text()])

const stopRegistered = (session: string) =>
  Bun.spawnSync(["bash", WAKE_SH, "--stop"], {
    env: wakeEnv({ BOARD_PROFILE: profile, CLAUDE_CODE_SESSION_ID: session }),
    stdout: "pipe"
  }).stdout.toString()

test("one wait covers several channels", async () => {
  const errands = String(
    (await board.exec("errands-lead", "tasks", "create", "errands", "Small job", "--label", "wake=errands-lead")).task
      .id
  )
  const task = await createParkedTask()
  await board.exec(undefined, "post", "elsewhere", "Not covered", "--label", "wake=elsewhere-lead")
  await join(leading(await cursor(), "errands", channel))
  await board.exec("errands-lead", "reply", errands, "Lead's own note")
  await board.exec(undefined, "reply", task, mention("Answer in the project"))
  await board.exec(undefined, "reply", errands, mention("Answer for the Errands", "errands-lead"))
  const [code, woke] = await finish(startListener())
  expect(code).toBe(2)
  expect(woke).toContain(`Board update · #${task}`)
  expect(woke).toContain(`Board update · #${errands}`)
  expect(woke).not.toContain("Lead's own note")
  expect(woke.match(/^Board update/gm)).toHaveLength(2)
  expect((await reg(profile).again())?.job).toEqual(leading("", "errands", channel).job)
}, 30000)

test("worker wakes when an edit adds a mention in another thread", async () => {
  const task = await claimedTask()
  const other = String((await board.exec(profile, "post", channel, "Another sample task")).message.id)
  const reply = String((await board.exec(profile, "reply", other, "A sample reply")).message.id)
  await join({ job: Job.cases.Worker.make({ task }), cursor: await cursor() }, worker)
  const listener = startListener(worker)
  await registered(listener, worker)
  await board.exec(profile, "edit", reply, mention("Take a look.", worker))
  const [code, woke] = await finish(listener)
  expect(code).toBe(2)
  expect(woke).toContain(`Board update · #${other}\nPost #${reply} edited.`)
}, 30000)

describe("one listener per profile", () => {
  test("starting several at once leaves exactly the newest registered; --stop ends it", async () => {
    await createParkedTask()
    await join(leading(await cursor()))
    const started = Array.from({ length: 3 }, () => startListener())
    const alive = () => started.filter((listener) => listener.exitCode === null && listener.signalCode === null)
    await until("one listener is left", () => alive().length <= 1)
    const [active] = alive()
    if (active === undefined) throw new Error("no listener left")
    await registered(active)
    for (const listener of started) {
      if (listener === active) continue
      const [code, told] = await finish(listener)
      // 143: replaced between its registration and its signal handlers, so the TERM itself ended it.
      expect([0, 143]).toContain(code)
      expect(told).toBe("")
    }
    expect(bound(database, profile)).toEqual({ profile })
    expect(stopRegistered(profile)).toContain(`stopped listener ${active.pid}`)
    expect(await finish(active)).toEqual([0, ""])
    expect(await unregistered()).toBe(true)
    expect(bound(database, profile)).toBeUndefined()
    expect(await reg(profile).cancel()).toContain("no listener")
  }, 60000)

  test("stop and rollback ignore stale listener identities", async () => {
    await createParkedTask()
    await join(leading(await cursor()))
    for (const column of ["started", "boot"] as const) {
      const listener = startListener()
      await registered(listener)
      const db = new Database(database)
      try {
        db.run(`UPDATE listeners SET ${column}=? WHERE profile=?`, [
          column === "started" ? "1" : "earlier-boot",
          profile
        ])
      } finally {
        db.close()
      }
      expect(await reg(profile).listening()).toBe(false)
      expect(await reg(profile).cancel()).toBe(`no listener for ${profile}`)
      if (column === "boot") {
        const fresh = startListener()
        await registered(fresh)
        expect(await reg(profile).listener()).toBe(fresh.pid)
      } else {
        const freshProfile = "fresh-lead"
        await join(leading(await cursor()), freshProfile)
        const fresh = startListener(freshProfile)
        await registered(fresh, freshProfile)
        const state = Path.join(import.meta.dir, "../src/state.ts")
        const stop = Bun.spawn([process.execPath, state, "stop-listeners"], {
          env: wakeEnv(),
          stdout: "pipe",
          stderr: "pipe"
        })
        const [code, err] = await Promise.all([stop.exited, new Response(stop.stderr).text()])
        expect({ code, err }).toEqual({ code: 0, err: "" })
        expect((await finish(fresh))[0]).toBe(0)
        expect(await unregistered(freshProfile)).toBe(true)
      }
      await sleep(200)
      expect(listener.exitCode).toBeNull()
      listener.kill("SIGTERM")
      await listener.exited
    }
  }, 30000)
})

test("wake survives a board restart", async () => {
  const task = await createParkedTask()
  await join(leading(await cursor()))
  const listener = startListener()
  await registered(listener)
  await sleep(700) // its wait on the Board opens
  await board.restart()
  await board.exec(undefined, "reply", task, mention("Answer after the restart"))
  const [code, woke] = await finish(listener)
  expect(code).toBe(2)
  expect(woke).toContain("Answer after the restart")
}, 60000)

describe("the watcher", () => {
  test("watcher tail reconnects after a board restart", async () => {
    const logs: Array<string> = []
    const runtime = ManagedRuntime.make(
      Layer.merge(Board.layerAs("monitor"), Logger.layer([Logger.make(({ message }) => logs.push(String(message)))]))
    )
    cleanups.push(() => runtime.dispose())
    const seen = await runtime.runPromise(Queue.unbounded<WakeEvent>())
    const tail = runtime.runFork(
      Effect.gen(function* () {
        const b = yield* Board
        yield* b.tail({ channel, label: ["wake"] }).pipe(Stream.runForEach((event) => Queue.offer(seen, event)))
      })
    )
    cleanups.push(() => runtime.runPromise(Fiber.interrupt(tail)))
    const posted = async (text: string) => {
      const id = String((await board.exec(undefined, "post", channel, text, "--label", "wake=x")).message.id)
      const deadline = Date.now() + 30000
      while (Date.now() < deadline) {
        const event = await runtime.runPromise(Queue.take(seen).pipe(Effect.timeout("15 seconds")))
        if (event.message?.id === id) return event
      }
      throw new Error(`the tail never saw ${text}`)
    }
    await until("the tail hears a post", async () => {
      await board.exec(undefined, "post", channel, "Before the restart", "--label", "wake=x")
      return (await runtime.runPromise(Queue.size(seen))) > 0
    })
    await board.restart()
    await posted("After the restart") // replayed from the last event if it lands before the tail reconnects
    expect(tail.pollUnsafe()).toBeUndefined() // the tail goes on: no exit
    // The tail's own reconnect (its feed is "events"), not another caller's.
    expect(logs.some((line) => line.includes("(events:") && line.includes("reconnecting"))).toBe(true)
  }, 60000)
})
