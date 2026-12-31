/**
 * An Antigravity worker's pane (`scripts/agy.sh`) end to end, with a stand-in `agy` that logs each run: a throwaway
 * Board, state database and MCP endpoint, and the Stop hook's real listener.
 */
import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Os from "node:os"
import * as Path from "node:path"
import { BOARD_CLI } from "@orchestration/agents/Claims"
import { filesIn } from "@orchestration/agents/programs/antigravity"
import { BoardId } from "@orchestration/core/Ids"
import type { Subprocess } from "bun"
import { Schema } from "effect"
import { fileBoard, ownerEnv, sleep, tempDir, until } from "../../../packages/core/test/LocalBoard.ts"
import { migrate, registryIn, workerLaunch, writeLaunch } from "./WakeFiles.ts"

const AGY_SH = Path.join(import.meta.dir, "../../../scripts/agy.sh")
const channel = "agy"
const lead = "agy-lead"
const worker = "agy-worker"
const pane = "block:01a2feed-0000-7000-8000-00000000000a"
const conversation = "99999999-2222-4333-8444-555555555555"

const board = await fileBoard()
let root: string
let database: string
let task: string
let endpoint: ReturnType<typeof Bun.serve>
let running: Array<Subprocess>

/** What the stand-in does with a message: each word it knows, a way for a run to end. */
const AGY = `#!/bin/bash
[ "$1" = usage ] && { cat "$FAKE/usage.json"; exit; }
n=$(ls "$FAKE/runs" | wc -l); printf '%s\\0' "$@" > "$FAKE/runs/$(printf %03d $n)"
echo '{"event":"init","conversation_id":"${conversation}"}'
echo '{"event":"step_update","step_update":{"text_delta":"on it"}}'
end() { echo "{\\"event\\":\\"result\\",\\"result\\":$1}"; }
case "\${@: -1}" in
  *HANG*) trap 'end "{\\"status\\":\\"ERROR\\",\\"error\\":\\"interrupted\\"}"; exit 1' INT; while :; do sleep .1; done ;;
  *REFUSE*) end '{"status":"SUCCESS","denied_actions":[{"action":"command"}]}' ;;
  *FAIL*) end '{"status":"ERROR","error":"quota"}'; exit 1 ;;
  *) end '{"status":"SUCCESS"}' ;;
esac
`

const runs = () =>
  Fs.readdirSync(Path.join(root, "runs"))
    .sort()
    .map((name) =>
      Fs.readFileSync(Path.join(root, "runs", name), "utf8")
        .split("\0")
        .slice(0, -1)
    )
const messages = () => runs().map((args) => args.at(-1) ?? "")
const dir = () => Path.join(root, "agent")
const messageFile = (on = task) => filesIn(dir()).message(BoardId.make(on))
const screen = () => Fs.readFileSync(Path.join(root, "screen"), "utf8")
const kept = () => Fs.existsSync(messageFile())
const said = async (): Promise<ReadonlyArray<string>> =>
  (await board.exec(undefined, "read", task)).replies.map(({ text }: { text: string }) => text)
/** What `agy usage` says: this much of the week is left, until `reset`. */
const weekLeft = (left: number, reset: number) => {
  const buckets = [{ window: "weekly", remaining_fraction: left, reset_time: new Date(reset).toISOString() }]
  Fs.writeFileSync(Path.join(root, "usage.json"), JSON.stringify({ command: { data: { groups: [{ buckets }] } } }))
}
const type = (child: Subprocess<"pipe", Bun.BunFile, Bun.BunFile>, text: string) => {
  void child.stdin.write(`${text}\n`)
  void child.stdin.flush()
}
const post = async (text: string) => String((await board.exec(lead, "reply", task, text)).message.id)
const readTask = async () => (await board.exec(undefined, "read", task)).message.task
const claimOnDisk = async () => {
  await board.exec(worker, "tasks", "release", task)
  await board.claim(worker, task, "--lease", "5m")
}
const AgySettings = Schema.fromJsonString(
  Schema.Struct({ permissions: Schema.Struct({ allow: Schema.Array(Schema.String) }) })
)
const allowIn = (file: string) => Schema.decodeSync(AgySettings)(Fs.readFileSync(file, "utf8")).permissions.allow

