/**
 * The listener an agent's Stop hook starts (`wake.ts --hook`, Claude Code's or Codex's), end to end: which sessions it listens for, where
 * it starts, what it hands the model, and that only news from the Board ends it with the status that starts a turn.
 * A throwaway local Board holds the tasks; the registry and launch.sh's records are throwaway directories.
 */

import { Database } from "bun:sqlite"
import { afterAll, beforeAll, beforeEach, describe, expect, onTestFinished, test as bunTest } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { Profile } from "@orchestration/core/Ids"
import { State } from "@orchestration/core/State"
import { stateVersion, versionOf } from "@orchestration/core/state/Database"
import type { Subprocess } from "bun"
import { DateTime, Option, Predicate } from "effect"
import { fileBoard, ownerEnv, sleep, tempDir, until } from "../../../packages/core/test/LocalBoard.ts"
import { agentOf } from "../src/Agent.ts"
import { Job } from "../src/Registry.ts"
import {
  atVersion,
  type Launched,
  leadLaunch,
  listenerLog,
  logRows,
  migrate,
  onState,
  onWake,
  registryIn,
  untilListening,
  WAKE,
  WAKE_SH,
  workerLaunch,
  writeLaunch
} from "./WakeFiles.ts"

const channel = "hooked"
const lead = "hooked-lead"
const worker = "hooked-worker"
const pane = "block:01a2feed-0000-7000-8000-000000000001"
const session = "11111111-2222-4333-8444-555555555555"
/** A second pane and its session, for a profile that moved. */
const otherPane = "block:01a2feed-0000-7000-8000-000000000002"
const otherSession = "99999999-2222-4333-8444-555555555555"

type Hook = Subprocess<"pipe", "pipe", "pipe">

const board = await fileBoard()
let state: string
let database: string

const processes = new AsyncLocalStorage<{ closed: boolean; children: Array<Subprocess> }>()
const liveGroups = new Set<Subprocess>()

const killGroup = (child: Subprocess) => {
  try {
    process.kill(-child.pid, "SIGKILL")
  } catch (error) {
    if (!Predicate.hasProperty(error, "code") || error.code !== "ESRCH") throw error
  }
}

const stopGroups = (children: Iterable<Subprocess>): Array<Subprocess> => {
  const stopped: Array<Subprocess> = []
  for (const child of children) {
    try {
      killGroup(child)
      liveGroups.delete(child)
      stopped.push(child)
    } catch (error) {
      console.error(`WakeHook test teardown could not kill process group ${child.pid}`, error)
    }
  }
  return stopped
}

const onExit = () => {
  stopGroups(liveGroups)
}

// Bun skips test finalizers when interrupted, and detached groups do not inherit the signal.
const stopForSignal = (signal: "SIGINT" | "SIGTERM") => {
  onExit()
  process.kill(process.pid, signal)
}
const onInterrupt = () => stopForSignal("SIGINT")
const onTerminate = () => stopForSignal("SIGTERM")

const test = (name: string, body: () => void | Promise<unknown>, timeout?: number) =>
  bunTest(
    name,
    () => {
      const folder = state
      const owned = { closed: false, children: new Array<Subprocess>() }
      onTestFinished(async () => {
        owned.closed = true
        const stopped = stopGroups(owned.children)
        await Promise.allSettled(stopped.map((child) => child.exited))
        Fs.rmSync(folder, { recursive: true, force: true })
      })
      return processes.run(owned, body)
    },
    timeout
  )

const spawn = <
  const In extends Bun.SpawnOptions.Writable,
  const Out extends Bun.SpawnOptions.Readable,
  const Err extends Bun.SpawnOptions.Readable
>(
  command: Array<string>,
  options: Bun.SpawnOptions.SpawnOptions<In, Out, Err>
): Subprocess<In, Out, Err> => {
  const owned = processes.getStore()
  // Bun can finish a timed-out test while its async body is still unwinding.
  if (owned === undefined || owned.closed) throw new Error("test process scope is closed")
  // The shell and hook must stay in the stand-in's group even after the stand-in dies.
  const child = Bun.spawn(command, { ...options, detached: true })
  owned.children.push(child)
  liveGroups.add(child)
  return child
}

