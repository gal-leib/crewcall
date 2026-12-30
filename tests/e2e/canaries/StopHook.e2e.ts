/**
 * The canary: Claude Code itself, in a throwaway session against a throwaway Board, with the Stop hook entry as
 * `~/.claude/settings.json` holds it. It proves what every other test takes for granted about Claude Code: that an
 * `asyncRewake` Stop hook's exit 2 starts a turn in an idle session, and that the Stop after that woken turn runs
 * the hook again. And that a StopFailure hook's exit 2 starts one too, which Claude Code's docs deny. Run it after each
 * Claude Code update:
 *
 *   bun run e2e:canary
 *
 * It needs a logged-in `claude` on PATH and spends two Haiku turns.
 * The script runs it in a unit of its own: under an agent's session the hook would take the canary's Claude for one the
 * agent started, and not listen (`sessionsAbove`).
 */
import { afterEach, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { Job } from "../../../apps/cli/src/Registry.ts"
import {
  listenerLog,
  migrate,
  registryIn,
  workerLaunch,
  writeLaunch,
  writeShim
} from "../../../apps/cli/test/WakeFiles.ts"
import { fileBoard, ownerEnv, sleep, tempDir } from "../../../packages/core/test/LocalBoard.ts"

const channel = "canary"
const lead = "canary-lead"
const worker = "canary-worker"
const pane = "block:01a2feed-0000-7000-8000-00000000cafe"

const board = await fileBoard()
let screen = ""
let claude: ReturnType<typeof Bun.spawn> | undefined

const stopClaude = async () => {
  claude?.kill()
  await claude?.exited
}

afterEach(stopClaude)

const until = async (what: string, seconds: number, done: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < seconds * 4; i++) {
    if (await done()) return
    await sleep(250)
  }
  throw new Error(`${what}: not within ${seconds} s. The session's screen ends:\n${screen.slice(-1500)}`)
}

/** Starts an interactive session as `worker`, on a task of its own, whose `event` hook is the listener. */
const start = async (event: "Stop" | "StopFailure", env: Record<string, string> = {}) => {
  screen = ""
  const state = tempDir("canary-state-")
  const work = tempDir("canary-work-")
  const database = Path.join(state, "orchestration", "state.db")
  await migrate(database)
  const session = crypto.randomUUID()
  const task = String((await board.exec(lead, "tasks", "create", channel, "Canary", "--label", `wake=${lead}`)).task.id)

  // What launch.sh records for a worker's pane, and the settings entry.
  const from = String((await board.exec(undefined, "read", channel)).cursor)
  writeLaunch(database, pane, session, workerLaunch({ profile: worker, channel, task, cursor: from }))
  const shim = writeShim(work)
  const settings = Path.join(work, "settings.json")
  Fs.writeFileSync(
    settings,
    JSON.stringify({
      hooks: {
        [event]: [{ hooks: [{ type: "command", command: `${shim} --hook`, asyncRewake: true, timeout: 86400 }] }]
      }
    })
  )

  // An interactive session, as an agent's pane runs one: only this settings file's hooks, none of the user's.
  claude = Bun.spawn(
    [
      "claude",
      "--session-id",
      session,
      "--model",
      "haiku",
      "--setting-sources",
      "project,local",
      "--settings",
      settings,
      "Reply with the one word ready. Whenever a later turn starts with news from the Board, reply with the one word woke. Run no command."
    ],
    {
      cwd: work,
      env: {
        ...ownerEnv(),
        BOARD_URL: board.url,
        XDG_STATE_HOME: state,
        ORCH_DB: database,
        REX_BLOCK: pane,
        ...env
      },
      terminal: {
        cols: 120,
        rows: 40,
        data: (terminal, data) => {
          screen += new TextDecoder().decode(data)
          // A folder Claude Code has not seen asks whether to trust it, and one under a CLAUDE.md with imports whether
          // to follow them: the default answers do.
          if (/trust (this|the files in this) folder|imports\?/i.test(screen.slice(-4000))) {
            screen = ""
            setTimeout(() => terminal.write("\r"), 1000) // it takes no key while it draws
          }
        }
      }
    }
  )

  return { task, registry: registryIn(database)(worker), log: () => listenerLog(database, worker) }
}

test("an idle Claude session is woken by its Stop hook's listener, and the woken turn's end listens again", async () => {
  const { task, registry, log } = await start("Stop")
  await until("the first turn's Stop starts the listener", 90, async () => (await registry.listener()) !== undefined)
  const first = await registry.listener()
  await sleep(1000)

  await board.exec(lead, "reply", task, "News for the canary")
  await until("the listener takes the reply", 30, async () => (await log()).includes("woke: WAKE message.posted"))
  // Its exit 2 started a turn, and that turn's Stop (stop_hook_active) started the next listener.
  await until("the woken turn ends and its Stop listens again", 120, async () => {
    const next = await registry.listener()
    return next !== undefined && next !== first
  })
  expect((await registry.again())?.job).toEqual(Job.cases.Worker.make({ task }))
}, 300_000)

test("a session whose turn failed is woken by its StopFailure hook's listener, and fails again into the next", async () => {
  let retried = 0
  const limited = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      if ((await request.text()).includes("a turn of yours ended on an error")) retried++
      return Response.json({ type: "error", error: { type: "rate_limit_error", message: "limit" } }, { status: 429 })
    }
  })
  try {
    const { log } = await start("StopFailure", {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${limited.port}`,
      CLAUDE_CODE_MAX_RETRIES: "0",
      WAKE_REFRESH_SECONDS: "3"
    })
    await until("the failed turn is tried again", 90, () => retried > 0)
    await until("the next failure listens", 60, async () => (await log()).split("listening:").length > 2)
  } finally {
    await limited.stop(true)
  }
}, 300_000)