/** After how many seconds the listener starts again; its own time without it. */
let refresh = ""
const start = (...args: Array<string>) => {
  // Without this machine's own `agy`, which a test must never run.
  const others = (process.env.PATH ?? "").split(":").filter((folder) => !Fs.existsSync(Path.join(folder, "agy")))
  const path = [Path.join(root, "bin"), ...others].join(":")
  const child = Bun.spawn(["bash", AGY_SH, dir(), ...args], {
    // Its own process group, as a pane's program has: Ctrl-C goes to all of it.
    detached: true,
    env: {
      ...ownerEnv(),
      WAKE_BUN: process.execPath,
      PATH: path,
      BOARD_PANE_PATH: path,
      HOME: root,
      // Where the board CLI keeps the local Board's token.
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? Path.join(Os.homedir(), ".config"),
      FAKE: root,
      BOARD_URL: board.url,
      BOARD_PROFILE: worker,
      REX_BLOCK: pane,
      XDG_STATE_HOME: root,
      ORCH_DB: database,
      WAKE_REFRESH_SECONDS: refresh
    },
    stdin: "pipe",
    stdout: Bun.file(Path.join(root, "screen")),
    stderr: Bun.file(Path.join(root, "errors"))
  })
  running.push(child)
  return child
}
const signal = (child: Subprocess, name: NodeJS.Signals) => {
  try {
    process.kill(-child.pid, name)
  } catch {
    // Ended already.
  }
}
const runsBecome = (count: number) => until(`${count} runs of agy`, () => runs().length >= count)

const listening = () => registryIn(database)(worker).listening()

beforeEach(async () => {
  root = tempDir("agy-")
  running = []
  database = Path.join(root, "orchestration", "state.db")
  await migrate(database)
  for (const folder of ["bin", "runs"]) Fs.mkdirSync(Path.join(root, folder))
  Fs.writeFileSync(Path.join(root, "bin/agy"), AGY, { mode: 0o755 })
  Fs.writeFileSync(Path.join(root, "usage.json"), "{}")
  Fs.writeFileSync(Path.join(root, "a.token"), "token-1")
  endpoint = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("", { status: 401 }) })
  const labels = ["--label", `wake=${lead}`, "--label", "task-format=v1"]
  task = String((await board.exec(lead, "tasks", "create", channel, "Count the teapots", ...labels)).task.id)
  await board.exec(worker, "tasks", "claim", task, "--lease", "5m")
  const cursor = String((await board.exec(undefined, "read", channel)).cursor)
  writeLaunch(database, pane, "", workerLaunch({ profile: worker, task, channel, runtime: "antigravity", cursor }))
  const files = filesIn(dir())
  for (const folder of [files.work, Path.dirname(files.mcp)]) Fs.mkdirSync(folder, { recursive: true })
  const url = `http://127.0.0.1:${endpoint.port}/mcp`
  const tools = ["task", "reply"]
  Fs.writeFileSync(files.pane, JSON.stringify({ task, channel, url, tokenFile: Path.join(root, "a.token"), tools }))
})

afterEach(async () => {
  for (const child of running) signal(child, "SIGKILL")
  await Promise.all(running.map((child) => child.exited))
  await endpoint.stop(true)
  Fs.rmSync(root, { recursive: true, force: true })
})

test("each message is one run, in one conversation: the launch's, a post on the task, a typed line", async () => {
  const child = start("--model", "sample-model", "--effort", "medium", "--", "The task is yours")
  await runsBecome(1)
  const [first] = runs()
  const { project, settings, mcp } = filesIn(dir())
  expect(first).toEqual([
    ...["--add-dir", project, "--settings", settings, "--model", "sample-model", "--effort", "medium"],
    ...["--output-format", "stream-json", "-p", "The task is yours"]
  ])
  expect(JSON.parse(Fs.readFileSync(mcp, "utf8"))).toMatchObject({
    mcpServers: { orchestration: { headers: { Authorization: "Bearer token-1" }, tools: { task: { eager: true } } } }
  })
  await until("it listens", listening)
  expect(kept()).toBe(false)
  {
    using db = new Database(database)
    expect(db.query("SELECT agent_session FROM launches").get()).toEqual({ agent_session: conversation })
  }

  const id = await post("Use the blue pot")
  await runsBecome(2)
  const second = runs()[1] ?? []
  expect(second[second.indexOf("--conversation") + 1]).toBe(conversation)
  expect(second.at(-1)).toContain(`Post #${id} from ${lead}\n> Use the blue pot`)

  await until("it listens again", listening)
  type(child, "And the green one")
  await runsBecome(3)
  expect(messages()[2]).toMatch(/^From the director, typed in your pane: And the green one\n\nRead your task again/)
}, 60000)