beforeAll(() => {
  process.once("SIGINT", onInterrupt)
  process.once("SIGTERM", onTerminate)
  process.once("exit", onExit)
})
afterAll(() => {
  if (liveGroups.size === 0) {
    process.off("SIGINT", onInterrupt)
    process.off("SIGTERM", onTerminate)
    process.off("exit", onExit)
  }
})

beforeEach(async () => {
  state = tempDir("hook-state-")
  database = Path.join(state, "orchestration", "state.db")
  await migrate(database)
})

/** A profile's wake registry in this test's database. */
const reg = (who: string) => registryIn(database)(who)

const cursor = async (): Promise<string> => String((await board.exec(undefined, "read", channel)).cursor)

/** launch.sh's launch of a pane: this test's own, or `at` with the session `as`. */
const launched = (launch: Launched, at = pane, as = session) => writeLaunch(database, at, as, launch)

const claimedTask = async (): Promise<string> => {
  const task = String(
    (
      await board.exec(
        lead,
        "tasks",
        "create",
        channel,
        "Do the job",
        "--label",
        `wake=${lead}`,
        "--label",
        "task-format=v1"
      )
    ).task.id
  )
  await board.exec(worker, "tasks", "claim", task, "--lease", "5m")
  return task
}

/**
 * The hook as Claude Code or Codex runs it at a Stop: its input on stdin, the pane's environment, and no
 * BOARD_PROFILE.
 */
const hook = (
  input: Record<string, unknown> = {},
  env: Record<string, string> = {},
  mode: Array<string> = []
): Hook => {
  const child = spawn([process.execPath, WAKE, "--hook", ...mode], {
    env: {
      ...ownerEnv(),
      BOARD_URL: board.url,
      XDG_STATE_HOME: state,
      ORCH_DB: database,
      REX_BLOCK: pane,
      ...env
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe"
  })
  void child.stdin.write(`${JSON.stringify({ session_id: session, hook_event_name: "Stop", ...input })}\n`)
  void child.stdin.end()
  return child
}

const listening = (child: { readonly pid: number }, who: string) => untilListening(database, who, child.pid)

/** How it ended: its status, and what it left on stderr (the model's) and stdout. */
const ended = async (child: Subprocess<Bun.SpawnOptions.Writable, "pipe", "pipe">) => {
  const [code, err, out] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text()
  ])
  return { code, err, out }
}

const log = (who: string) => listenerLog(database, who)

/** Where a worker's listener on `task` stopped, as its wake point records it. */
const onTask = (task: string, at: string) => ({ job: Job.cases.Worker.make({ task }), cursor: at })

test("Codex's installed path runs the hook", async () => {
  const installed = Path.join(state, "orch-hooks")
  Fs.symlinkSync(WAKE_SH, installed)
  launched(leadLaunch({ profile: lead, runtime: "codex" }))
  const run = (...modes: Array<string>) =>
    ended(
      spawn([installed, "wake", "--hook", ...modes], {
        env: { ...ownerEnv(), ORCH_DB: database, REX_BLOCK: pane },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe"
      })
    )
  expect(await run("--workers")).toEqual({ code: 0, err: "", out: "" })
  // A typo in the hook's command starts no turn.
  for (const modes of [["--queu"], ["--workers", "--queue"]])
    expect(await run(...modes)).toMatchObject({ code: 1, err: expect.stringContaining("usage: wake.sh --hook") })
}, 60000)

