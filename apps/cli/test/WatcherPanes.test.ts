/** Run watcher lease and notification scenarios with a fixed clock and in-process Board, Rex and launch services. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { processCopies } from "@orchestration/agents/Copies"
import { NotFound, Rex, RexError, type RexEvent, Unavailable } from "@orchestration/agents/Rex"
import { Action, Board } from "@orchestration/core"
import { Profile, RexSessionId, SessionId } from "@orchestration/core/Ids"
import { type CheckSnapshot, Key } from "@orchestration/core/state/Checks"
import { DateTime, Deferred, Effect, Fiber, FileSystem, Layer, Option, PlatformError, PubSub, Stream } from "effect"
import { rexStandIn } from "../../../packages/agents/test/RexStandIn.ts"
import { blocked, message, stored, task as taskState } from "../../../packages/core/test/fixtures.ts"
import { launchRow, tokenRow } from "../../../packages/core/test/LaunchRows.ts"
import * as Watcher from "../src/Watcher.ts"
import { scenarioBoard } from "./ScenarioBoard.ts"
import { event } from "./WakeFeed.ts"
import {
  boardUrl,
  channel,
  lead,
  min,
  noon,
  pane,
  paneWatcher,
  rexEvent,
  type ScenarioOptions,
  worker,
  workerRow
} from "./WatcherScenario.ts"

let board: ReturnType<typeof scenarioBoard>
const cleanups: Array<() => Promise<void>> = []

beforeEach(() => {
  board = scenarioBoard("monitor", { now: noon })
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const task = (state: "claimed" | "blocked" = "claimed", lease = "2m") => {
  const root = message({
    id: "1",
    channel,
    labels: { wake: lead, pane },
    createdAt: new Date(noon - min).toISOString(),
    task:
      state === "blocked"
        ? blocked("review", "the result")
        : taskState("claimed", {
            claim: {
              actor: `local:user:dev+${worker}`,
              until: new Date(noon + Number.parseInt(lease, 10) * min).toISOString()
            }
          })
  })
  board.threads.set(root.id, { message: root, replies: [] })
  return root.id
}

const byMonitor = (id: string) => board.threads.get(id)?.replies.filter((reply) => reply.by.profile === "monitor") ?? []

const watcherFor = (options?: ScenarioOptions) => paneWatcher(board.layer, cleanups, options)

describe("the watcher holds a worker's lease while its pane lives", () => {
  test("a live worker's claim is renewed, as the worker; a dead pane's is not", async () => {
    const w = await watcherFor()
    const id = task()
    await w.start()
    await w.tend()
    expect(w.renews).toEqual([`${id} ${worker} 15m`])
    w.state.alive = false
    await w.tend()
    expect(w.renews).toHaveLength(1)
  }, 30000)

  test("a claim with most of its lease left is not renewed yet", async () => {
    const w = await watcherFor()
    task("claimed", "15m")
    await w.tend()
    expect(w.renews).toEqual([])
    await w.tend(noon + 6 * min) // a third of 15 minutes has passed
    expect(w.renews).toHaveLength(1)
  }, 30000)

  test("a claim read with no time is renewed, then again a third of a lease after that, not each minute", async () => {
    const w = await watcherFor()
    task()
    const untimed = (await w.open()).map((summary) => {
      const task = summary.message.task
      return !task?.claim
        ? summary
        : {
            ...summary,
            message: { ...summary.message, task: { ...task, claim: { actor: task.claim.actor } } }
          }
    })
    const now = noon
    await w.tend(now, untimed)
    await w.tend(now + min, untimed)
    expect(w.renews).toHaveLength(1)
    await w.tend(now + 6 * min, untimed)
    expect(w.renews).toHaveLength(2)
  }, 30000)

  test("Rex not answering leaves the lease and says so; a pane Rex no longer knows is gone", async () => {
    const w = await watcherFor()
    task()
    await w.start()
    w.state.fails = new Unavailable({ message: "rex: Unavailable" })
    await w.tend()
    expect(w.renews).toEqual([])
    expect(w.logs.filter((line) => line.startsWith("ERROR"))).toEqual([
      `ERROR rex did not answer for ${pane}: rex: Unavailable; its lease is left as it is`
    ])
    await w.tend() // said once until Rex answers again
    w.state.fails = new NotFound({ message: "rex: NotFound" })
    await w.tend()
    expect(w.renews).toEqual([])
    expect(w.logs.filter((line) => line.startsWith("ERROR"))).toHaveLength(1)
    delete w.state.fails
    await w.tend()
    expect(w.renews).toHaveLength(1)
  }, 30000)

  test("an answer of another shape is Rex not saying, not a pane that exited: the next live answer renews", async () => {
    const w = await watcherFor()
    const id = task()
    await w.start()
    w.state.answers = { process: { child: "claude" } }
    await w.tend()
    await w.tend()
    expect(w.renews).toEqual([])
    const errors = w.logs.filter((line) => line.startsWith("ERROR"))
    expect(errors).toHaveLength(1) // said once until Rex answers again
    expect(errors[0]).toBe(
      `ERROR rex did not answer for ${pane}: rex process: Expected object | null at ["child"]; ` +
        `answer "{\\"child\\":\\"claude\\"}"; its lease is left as it is`
    )
    delete w.state.answers
    await w.tend()
    expect(w.renews).toEqual([`${id} ${worker} 15m`])
  }, 30000)

  test("no renew for a held task: it has no claim", async () => {
    const w = await watcherFor()
    task("blocked")
    await w.tend()
    expect(w.renews).toEqual([])
  }, 30000)

  test("no renew for a claim that is not the pane's worker's", async () => {
    const w = await watcherFor({
      launch: launchRow({ block: pane, profile: Profile.make("someone-else"), runtime: "claude" })
    })
    task()
    await w.tend()
    expect(w.renews).toEqual([])
  }, 30000)
})

const exitOf = (block: string) =>
  rexEvent({ type: "session_event", payload: { event: { type: "child_exited", payload: { block_id: block } } } })
const closeOf = (block: string) =>
  rexEvent({
    type: "session_event",
    payload: { event: { type: "block_closed", payload: { block_id: block, reason: "request" } } }
  })
const labelsOn = (id: string, labels: Record<string, string>) => {
  const old = board.threads.get(id)
  if (!old) throw new Error(`unknown test task #${id}`)
  board.threads.set(id, { ...old, message: { ...old.message, labels } })
}

test("posts to a lead, Claude worker or Codex worker leave Rex to observe the pane", async () => {
  board.notes.push(message({ id: "99", channel, labels: { state: "current", wake: lead, pane: "block:lead" } }))
  for (const runtime of ["claude", "codex"] as const) {
    const id = task()
    const w = await watcherFor({ launch: launchRow({ block: pane, profile: Profile.make(worker), runtime }) })
    await w.start()
    expect(w.watcher.workers.has("block:lead")).toBe(false)
    for (const recipient of [lead, worker]) {
      const post = event("2", "message.posted", id, null, `@[local:user:dev+${recipient}] a new task`, channel)
      await w.run(w.watcher.onBoard(post))
      await w.run(w.watcher.onAny(post))
    }
    await w.tend(noon)
    await w.status("working", noon)
    await w.status("idle", noon + 1)
    expect(w.calls).toContain("process")
    expect(w.calls).toEqual(["process"])
    expect(board.attempts).toEqual([])
  }
})

test("a watcher retries a refused write and suppresses repeats until the next prompt", async () => {
  const id = task()
  const w = await watcherFor()
  await w.start()
  board.refusedWrites.add(id)
  const failure = await w.status("blocked", noon).then(
    () => "",
    (error: unknown) => String(error)
  )
  expect(failure).toContain("refused")
  board.refusedWrites.delete(id)
  await w.status("blocked", noon + 1)
  await w.status("blocked", noon + 2)
  expect(byMonitor(id).map((r) => r.text)).toEqual([expect.stringContaining(`+${lead}] BLOCKED`)])
  expect(board.attempts).toEqual([id, id])
  await w.status("working", noon + 3)
  await w.status("blocked", noon + 4)
  expect(byMonitor(id)).toHaveLength(2)
})

test("pane alerts follow a moved task and the channel note supplies its lead after an unlabelled start", async () => {
  const id = task()
  labelsOn(id, { pane })
  const w = await watcherFor()
  await w.start()
  await w.status("blocked", noon)
  expect(w.logs).toContain(`ERROR no lead to tell of BLOCKED on #${id}`)
  board.notes.push(message({ channel, labels: { state: "current", wake: lead } }))
  await w.start()
  await w.status("blocked", noon + 1)
  expect(byMonitor(id)[0]?.text).toContain(`+${lead}] BLOCKED:`)
  labelsOn(id, { wake: lead, pane: "block:replacement" })
  w.state.answers = { process: { last_exit: { exit_code: 1 } } }
  await w.run(w.watcher.onRex(exitOf(pane)))
  expect(w.watcher.workers.get(pane)).toBeUndefined()
  expect(w.watcher.workers.get("block:replacement")).toBe(id)
  expect(byMonitor(id).map((m) => m.text)).not.toContainEqual(expect.stringContaining("CRASHED"))
})

test("NO PROFILE distinguishes an unprofiled write from the director's app action and a worker asking in plain text", async () => {
  const id = task()
  const w = await watcherFor({ checks: true })
  await w.start()
  for (const [author, text] of [
    [
      null,
      Action.format({
        action: Action.Action.cases.NoteFromOwner.make({ text: "Wait." }),
        mention: `local:user:dev+${lead}`
      })
    ],
    [worker, "DECISION: What next?"],
    [null, "A raw write"]
  ] as const) {
    const posted = board.post(id, author, text, new Date(noon).toISOString())
    await w.run(
      w.watcher.onBoard({ ...event(posted.id, "message.posted", id, author), message: { ...posted, ...stored(text) } })
    )
  }
  expect(byMonitor(id).map((m) => m.text)).toEqual([expect.stringContaining(`+${lead}] NO PROFILE:`)])
})

test("BLOCKED survives restart until the task closes, and retired alerts are pruned", async () => {
  const retired = Key.cases.Unheard.make({ task: "9", who: "w", ref: "8" })
  let saved: typeof CheckSnapshot.Type = {
    seen: [{ key: retired, at: DateTime.makeUnsafe(0) }],
    alerted: [retired],
    panes: [Watcher.Said.cases.Idle.make({ task: "9" })]
  }
  const state: Watcher.CheckStore = {
    readChecks: Effect.sync(() => ({ seen: [...saved.seen], alerted: [...saved.alerted], panes: [...saved.panes] })),
    saveChecks: (snapshot) =>
      Effect.sync(() => {
        saved = snapshot
      })
  }
  const id = task()
  for (let i = 0; i < 2; i++) {
    const seen = await watcherFor({ state })
    await seen.start()
    await seen.status("blocked", noon)
    await seen.tend(noon)
  }
  expect(byMonitor(id)).toHaveLength(1)
  board.threads.delete(id)
  const last = await watcherFor({ state })
  await last.tend(noon)
  expect(saved).toEqual({ seen: [], alerted: [], panes: [] })
})

test("a failed thread read is retried on the next event", async () => {
  const id = task()
  const unseen = await watcherFor({ checks: true })
  board.refusedReads.add(id)
  await unseen.run(unseen.watcher.onBoard(event("3", "message.posted", id, worker)))
  expect(unseen.watcher.roots.has(id)).toBe(false)
  board.refusedReads.clear()
  await unseen.run(unseen.watcher.onBoard(event("4", "message.posted", id, worker)))
  expect(unseen.watcher.roots.get(id)?.labels.wake).toBe(lead)
})

test("a program exit while the watcher is reading its roots is heard after startup", async () => {
  const id = task()
  const w = await watcherFor()
  await w.run(
    Effect.scoped(
      Effect.gen(function* () {
        const q = yield* PubSub.unbounded<RexEvent>()
        const observed = yield* Deferred.make<void>()
        const base = board.service
        const layer = Layer.mock(Board, {
          ...base,
          tasks: (...args: Parameters<typeof base.tasks>) =>
            base.tasks(...args).pipe(Effect.tap(() => PubSub.publish(q, exitOf(pane)))),
          tail: () => Stream.never,
          reply: (...args: Parameters<typeof base.reply>) =>
            base.reply(...args).pipe(Effect.tap(() => Deferred.succeed(observed, undefined)))
        })
        const fiber = yield* Effect.forkScoped(
          Watcher.run({
            credentials: Option.none(),
            boardUrl: Option.some(boardUrl),
            hasCopy: () => Effect.succeed(false),
            channel,
            checks: false,
            log: () => {}
          }).pipe(
            Effect.provide(layer),
            Effect.provideService(
              Rex,
              rexStandIn({ events: Stream.fromPubSub(q), call: () => Effect.succeed('{"last_exit":{"exit_code":1}}') })
            )
          )
        )
        yield* Deferred.await(observed)
        yield* Fiber.interrupt(fiber)
      })
    )
  )
  expect(byMonitor(id)[0]?.text).toContain(`+${lead}] CRASHED`)
})

test("a ready pane reports CRASHED only when it exits", async () => {
  const id = task()
  const existing = board.threads.get(id)
  if (!existing) throw new Error("test task missing")
  board.threads.set(id, { message: { ...existing.message, task: taskState("ready") }, replies: [] })
  const w = await watcherFor({ checks: true })
  await w.start()
  await w.tend(noon + 30 * min)
  expect(byMonitor(id)).toEqual([])
  w.state.answers = { process: { last_exit: { exit_code: 1 } } }
  await w.run(w.watcher.onRex(exitOf(pane)))
  await w.run(w.watcher.onRex(exitOf(pane)))
  expect(byMonitor(id).map((m) => m.text)).toEqual([
    `@[local:user:dev+${lead}] CRASHED: worker pane ${pane} exited. Inspect #${id} and verify no worker is still running before any resume or relaunch. If uncertain, ask the director`
  ])
})

test("a moved pane stays quiet and a subsequent close raises CRASHED", async () => {
  const id = task()
  const w = await watcherFor()
  await w.start()
  const closed = closeOf(pane)

  await w.run(w.watcher.onRex(closed))
  expect(byMonitor(id)).toEqual([])

  w.state.fails = new NotFound({ message: "pane closed" })
  await w.run(w.watcher.onRex(closed))
  expect(byMonitor(id).map((reply) => reply.text)).toEqual([
    `@[local:user:dev+${lead}] CRASHED: worker pane ${pane} exited. Inspect #${id} and verify no worker is still running before any resume or relaunch. If uncertain, ask the director`
  ])
})

test("a pane found on the retry stays quiet", async () => {
  const id = task()
  let lookups = 0
  const w = await watcherFor({
    sessionOf: () =>
      Effect.suspend(() => {
        if (++lookups === 1) return Effect.fail(new RexError({ reason: new NotFound({ message: "pane missing" }) }))
        return Effect.succeed(RexSessionId.make("session:destination"))
      })
  })
  w.state.fails = new NotFound({ message: "moving" })
  await w.start()
  await w.run(w.watcher.onRex(closeOf(pane)))
  expect(lookups).toBe(2)
  expect(byMonitor(id)).toEqual([])
})

test("an unavailable Rex lookup is logged and deferred", async () => {
  const id = task()
  const w = await watcherFor()
  w.state.fails = new Unavailable({ message: "rex unavailable" })
  await w.start()
  await w.run(w.watcher.onRex(closeOf(pane)))
  expect(w.logs).toContain(`ERROR rex did not answer for ${pane}: rex unavailable; its lease is left as it is`)
  expect(byMonitor(id)).toEqual([])
})

test("an empty or malformed process answer and a restored copy defer an exit", async () => {
  const id = task()
  let restored = true
  const w = await watcherFor({ hasCopy: () => Effect.sync(() => restored) })
  await w.start()
  w.state.answers = { process: { last_exit: { exit_code: 1 } } }
  await w.tend()
  restored = false
  for (const process of [null, {}, { last_exit: {} }, { last_exit: "bad" }]) {
    w.state.answers = { process }
    await w.tend()
  }
  expect(byMonitor(id)).toHaveLength(0)
  w.state.answers = { process: { last_exit: { exit_code: 1 } } }
  await w.tend()
  await w.run(w.watcher.onRex(exitOf(pane)))
  expect(byMonitor(id)).toHaveLength(1)
})

test("a pane left at a shell is reported once it stays there, and its claim is not renewed", async () => {
  const id = task()
  const shell = { pid: 1, argv0: "-fish" }
  const atShell = { process: { last_exit: null, child: shell, foreground: shell } }
  let copy: Effect.Effect<boolean, PlatformError.PlatformError> = Effect.succeed(false)
  const w = await watcherFor({ hasCopy: () => Effect.suspend(() => copy) })
  await w.start()
  // Rex resumes the worker from the shell the first sweep finds.
  w.state.answers = atShell
  await w.tend(noon)
  w.state.answers = { process: { last_exit: null, child: shell, foreground: { pid: 2 } } }
  await w.tend(noon + min)
  expect(w.renews).toHaveLength(1)

  w.state.answers = atShell
  await w.tend(noon + 2 * min)
  await w.tend(noon + 2 * min + 1000)
  // Suspended in the shell, then a process table that cannot be read.
  copy = Effect.succeed(true)
  await w.tend(noon + 3 * min)
  copy = Effect.fail(PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "readFile" }))
  await w.tend(noon + 4 * min)
  expect(byMonitor(id)).toEqual([])
  copy = Effect.succeed(false)
  await w.tend(noon + 5 * min)
  await w.tend(noon + 30 * min)
  expect(byMonitor(id).map((reply) => reply.text)).toEqual([expect.stringContaining(`CRASHED: worker pane ${pane}`)])
  expect(w.renews).toHaveLength(1)
})

test("only the current worker on this Board can report a crash", async () => {
  const id = task()
  for (const launch of [
    workerRow(id, "http://other"),
    workerRow("2"),
    { ...workerRow(), profile: Profile.make("panes-other") }
  ]) {
    const w = await watcherFor({ launch })
    w.state.answers = { process: { last_exit: { exit_code: 1 } } }
    await w.tend()
  }
  expect(byMonitor(id)).toHaveLength(0)
})

const saved = SessionId.make("01234567-89ab-4123-8123-0123456789ab")
const different = SessionId.make("22222222-2222-4222-8222-222222222222")
const credential = () => {
  const row = workerRow()
  const rex_session = Option.some(RexSessionId.make("session:worker"))
  const held = tokenRow({ task: row.task, profile: row.profile, channel: row.channel, board: boardUrl, rex_session })
  const launch = launchRow({
    ...row,
    agent_session: Option.some(saved),
    runtime: "codex",
    rex_session,
    token_hash: Option.some(held.hash),
    argv: ["codex", "-p", `board-${worker}`, "start"],
    env: { ...row.env, PATH: held.path }
  })
  const retired: Array<string> = []
  const credentials: Watcher.Credentials = {
    token: () => Effect.sync(() => (retired.length ? Option.none() : Option.some(held))),
    retireWorkerToken: (worker) => Effect.sync(() => retired.push(worker.block) === 1)
  }
  return { launch, credentials, retired }
}

test("only two explicit exits in the recorded session can retire a worker", async () => {
  task()
  const { launch, credentials, retired } = credential()
  const stopped = { last_exit: { exit_code: 0 } }
  for (const row of [
    launchRow({ ...launch, runtime: "claude" }),
    { ...launch, rex_session: Option.none() },
    { ...launch, env: { BOARD_URL: boardUrl } },
    { ...launch, argv: [] },
    { ...launch, argv: ["codex", "-p", "board-other-agent"] },
    { ...launch, argv: ["codex", "resume", "bad", "-p", `board-${worker}`] },
    { ...launch, argv: ["codex", "resume", saved.toUpperCase(), "-p", `board-${worker}`] },
    { ...launch, argv: ["codex", "resume", different, "-p", `board-${worker}`] },
    { ...launch, agent_session: Option.none(), argv: ["codex", "resume", saved, "-p", `board-${worker}`] }
  ]) {
    const w = await watcherFor({ launch: row, credentials })
    w.state.answers = { process: stopped }
    await w.tend()
  }
  const moved = await watcherFor({
    launch,
    credentials,
    sessionOf: () => Effect.succeed(RexSessionId.make("session:other"))
  })
  moved.state.answers = { process: stopped }
  await moved.tend()
  const absent = await watcherFor({ launch, credentials })
  absent.state.fails = new NotFound({ message: "gone" })
  await absent.tend()
  const w = await watcherFor({
    launch,
    credentials,
    hasCopy: () =>
      Effect.sync(() => {
        w.state.answers = { process: { last_exit: { exit_code: "0" } } }
        return false
      })
  })
  w.state.answers = { process: stopped }
  await w.tend()
  expect(w.calls).toEqual(["process", "process"])
  expect(retired).toEqual([])
})

test("a refused notice retries after retirement without a second write to credentials", async () => {
  const id = task()
  const { launch, credentials, retired } = credential()
  const w = await watcherFor({ launch, credentials })
  w.state.answers = { process: { last_exit: { exit_code: -1 } } }
  board.refusedWrites.add(id)
  await w.tend()
  expect(retired).toEqual([pane])
  w.launches.set(pane, { ...launch, token_hash: Option.none() })
  board.refusedWrites.clear()
  await w.tend()
  await w.tend()
  expect(retired).toEqual([pane])
  expect(board.attempts).toEqual([id, id])
  expect(byMonitor(id)).toHaveLength(1)
})

test("visible Codex flags and thread ids veto watcher retirement without broadening manual close", async () => {
  const id = task()
  const { launch, credentials, retired } = credential()
  const dir = mkdtempSync(join(tmpdir(), "survivor-"))
  try {
    const proc = join(dir, "1")
    mkdirSync(proc)
    const scan = (mode: "launch" | "codex") =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const copies = yield* processCopies(fs, dir, mode)(launch.agent_session, launch.profile)
        return copies.length > 0
      }).pipe(Effect.provide(BunServices.layer))
    const w = await watcherFor({ launch, credentials, hasCopy: () => scan("codex") })
    w.state.answers = { process: { last_exit: { exit_code: 0 } } }
    const name = `board-${worker}`
    for (const [args, env] of [
      [["--profile", name], "PATH=/usr/bin"],
      [[`--profile=${name}`], "PATH=/usr/bin"],
      [["--no-alt-screen", "-p", name], "PATH=/usr/bin"],
      [[`-p${name}`], "PATH=/usr/bin"],
      [["-p", "board-other-worker"], `CODEX_THREAD_ID=${saved.toUpperCase()}`]
    ] satisfies Array<[Array<string>, string]>) {
      writeFileSync(join(proc, "cmdline"), ["codex", ...args, "go", ""].join("\0"))
      writeFileSync(join(proc, "environ"), env + "\0")
      await w.tend()
      expect(retired).toEqual([])
      expect(board.attempts).toEqual([])
      expect(await Effect.runPromise(scan("launch"))).toBe(false)
    }
    // A manual launch goes by the profile where a launch writes it, whatever the rest of the line says.
    for (const args of [
      ["-p", name, "--profile", "board-other-worker"],
      ["resume", "not-a-session", "-p", name]
    ]) {
      writeFileSync(join(proc, "cmdline"), ["codex", ...args, ""].join("\0"))
      writeFileSync(join(proc, "environ"), "PATH=/usr/bin\0")
      expect(await Effect.runPromise(scan("launch"))).toBe(true)
    }
    writeFileSync(join(proc, "cmdline"), ["codex", "--profile", name + "-other", "go", ""].join("\0"))
    writeFileSync(join(proc, "environ"), `CODEX_THREAD_ID=${different}\0`)
    await w.tend()
    expect(retired).toEqual([pane])
    expect(board.attempts).toEqual([id])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a delivered notice allows a later retirement only when all denied reads are unrelated", async () => {
  const id = task()
  const row = workerRow()
  const session = Option.getOrThrow(row.agent_session)
  const dir = mkdtempSync(join(tmpdir(), "copies-"))
  try {
    const proc = join(dir, "1")
    mkdirSync(proc)
    const env = join(proc, "environ")
    writeFileSync(env, "BOARD_PROFILE=other\0")
    chmodSync(env, 0)
    const hasCopy: Watcher.WatcherOptions["hasCopy"] = (worker) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const copies = yield* processCopies(fs, dir, worker.runtime)(worker.agent_session, worker.profile)
        return copies.length > 0
      }).pipe(Effect.provide(BunServices.layer))
    for (const agent_session of [row.agent_session, Option.none()]) {
      const visible = await watcherFor({ launch: { ...row, runtime: "codex", agent_session }, hasCopy })
      visible.state.answers = { process: { last_exit: { exit_code: 0 } } }
      for (const args of ["-p", "resume\0different-session\0-p"]) {
        writeFileSync(join(proc, "cmdline"), `codex\0${args}\0board-${worker}\0go\0`)
        await visible.tend()
      }
    }
    expect(board.attempts).toEqual([])
    const { launch, credentials, retired } = credential()
    const w = await watcherFor({ launch, credentials, hasCopy })
    writeFileSync(join(proc, "cmdline"), "codex\0other\0")
    w.state.answers = { process: { last_exit: { exit_code: 1 } } }
    await w.start()
    await w.run(w.watcher.onRex(exitOf(pane)))
    await w.tend()
    expect(w.logs.join(" ")).toContain("cannot rule out")
    expect(byMonitor(id).map((m) => m.text)).toEqual([
      expect.stringContaining("verify no worker is still running before any resume or relaunch")
    ])
    for (const args of [
      ["resume", saved, "-p", "board-other-worker"],
      ["resume", saved.toUpperCase(), "-p", "board-other-worker"],
      ["-p", `board-${worker}`]
    ]) {
      writeFileSync(join(proc, "cmdline"), ["codex", ...args, "go", ""].join("\0"))
      await w.tend()
    }
    expect(board.attempts).toEqual([id])
    for (const args of [
      [],
      ["-p"],
      ["-p", "board-"],
      ["-p", "board-invalid"],
      ["resume", "bad", "-p", "board-other-worker"],
      ["-p", "board-other-worker", "--profile", `board-${worker}`]
    ]) {
      writeFileSync(join(proc, "cmdline"), ["codex", ...args, ""].join("\0"))
      await w.tend()
    }
    writeFileSync(join(proc, "cmdline"), "codex\0-p\0board-other-worker\0go\0")
    chmodSync(join(proc, "cmdline"), 0)
    await w.tend()
    expect(retired).toEqual([])
    chmodSync(join(proc, "cmdline"), 0o600)
    writeFileSync(join(proc, "cmdline"), "codex\0-p\0board-other-worker\0--profile\0board-third-worker\0go\0")
    await w.tend()
    expect(retired).toEqual([])
    writeFileSync(join(proc, "cmdline"), "codex\0-p\0board-other-worker\0go\0")
    await w.tend()
    expect(retired).toEqual([pane])
    expect(board.attempts).toEqual([id])
    const other = await watcherFor({ hasCopy })
    other.state.answers = w.state.answers
    writeFileSync(join(proc, "cmdline"), `codex\0resume\0${session}\0`)
    await other.tend()
    writeFileSync(join(proc, "cmdline"), "codex\0other\0")
    chmodSync(env, 0o600)
    writeFileSync(env, `BOARD_PROFILE=${worker}\0REX_BLOCK=block:restored\0`)
    await other.tend()
    expect(board.attempts).toEqual([id])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("without BOARD_URL a live lease renews but an exit cannot be attributed", async () => {
  const id = task()
  const w = await watcherFor({ boardUrl: Option.none() })
  await w.start()
  await w.tend()
  expect(w.renews).toHaveLength(1)
  w.state.answers = { process: { last_exit: { exit_code: 0 } } }
  await w.tend()
  await w.run(w.watcher.onRex(exitOf(pane)))
  expect(byMonitor(id)).toHaveLength(0)
})

for (const change of ["pane", "hold", "assignment"]) {
  test(`a ${change} change during the copy scan leaves the notice key unused`, async () => {
    const id = task()
    const original = board.threads.get(id)
    if (!original) throw new Error("missing task")
    let changed = false
    const { launch, credentials, retired } = credential()
    const w = await watcherFor({
      launch,
      credentials,
      hasCopy: () =>
        Effect.sync(() => {
          if (!changed) {
            changed = true
            if (change === "pane") labelsOn(id, { wake: lead, pane: "block:new" })
            else {
              const task =
                change === "hold"
                  ? blocked("review", "review requested")
                  : taskState("ready", { for: "local:user:dev+panes-other" })
              board.threads.set(id, { ...original, message: { ...original.message, task } })
            }
          }
          return false
        })
    })
    w.state.answers = { process: { last_exit: { exit_code: 0 } } }
    await w.tend()
    expect(w.calls).toEqual(["process", "process"])
    expect(board.attempts).toEqual([])
    expect(retired).toEqual([])
    board.threads.set(id, original)
    await w.tend()
    expect(retired).toEqual([pane])
    expect(byMonitor(id)).toHaveLength(1)
  })
}