test("a message whose run never ended is sent again when the worker is resumed", async () => {
  const child = start("--", "HANG on")
  await runsBecome(1)
  expect(kept()).toBe(true)
  signal(child, "SIGKILL")
  await child.exited
  Fs.writeFileSync(messageFile(), "Count the cups")
  // One an earlier task left is not this one's.
  Fs.writeFileSync(messageFile("1"), "Break the cups")
  start("--conversation", conversation)
  await runsBecome(2)
  expect(messages()[1]).toMatch(/^You were stopped halfway .*\n\nCount the cups$/)
}, 60000)

test("Ctrl-C stops the run, not the worker, and drops its message", async () => {
  const child = start("--", "HANG on")
  await runsBecome(1)
  await sleep(300)
  signal(child, "SIGINT")
  await until("it listens", listening)
  expect(child.exitCode).toBe(null)
  expect(kept()).toBe(false)
  await post("Go on")
  await runsBecome(2)
  expect(messages()[1]).toContain("> Go on")
  expect(messages()[1]).not.toContain("HANG")
}, 60000)

test("after a refused step the worker is told to ask its lead, once; refused again, the lead is told on the task", async () => {
  Fs.writeFileSync(Path.join(root, "bin/agy"), AGY.replace("*REFUSE*", "*REFUSE*|*refused*"))
  start("--", "REFUSE this")
  await runsBecome(2)
  expect(messages()[1]).toContain("A step of yours was refused (command)")
  expect(messages()[1]).toContain("ask_lead")
  expect(messages()[1]).toContain(
    "Only a write in a checkout you made in that same run may be done again: it is allowed from now on."
  )
  await until("it listens", listening)
  expect(runs()).toHaveLength(2)
  expect(kept()).toBe(false)
  const [text, ...rest] = await said()
  expect(rest).toEqual([])
  expect(text).toMatch(/^@\[.*\+agy-lead\] Antigravity refused a step \(command\), and my run ended\./)
  expect((await readTask()).state).toBe("claimed")
}, 60000)

test("after a refused step, stopping without asking the lead still tells the lead on the task", async () => {
  start("--", "REFUSE this")
  await runsBecome(2)
  await until("it listens", listening)
  expect(runs()).toHaveLength(2)
  const [text, ...rest] = await said()
  expect(rest).toEqual([])
  expect(text).toMatch(/^@\[.*\+agy-lead\] Antigravity refused a step \(command\), and my run ended\./)
  expect((await readTask()).state).toBe("claimed")
}, 60000)

test("after a refused step, a worker that holds the task itself is not reported again", async () => {
  await claimOnDisk()
  const ask = AGY.replace(
    "*FAIL*)",
    `*ask_lead*) "${process.execPath}" "${BOARD_CLI}" tasks block "${task}" "May I run it?" --kind question --as "${worker}" --json >/dev/null; end '{"status":"SUCCESS"}' ;;\n  *FAIL*)`
  )
  Fs.writeFileSync(Path.join(root, "bin/agy"), ask)
  start("--", "REFUSE this")
  await runsBecome(2)
  await until("it listens", listening)
  expect(await readTask()).toMatchObject({
    state: "blocked",
    blocked: { kind: "question", reason: "May I run it?" }
  })
  expect(await said()).toEqual([])
}, 60000)

test("a post its lead makes while the refused worker's second run is on starts a run", async () => {
  const slow = AGY.replace("*REFUSE*)", `*refused*) sleep 2; end '{"status":"SUCCESS"}' ;;\n  *REFUSE*)`)
  Fs.writeFileSync(Path.join(root, "bin/agy"), slow)
  start("--", "REFUSE this")
  await runsBecome(2)
  await sleep(300)
  await post("Skip that command, use the other script")
  await runsBecome(3)
  expect(messages()[2]).toContain("> Skip that command, use the other script")
}, 60000)