describe("against a running Board", () => {
  describe("a launched worker", () => {
    test("is woken at its task's next reply, and the turn after a woken turn listens again", async () => {
      const task = await claimedTask()
      launched(workerLaunch({ profile: worker, task, channel, cursor: await cursor() }))
      const first = hook()
      await listening(first, worker)
      const posted = String((await board.exec(lead, "reply", task, "Use the other table")).message.id)
      const woke = await ended(first)
      expect(woke.code).toBe(2) // what starts the session's next turn
      expect(woke.out).toBe("")
      const lines = woke.err.trimEnd().split("\n")
      expect(lines).toEqual([
        "Normal Board wake.",
        `Board update · #${task}`,
        `Post #${posted} from ${lead}`,
        "> Use the other table",
        `Catch up from your last message ID with \`board read ${task} --after <id>\`.`,
        "Act on the current state. Skip routine narration. If already handled, finish silently."
      ])
      const registry = reg(worker)
      expect(await registry.listening()).toBe(false)
      const at = await cursor()
      expect(Number(at)).toBeGreaterThanOrEqual(Number(posted))
      expect(await registry.again()).toEqual(onTask(task, at))

      // The Stop after a woken turn says stop_hook_active: it listens all the same, from where the wake stopped.
      const second = hook({ stop_hook_active: true })
      await listening(second, worker)
      const secondPost = String((await board.exec(lead, "reply", task, "And the index")).message.id)
      const again = await ended(second)
      expect(again.code).toBe(2)
      expect(again.err).toContain(`Post #${secondPost} from ${lead}\n> And the index`)
      expect(again.err).not.toContain("Use the other table")
      expect(await log(worker)).toContain("woke: WAKE message.posted")
    }, 60000)

    test("a listener that has only failed for long tells its agent, where retrying in silence would leave it deaf", async () => {
      const task = await claimedTask()
      launched(workerLaunch({ profile: worker, task, channel, cursor: await cursor() }))
      // A Board that refuses everything, as one that no longer takes this profile's token would.
      const refusing = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => Response.json({ error: { code: "bad_request", message: "refused by the test" } }, { status: 400 })
      })
      try {
        const child = hook(
          {},
          { BOARD_URL: `http://127.0.0.1:${refusing.port}/api/board`, WAKE_FAILING_SECONDS: "0.001" }
        )
        const told = await ended(child)
        expect(told.code).toBe(2)
        const lines = told.err.trimEnd().split("\n")
        expect(lines[0]).toStartWith("Not news from the Board: your Board listener has failed since ")
        expect(lines[0]).toContain("it answered 400")
        expect(lines[1]).toContain("end your turn")
        // The next telling waits twice as long.
        expect(await reg(worker).told()).toBe(1)
        expect(await reg(worker).listening()).toBe(false)
        expect(await reg(worker).again()).toEqual(onTask(task, await cursor()))
      } finally {
        await refusing.stop(true)
      }
    }, 60000)

    test("a Board that does not answer starts no turn: it goes on trying in silence", async () => {
      const task = await claimedTask()
      launched(workerLaunch({ profile: worker, task, channel, cursor: await cursor() }))
      const retry = Promise.withResolvers<void>()
      let taskPolls = 0
      const unavailable = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request) {
          const url = new URL(request.url)
          if (url.pathname.endsWith("/events") && url.searchParams.get("re") === task && ++taskPolls === 2)
            retry.resolve()
          return new Response("Board unavailable", { status: 503 })
        }
      })
      try {
        const child = hook(
          {},
          { BOARD_URL: `http://127.0.0.1:${unavailable.port}/api/board`, BOARD_TOKEN: "fixture-token" }
        )
        expect(await Promise.race([retry.promise.then(() => true), child.exited.then(() => false)])).toBe(true)
        child.kill("SIGTERM") // Claude Code ending the hook
        expect(await ended(child)).toEqual({ code: 0, err: "", out: "" })
        expect(await reg(worker).listening()).toBe(false)
      } finally {
        await unavailable.stop(true)
      }
    }, 60000)

    test("with no news for a day it ends as a wake that says so, to be started again", async () => {
      const task = await claimedTask()
      launched(workerLaunch({ profile: worker, task, channel, cursor: await cursor() }))
      const woke = await ended(hook({}, { WAKE_REFRESH_SECONDS: "1" }))
      expect(woke.code).toBe(2)
      expect(woke.err.trimEnd().split("\n")).toEqual(["Routine Board listener refresh. No updates. Finish silently."])
      expect((await reg(worker).again())?.job).toEqual(Job.cases.Worker.make({ task }))
    }, 60000)

    test("after a failed turn news wakes it at once, and with none it is told to go on", async () => {
      const task = await claimedTask()
      launched(workerLaunch({ profile: worker, task, channel, cursor: await cursor() }))
      const failure = { hook_event_name: "StopFailure", error: "rate_limit" }
      const first = hook(failure)
      await listening(first, worker)
      await board.exec(lead, "reply", task, "Use the other table")
      const woke = await ended(first)
      expect(woke.code).toBe(2)
      expect(woke.err).toContain("> Use the other table")

      const quiet = await ended(hook(failure, { WAKE_REFRESH_SECONDS: "1" }))
      expect(quiet.code).toBe(2)
      expect(quiet.err).toStartWith("Not news from the Board: a turn of yours ended on an error")

      // A subagent's failure is not the session's.
      expect(await ended(hook({ ...failure, agent_id: "a0e632eb" }))).toEqual({ code: 0, err: "", out: "" })

      // The Stop of a turn that went well takes over from the failed one's listener.
      const pending = hook(failure)
      await listening(pending, worker)
      const stop = hook()
      await listening(stop, worker)
      expect(await ended(pending)).toEqual({ code: 0, err: "", out: "" })
      killGroup(stop)
    }, 60000)

    test("a turn that failed on a usage limit sleeps until its reset, news and a restart included, until a turn goes well", async () => {
      const task = await claimedTask()
      launched(workerLaunch({ profile: worker, task, channel, cursor: await cursor() }))
      const stopped = () => onState(database)(State.use(({ limits }) => limits.stopped))
      const failure = (last_assistant_message: string) =>
        hook({ hook_event_name: "StopFailure", error: "rate_limit", last_assistant_message })

      await listening(failure("API Error: Server is temporarily limiting requests (not your usage limit)"), worker)
      expect(await stopped()).toEqual([])
      await until("the short retry", async () => (await log(worker)).includes("tries again in 15m"))

      // The reset, with no date, is the one at the start of the hour three hours from now: 2 to 3 hours away.
      const hour = (new Date().getUTCHours() + 3) % 24
      const reset = `${hour % 12 || 12}${hour < 12 ? "am" : "pm"} (UTC)`
      const before = (await log(worker)).length
      const sleeps = async () =>
        [...(await log(worker)).slice(before).matchAll(/tries again in (\d+)m/g)].map(([, minutes]) => Number(minutes))
      const asleep = failure(`You've hit your session limit · resets ${reset}`)
      await until("it says how long it sleeps", async () => (await sleeps()).length === 1)
      const [minutes = 0] = await sleeps()
      expect(minutes).toBeGreaterThan(120)
      expect(minutes).toBeLessThanOrEqual(181)
      expect(await stopped()).toMatchObject([{ profile: worker, job: { task }, limit: { name: "session limit" } }])

      // A resumed session, whose hook waits six days otherwise, sleeps until the same reset.
      const resumed = hook({ hook_event_name: "SessionStart" }, { WAKE_REFRESH_SECONDS: "518400" })
      await until("the resumed one sleeps too", async () => (await sleeps()).length === 2)
      expect(Math.abs(((await sleeps())[1] ?? 0) - minutes)).toBeLessThanOrEqual(1)
      expect(await ended(asleep)).toEqual({ code: 0, err: "", out: "" })

      // News is not spent on a turn that would fail: the next listener that may wake it has it.
      await board.exec(lead, "reply", task, "Use the other table")
      const early = await Promise.race([resumed.exited.then(() => "woke"), Bun.sleep(5000).then(() => "asleep")])
      expect(early).toBe("asleep")
      const well = await ended(hook())
      expect(well.code).toBe(2)
      expect(well.err).toContain("> Use the other table")
      expect(await stopped()).toEqual([])
    }, 60000)

    test("a turn that failed on something else keeps an agent's stop, and sleeps for it only while the limit stands", async () => {
      const task = await claimedTask()
      launched(workerLaunch({ profile: worker, task, channel, cursor: await cursor() }))
      const now = DateTime.nowUnsafe()
      const retries = async (hours: number, minutes: string) => {
        const limit = { name: "session limit", until: Option.some(DateTime.add(now, { hours })) }
        const stop = { profile: Profile.make(worker), job: Job.cases.Worker.make({ task }), limit, at: now }
        await onState(database)(State.use(({ limits }) => limits.stop(stop)))
        const before = (await log(worker)).length
        const last_assistant_message = "API Error: Server is temporarily limiting requests (not your usage limit)"
        hook({ hook_event_name: "StopFailure", error: "rate_limit", last_assistant_message })
        await until(minutes, async () => (await log(worker)).slice(before).includes(`tries again in ${minutes}`))
        expect(await onState(database)(State.use(({ limits }) => limits.stopped))).toEqual([stop])
      }
      await retries(2, "121m")
      await retries(-2, "15m")
      killGroup(hook())
    }, 60000)

    test("a database that takes no write, as on a full disk, is tried again until it does", async () => {
      const task = await claimedTask()
      launched(workerLaunch({ profile: worker, task, channel, cursor: await cursor() }))
      const journal = Path.join(state, "journal")
      Fs.writeFileSync(Path.join(state, "logger"), `#!/bin/sh\necho "$@" >> ${journal}\n`, { mode: 0o755 })
      const writer = new Database(database)
      writer.run("BEGIN IMMEDIATE")
      const child = hook({}, { PATH: `${state}:${process.env.PATH}`, WAKE_REGISTER_SECONDS: "1" })
      await until("the failure is in the journal", () => Fs.existsSync(journal))
      writer.run("ROLLBACK")
      writer.close()
      const said = Fs.readFileSync(journal, "utf8")
      expect(said).toContain(`-t board-wake ${worker} cannot register`)
      expect(said).toContain("database is locked")
      await listening(child, worker)
      await board.exec(lead, "reply", task, "Use the other table")
      const woke = await ended(child)
      expect(woke.code).toBe(2)
      expect(woke.err).toContain("> Use the other table")
    }, 60000)

    test("a newer listener replaces a pending one in silence: one listener per profile", async () => {
      const task = await claimedTask()
      launched(workerLaunch({ profile: worker, task, channel, cursor: await cursor() }))
      const pending = hook()
      await listening(pending, worker)
      // A typed turn does not end the pending hook; its Stop starts another.
      const newer = hook()
      await listening(newer, worker)
      const replaced = await ended(pending)
      expect(replaced).toEqual({ code: 0, err: "", out: "" })
      const registry = reg(worker)
      expect(await registry.listener()).toBe(newer.pid)
      expect(await log(worker)).toContain(`${pending.pid} stopped: replaced by listener ${newer.pid}`)
      await board.exec(lead, "reply", task, "One wake, to the newer")
      expect((await ended(newer)).code).toBe(2)
    }, 60000)

    test("left behind by a session that was killed, it wakes no one and keeps the event for the next listener", async () => {
      const task = await claimedTask()
      const from = await cursor()
      launched(workerLaunch({ profile: worker, task, channel, cursor: from }))
      // Claude Code runs the hook through a shell; here a stand-in for it is killed once the listener waits.
      const env = {
        ...ownerEnv(),
        BOARD_URL: board.url,
        XDG_STATE_HOME: state,
        ORCH_DB: database,
        REX_BLOCK: pane
      }
      const input = JSON.stringify({ session_id: session })
      const command = `echo '${input}' | "${process.execPath}" "${WAKE}" --hook 2>"${state}/err"`
      const standIn = spawn(
        [
          "python3",
          "-c",
          "import subprocess, sys, time; subprocess.Popen(['sh', '-c', sys.argv[1]]); time.sleep(600)",
          command
        ],
        { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }
      )
      const registry = reg(worker)
      await until("the hook listens", async () =>
        (await logRows(database, worker)).some(({ line }) => line.startsWith("listening: "))
      )
      standIn.kill("SIGKILL")
      await standIn.exited
      await board.exec(lead, "reply", task, "Said to no one")
      await until("the hook ends", async () => !(await registry.listening()))
      expect(Fs.readFileSync(Path.join(state, "err"), "utf8")).toBe("")
      expect(await registry.again()).toEqual(onTask(task, from))
      expect(await log(worker)).toContain("stopped: the session that started it is gone")
      // The resumed session's listener gets it.
      const woke = await ended(hook())
      expect(woke.code).toBe(2)
      expect(woke.err).toContain(`Board update · #${task}`)
    }, 60000)

    test("newer than the database, it waits for the migration and never runs it", async () => {
      const task = await claimedTask()
      launched(workerLaunch({ profile: worker, task, channel, cursor: await cursor() }))
      atVersion(database, stateVersion - 1)
      const child = hook()
      await sleep(2500)
      expect(versionOf(database)).toBe(stateVersion - 1)
      expect(child.exitCode).toBeNull()
      atVersion(database, stateVersion)
      await listening(child, worker)
      await board.exec(lead, "reply", task, "After the migration")
      expect((await ended(child)).code).toBe(2)
    }, 60000)

    test("with the database at another checkout's version, it runs the hook again from the live release, once", async () => {
      launched(workerLaunch({ profile: worker, task: await claimedTask(), channel }))
      atVersion(database, stateVersion + 1)
      // This checkout stands for the live release, so the second run gives up at once: no loop, no listener.
      const { code, err } = await ended(hook())
      expect(code).toBe(0)
      expect(err.split("not listening as").length - 1).toBe(1)
      expect(err).toContain(`schema version ${stateVersion + 1}`)
    }, 60000)
  })

  describe("a launched Codex agent", () => {
    // Codex's launch fixes no session id, and its hook's session_id is the thread Codex started.
    const thread = "01a24b62-0000-7000-8000-0000000038df"

    const queueHook = (id = thread) => hook({ session_id: id }, { PATH: state, CODEX_HOME: state }, ["--queue"])
    const file = (name: string) => Path.join(state, name)
    const untilFile = (name: string) => until(name, () => Fs.existsSync(file(name)))

    test("TERM during acceptance waits for the commit and the next listener skips that wake", async () => {
      const task = await claimedTask()
      const from = await cursor()
      launched(leadLaunch({ profile: lead, channel, runtime: "codex", cursor: from }))
      Fs.writeFileSync(
        file("codex"),
        `#!/bin/sh
printf '%s\\n' "$5" >> "$CODEX_HOME/accepted"
/bin/sleep 0.6
`,
        { mode: 0o755 }
      )
      const first = queueHook()
      await listening(first, lead)
      await board.exec(undefined, "reply", task, "accepted before TERM")
      await untilFile("accepted")
      first.kill("SIGTERM")
      expect(await ended(first)).toEqual({ code: 0, err: "", out: "" })
      expect((await reg(lead).again())?.cursor).toBe(await cursor())
      expect(await log(lead)).toContain("queued: WAKE")
      await board.exec(undefined, "reply", task, "after TERM")
      expect((await ended(queueHook())).code).toBe(0)
      expect(Fs.readFileSync(file("accepted"), "utf8").match(/^> .+/gm)).toEqual([
        "> accepted before TERM",
        "> after TERM"
      ])
    }, 30000)

    test("a queue command ignoring TERM releases the registry before another writer times out", async () => {
      const task = await claimedTask()
      const from = await cursor()
      launched(leadLaunch({ profile: lead, channel, runtime: "codex", cursor: from }))
      Fs.writeFileSync(
        file("codex"),
        `#!/bin/sh
trap '' TERM
: > "$CODEX_HOME/started"
exec /bin/sleep 10
`,
        { mode: 0o755 }
      )
      await board.exec(undefined, "reply", task, "slow queue")
      const pending = queueHook()
      await untilFile("started")
      await onWake(database)((wake) => wake.note(worker, process.pid, "another writer"))
      expect(await log(worker)).toContain("another writer")
      expect((await reg(lead).again())?.cursor).toBe(from)
      pending.kill("SIGTERM")
      expect((await ended(pending)).code).toBe(0)
    }, 30000)

    test("sustained queue rejection warns through the synchronous hook, permits cancellation and replays on recovery", async () => {
      const task = await claimedTask()
      const from = await cursor()
      launched(leadLaunch({ profile: lead, channel, runtime: "codex", cursor: from }))
      Fs.writeFileSync(
        file("codex"),
        `#!/bin/sh
if [ ! -e "$CODEX_HOME/recovered" ]; then echo refused >&2; exit 1; fi
printf '%s\\n' "$5" >> "$CODEX_HOME/accepted"
`,
        { mode: 0o755 }
      )
      await board.exec(undefined, "reply", task, "pending during outage")
      const pending = queueHook()
      const warning = () => ended(hook({ session_id: thread }, {}, ["--workers"]))
      await until(
        "three refusals",
        async () => (await logRows(database, lead)).filter(({ line }) => line.startsWith("queue failed,")).length >= 3
      )
      expect(await log(lead)).toContain("refused")
      const result = await warning()
      expect(result.code).toBe(0)
      expect(JSON.parse(result.out).systemMessage).toContain(`Board wakes stalled for ${lead}`)
      expect((await reg(lead).again())?.cursor).toBe(from)
      const canceled = Date.now()
      pending.kill("SIGTERM")
      expect((await ended(pending)).code).toBe(0)
      expect(Date.now() - canceled).toBeLessThan(4000) // the pause before its next try
      expect(await reg(lead).listener()).toBeUndefined()
      Fs.writeFileSync(file("recovered"), "")
      expect((await ended(queueHook())).code).toBe(0)
      expect(Fs.readFileSync(file("accepted"), "utf8").match(/^> .+/gm)).toEqual(["> pending during outage"])
      expect((await reg(lead).again())?.cursor).toBe(await cursor())
      expect(await warning()).toEqual({ code: 0, err: "", out: "" })
    }, 30000)

    test("only the async lead hook queues, retries rejection and checkpoints once across overlapping Stops and resume", async () => {
      const task = await claimedTask()
      const from = await cursor()
      const launch = leadLaunch({ profile: lead, channel, runtime: "codex", cursor: from })
      launched(launch)
      // Hold acceptance briefly so the next Stop races delivery.
      Fs.writeFileSync(
        file("codex"),
        `#!/bin/sh
set -eu
cd "$CODEX_HOME"
if [ ! -e failed ]; then : > failed; exit 1; fi
: > started
/bin/sleep 0.8
printf '%s\\n' "$@" >> accepted
`,
        { mode: 0o755 }
      )
      const silent = { code: 0, err: "", out: "" }
      expect(await ended(hook({ session_id: thread }, {}, ["--workers"]))).toEqual(silent)
      expect(await ended(queueHook("not-a-uuid"))).toEqual(silent)
      const first = hook({ session_id: thread }, { PATH: state, CODEX_HOME: state, WAKE_REFRESH_SECONDS: "1" }, [
        "--queue"
      ])
      await listening(first, lead)
      expect(boundSession()).toBe(thread)
      await sleep(1200) // past a refresh, which queues nothing
      expect(Fs.existsSync(file("failed"))).toBe(false)
      await board.exec(undefined, "reply", task, "first event")
      await untilFile("failed")
      expect((await reg(lead).again())?.cursor).toBe(from)
      await untilFile("started")
      const second = queueHook()
      expect(await ended(first)).toEqual(silent)
      await listening(second, lead)
      expect((await reg(lead).again())?.cursor).toBe(await cursor())
      second.kill("SIGTERM")
      await ended(second)
      await board.exec(undefined, "reply", task, "while closed")
      launched(launch, otherPane, thread)
      const resumed = hook({ session_id: thread }, { REX_BLOCK: otherPane, PATH: state, CODEX_HOME: state }, [
        "--queue"
      ])
      expect(await ended(resumed)).toEqual(silent)
      const accepted = Fs.readFileSync(file("accepted"), "utf8")
      expect(accepted.split(`queue\n--thread\n${thread}\n--message\n`)).toHaveLength(3)
      expect(accepted).toContain(`Board update · #${task} · Do the job`)
      expect(accepted).not.toMatch(/Normal Board wake|WAKE |cursor=|lead=|thread=#/)
      expect(accepted.match(/^> .+/gm)).toEqual(["> first event", "> while closed"])
      expect((await reg(lead).again())?.cursor).toBe(await cursor())
    }, 30000)

    test("a hand-bound Codex lead keeps its channels and only the async hook takes its job", async () => {
      const task = await claimedTask()
      const from = await cursor()
      await reg(lead).join(thread, { job: leadOf([channel, "second"]), cursor: from })
      Fs.writeFileSync(
        file("codex"),
        `#!/bin/sh
printf '%s' "$3" > "$CODEX_HOME/accepted"
`,
        { mode: 0o755 }
      )
      expect(await ended(hook({ session_id: thread }, {}, ["--workers"]))).toEqual({ code: 0, err: "", out: "" })
      const leadHook = queueHook()
      await listening(leadHook, lead)
      await board.exec(undefined, "reply", task, "hand-bound")
      expect(await ended(leadHook)).toEqual({ code: 0, err: "", out: "" })
      expect(Fs.readFileSync(file("accepted"), "utf8")).toBe(thread)
      expect((await reg(lead).again())?.job).toEqual(leadOf([channel, "second"]))
    }, 30000)

    test("a worker is woken through the same hook: exit 2 and the wake on stderr, which Codex makes the next prompt", async () => {
      const task = await claimedTask()
      launched(
        workerLaunch({
          profile: worker,
          task,
          channel,
          runtime: "codex",
          cursor: await cursor()
        })
      )
      expect(await ended(queueHook())).toEqual({ code: 0, err: "", out: "" })
      const first = hook({ session_id: thread, turn_id: "t-1", stop_hook_active: false }, {}, ["--workers"])
      await listening(first, worker)
      // Its first turn's end binds its session to its launch: the one launch.sh resume starts again.
      expect(boundSession()).toBe(thread)
      await board.exec(lead, "reply", task, "Use the other table")
      const woke = await ended(first)
      expect(woke.code).toBe(2)
      expect(woke.out).toBe("")
      expect(woke.err).toStartWith(`Normal Board wake.\nBoard update · #${task}`)
      expect(woke.err).toContain("finish silently.")
      // The Stop after the woken turn (Codex sets stop_hook_active) listens again.
      const second = hook({ session_id: thread, turn_id: "t-1", stop_hook_active: true })
      await listening(second, worker)
      await board.exec(lead, "reply", task, "And the index")
      expect((await ended(second)).code).toBe(2)
      // Another Codex session in the pane, once the launch's is bound, is not the agent, and binds nothing.
      const other = hook({ session_id: "01a24b62-0000-7000-8000-000000003900", turn_id: "t-2" })
      expect(await ended(other)).toEqual({ code: 0, err: "", out: "" })
      expect(boundSession()).toBe(thread)
    }, 60000)

    /** The session the database has bound to this test's pane's launch. */
    const boundSession = () => {
      const db = new Database(database, { readonly: true })
      try {
        return db
          .query<{ agent_session: string | null }, [string]>("SELECT agent_session FROM launches WHERE block = ?")
          .get(pane)?.agent_session
      } finally {
        db.close()
      }
    }
  })
})