test("a refused worker that goes on, says it waits for CI and ends its run keeps its claim", async () => {
  const waits = `*refused*) "${process.execPath}" "${BOARD_CLI}" reply "${task}" "I did the rest another way; PR open, waiting for CI" --as "${worker}" --json >/dev/null; end '{"status":"SUCCESS"}' ;;\n  *REFUSE*)`
  Fs.writeFileSync(Path.join(root, "bin/agy"), AGY.replace("*REFUSE*)", waits))
  start("--", "REFUSE this")
  await runsBecome(2)
  await until("it listens", listening)
  expect(await readTask()).toMatchObject({ state: "claimed", blocked: null })
  expect((await said()).some((text) => /^@\[.*\+agy-lead\] Antigravity refused a step \(command\)/.test(text))).toBe(
    true
  )
}, 60000)

test("each run refreshes settings.json from the current worktrees folders", async () => {
  start("--", "Check first")
  await runsBecome(1)
  await until("it listens", listening)
  const { settings } = filesIn(dir())
  const fresh = Path.join(root, "work/teapots-worktrees")
  expect(Fs.existsSync(settings)).toBe(true)
  expect(allowIn(settings)).not.toContain(`write_file(${fresh})`)

  Fs.mkdirSync(fresh, { recursive: true })
  await post("Try now")
  await runsBecome(2)
  await until("it listens again", listening)
  const allow = allowIn(settings)
  expect(allow).toContain(`write_file(${fresh})`)
  expect(allow).toContain(`write_file(${Path.join(root, "work/teapots/.git/objects")})`)
}, 60000)

test("a message longer than an argument may be is cut, and says so", async () => {
  Fs.mkdirSync(dir(), { recursive: true })
  const child = start()
  await until("it listens", listening)
  type(child, "é".repeat(200_000))
  await runsBecome(1)
  await until("it listens again", listening)
  expect(messages()[0]).toMatch(/é\n\n\[Cut here, .*\]$/)
  expect(messages()[0]?.length).toBeLessThan(40_200)
  expect(screen()).toContain("(Too long for one message: ")
}, 60000)

test("a used-up allowance is said on the task with its reset, and nothing runs until then, whatever is posted", async () => {
  weekLeft(0, Date.now() + 3 * 24 * 3600_000)
  const child = start("--", "FAIL now")
  await until("it says so", async () => (await said()).length > 0)
  const [text] = await said()
  expect(text).toMatch(
    /^@\[.*\+agy-lead\] Antigravity's allowance is used up until .* I stopped halfway and go on by myself then\.$/
  )
  await post("Go on now")
  await sleep(1500)
  expect(runs()).toHaveLength(1)
  expect(await listening()).toBe(false)
  expect(kept()).toBe(true)
  // At rest for Rex, so that a resume or a restart may take the pane.
  expect(screen()).toEndWith("state=idle:app=antigravity\u001b\\")
  // A line typed while it is still at zero waits too, and is kept for a worker that is resumed.
  type(child, "Use the blue pot")
  await until("it says so", async () => screen().includes("Your message waits until then."))
  expect(runs()).toHaveLength(1)
  expect(Fs.readFileSync(messageFile(), "utf8")).toMatch(/^FAIL now\n\nFrom the director, .*: Use the blue pot/)
  weekLeft(0.5, Date.now() + 3 * 24 * 3600_000)
  type(child, "There is more of it now")
  await runsBecome(2)
  expect(messages()[1]).toMatch(/FAIL now\n\n.*Use the blue pot[^]*There is more of it now[^]*> Go on now/)
}, 60000)

/** A worker that has waited for its allowance while `change` was made to its task, and has it again. */
const waited = async (by: string, ...change: ReadonlyArray<string>) => {
  weekLeft(0, Date.now() + 3 * 24 * 3600_000)
  const child = start("--", "FAIL now")
  await until("it says so", async () => (await said()).length > 0)
  await board.exec(by, "tasks", ...change)
  weekLeft(0.5, Date.now() + 3 * 24 * 3600_000)
  type(child, "There is more of it now")
  await until("it waits for the Board", async () => screen().includes("Waits for the Board"))
  // Longer than the look at the Board takes.
  await sleep(16_000)
  expect(runs()).toHaveLength(1)
}

test("after the wait for its allowance a finished task runs nothing", async () => {
  await waited(lead, "cancel", task, "Not needed")
}, 60000)

test("after the wait for its allowance a held task runs nothing until it is given back", async () => {
  await waited(worker, "block", task, "Which pot?", "--kind", "question")
  await board.exec(lead, "tasks", "unblock", task)
  await runsBecome(2)
  expect(messages()[1]).toMatch(/^You were stopped halfway .*\n\nFAIL now\n\n[^]*agy-lead lifted the hold/)
}, 60000)

test("a mention on a held task gets its run, and the interrupted work waits until the task is given back", async () => {
  weekLeft(0, Date.now() + 3 * 24 * 3600_000)
  const child = start("--", "FAIL count blue teapots")
  await until("it says so", async () => (await said()).length > 0)
  await board.exec(worker, "tasks", "block", task, "Which pot?", "--kind", "question")
  const { principal } = (await board.exec(undefined, "read", task)).message.by
  await post(`@[${principal}+${worker}] please wait for my answer`)
  weekLeft(0.5, Date.now() + 3 * 24 * 3600_000)
  type(child, "use milk")
  await runsBecome(2)
  expect(messages()[1]).toContain("please wait for my answer")
  expect(messages()[1]).not.toMatch(/halfway|blue teapots|use milk/)
  await until("it listens again", listening)
  expect(Fs.readFileSync(messageFile(), "utf8")).toMatch(/^FAIL count blue teapots\n\n.*use milk\n\n[^\n]*$/)
  await board.exec(lead, "tasks", "unblock", task)
  await runsBecome(3)
  expect(messages()[2]).toMatch(/^You were stopped halfway .*\n\nFAIL count blue teapots\n\n[^]*lifted the hold/)
}, 60000)

test("a run that fails with a little of the allowance left is no used-up one", async () => {
  Fs.writeFileSync(Path.join(root, "bin/agy"), AGY.replace("quota", "bad model"))
  weekLeft(0.007, Date.now() + 3 * 24 * 3600_000)
  start("--", "FAIL now")
  await until("it listens", listening)
  expect(await said()).toEqual([])
}, 60000)

test("a program that is missing, or begins another conversation, is said to its lead", async () => {
  Fs.rmSync(Path.join(root, "bin/agy"))
  const first = start("--", "Count the cups")
  await until("it says so", async () => (await said()).length > 0)
  expect((await said())[0]).toMatch(
    /^@\[.*\+agy-lead\] Antigravity did not start: agy could not be run \(NotFound\)\. /
  )
  await until("it listens", listening)
  signal(first, "SIGKILL")
  await first.exited

  Fs.writeFileSync(Path.join(root, "bin/agy"), AGY, { mode: 0o755 })
  start("--conversation", "33333333-1111-4111-8111-222222222222")
  await runsBecome(1)
  await until("it listens again", listening)
  expect(screen()).toContain(`agy began another conversation, ${conversation}`)
  expect(kept()).toBe(true)
  expect((await said())[1]).toContain(`did not start: agy began another conversation, ${conversation}`)
}, 60000)

test("a run that begins and fails before its first step is said to the lead too, once for all its tries", async () => {
  const quiet = AGY.replace("quota", "model unavailable").replace(/^echo .*step_update.*\n/m, "")
  Fs.writeFileSync(Path.join(root, "bin/agy"), quiet)
  refresh = "1"
  try {
    start("--", "FAIL now")
    await runsBecome(3)
    const all = await said()
    expect(all).toHaveLength(1)
    expect(all[0]).toContain("Antigravity did not start: model unavailable.")
  } finally {
    refresh = ""
  }
}, 60000)

test("an app that does not answer is only waited for", async () => {
  await endpoint.stop(true)
  start("--", "Count the cups")
  await until("it listens", listening)
  expect(screen()).toContain("the Board app does not answer")
  expect([runs(), await said(), kept()]).toEqual([[], [], true])
}, 60000)

test("a listener that only starts again begins no run", async () => {
  refresh = "1"
  try {
    start()
    await until("it waits again", async () => {
      const waits = screen().split("Waits for the Board")
      return waits.length > 3
    })
    expect(runs()).toEqual([])
  } finally {
    refresh = ""
  }
}, 60000)