describe("a session that is no Board agent", () => {
  const silent = { code: 0, err: "", out: "" }

  test("is left alone: no launch record and no bound session", async () => {
    expect(await ended(hook())).toEqual(silent)
    expect(await ended(hook({}, { BOARD_PROFILE: worker }))).toEqual(silent)
    expect(await onWake(database)((tables) => tables.wakePoints)).toEqual([])
  }, 60000)

  test("a Codex session no launch record knows (the director's own, a second opinion) ends at once, silent, status 0", async () => {
    // The hook is in ~/.codex/hooks.json, so it runs at every turn end of every Codex session on the machine.
    const input = {
      session_id: "01a24b62-0000-7000-8000-00000000c0de",
      turn_id: "01a24b62-0000-7000-8000-00000000beef",
      transcript_path: null,
      cwd: state,
      model: "gpt-6.2-sol",
      permission_mode: "bypassPermissions",
      stop_hook_active: false,
      last_assistant_message: "Done."
    }
    for (const env of [{ CODEX_THREAD_ID: input.session_id }, { CODEX_THREAD_ID: input.session_id, REX_BLOCK: "" }]) {
      expect(await ended(hook(input, env))).toEqual(silent)
    }
  }, 60000)

  test("input that is no JSON", async () => {
    const child = spawn([process.execPath, WAKE, "--hook"], {
      env: { ...ownerEnv(), BOARD_URL: board.url, XDG_STATE_HOME: state, ORCH_DB: database },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe"
    })
    void child.stdin.write("not json")
    void child.stdin.end()
    expect(await ended(child)).toEqual(silent)
  }, 60000)
})

/** A lead's job over `channels`. */
const leadOf = (channels: ReadonlyArray<string>) => Job.cases.Lead.make({ channels })

describe("who a session is, and where its listener starts", () => {
  const at = () => ({ database })
  const env = { REX_BLOCK: pane }

  test("a pane with a closed launch, or none, is no Board agent", async () => {
    launched(
      workerLaunch({
        profile: worker,
        task: "12",
        channel,
        closed: DateTime.makeUnsafe("2026-12-07T08:00:00Z")
      })
    )
    expect(await agentOf(session, env, at(), () => false)).toBeUndefined()
    expect(await agentOf(otherSession, { REX_BLOCK: otherPane }, at(), () => false)).toBeUndefined()
  })
})
