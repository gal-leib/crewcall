/**
 * The MCP canary: a real Claude Code session and a real Codex session each call a lead's tool on the Board app's
 * MCP endpoint, the app restarts under them, and the same session's next call works. A real Claude Code worker keeps
 * its tools across a compaction, and resends a submit the app's restart cut off between its reply and its hold.
 * Against a throwaway Board and a copy of the app from this checkout on spare ports; the MCP settings are launch.sh's.
 * Run it after each Claude Code or Codex update:
 *
 *   bun run e2e:canary
 *
 * It needs a logged-in `claude` and `codex` on PATH and spends a few short turns.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { BOARD_CLI } from "@orchestration/agents/Claims"
import { Thread } from "@orchestration/core/Domain"
import { BoardId, Channel, Profile, RexSessionId, type TokenHash } from "@orchestration/core/Ids"
import { type Token, TokenWhere } from "@orchestration/core/state/Launches"
import type { Subprocess } from "bun"
import { Option, Schema } from "effect"
import { toolsOf } from "../../../packages/agents/src/Launch.ts"
import { freePort, LocalBoard, sleep, tempDir } from "../../../packages/core/test/LocalBoard.ts"
import { leadToken, putToken, workerToken } from "../../../packages/mcp/test/Tokens.ts"

const APP = Path.join(import.meta.dir, "../../../apps/app/src/server/main.ts")
const channel = "canary"
const lead = "canary-lead"
/** The lead tools this Codex canary allows by name. Mcp.integration.ts checks the names offered on the wire. */
const TOOLS = toolsOf("lead")

let board: LocalBoard
let state: string
let mcpPort = 0
let appPort = 0
let app: Subprocess | undefined
let token = ""

const TIMEOUT = 300_000
setDefaultTimeout(TIMEOUT)

const url = () => `http://127.0.0.1:${mcpPort}/mcp`

/** The app from this checkout; up once its endpoint answers (401, with no token), within a minute. */
const startApp = async (env: Record<string, string> = {}, until = Date.now() + 60_000) => {
  app = Bun.spawn([process.execPath, APP], {
    env: {
      ...process.env,
      PORT: String(appPort),
      MCP_PORT: String(mcpPort),
      BOARD_URL: board.url,
      XDG_STATE_HOME: state,
      ORCH_DB: Path.join(state, "orchestration", "state.db"),
      ...env
    },
    stdout: "ignore",
    stderr: "ignore"
  })
  for (; Date.now() < until; await sleep(100)) {
    const status = await fetch(url(), { method: "POST", signal: AbortSignal.timeout(1000) }).then(
      (response) => response.status,
      () => 0
    )
    if (status === 401) return
  }
  throw new Error("the app's MCP endpoint did not come up")
}

const stopApp = async () => {
  app?.kill()
  await app?.exited
  app = undefined
}

beforeAll(async () => {
  board = await LocalBoard.start()
  process.env.BOARD_URL = board.url
  await board.ownerSchemas()
  state = tempDir("mcp-canary-state-")
  const migrate = Bun.spawnSync(
    [process.execPath, Path.join(import.meta.dir, "../../../apps/cli/src/state.ts"), "migrate"],
    { env: { ...process.env, XDG_STATE_HOME: state, ORCH_DB: Path.join(state, "orchestration", "state.db") } }
  )
  if (migrate.exitCode !== 0) throw new Error(migrate.stderr.toString())
  ;[mcpPort, appPort] = [await freePort(), await freePort()]
  ;({ token } = launched(leadToken(where(lead))))
  await startApp()
})

afterAll(async () => {
  await stopApp()
  await board?.dispose()
  if (state) Fs.rmSync(state, { recursive: true, force: true })
})

/** Where an agent of `profile` runs, as its launch keeps it. */
const where = (profile: string) =>
  TokenWhere.make({
    profile: Profile.make(profile),
    channel: Channel.make(channel),
    cwd: state,
    path: process.env.PATH ?? "",
    board: board.url,
    rex_session: Option.some(RexSessionId.make("-"))
  })

/** What a launch keeps for an agent: its token's row in the state database. The token. */
const launched = (tokenOf: (hash: TokenHash) => Token) =>
  putToken(Path.join(state, "orchestration", "state.db"), tokenOf)

/** A later task of the lead's, for it to park. */
const task = async () =>
  String(
    (
      await board.exec(
        lead,
        "tasks",
        "create",
        channel,
        "Later: canary",
        "--label",
        "later=1",
        "--label",
        `wake=${lead}`
      )
    ).task.id
  )

const readThread = async (id: string) => Schema.decodeUnknownSync(Thread)(await board.exec(undefined, "read", id))

/** The lead's park reply on `id`, once it is there. */
const parked = async (id: string) =>
  (await readThread(id)).replies.find((reply) => reply.by.profile === lead && reply.text.startsWith("Parked:"))

/**
 * One session's turn: park the first task, wait in the shell while the app restarts, then park the second. The app
 * is restarted as soon as the first park is on the Board; the second must land after it is up again.
 */
const acrossRestart = async (session: (prompt: string) => Subprocess<"ignore", "pipe", "pipe">) => {
  const [first, second] = [await task(), await task()]
  const restartedFile = Path.join(state, `restarted-${first}`)
  const prompt =
    `Use the orchestration MCP server's park tool twice. First call park with {"task": "${first}", "when": ` +
    `"canary first"}. Then run this shell command, in the foreground, and wait for it to end: ` +
    `\`for i in $(seq 120); do test -f ${restartedFile} && break; sleep 1; done\`. Then call park with ` +
    `{"task": "${second}", "when": "canary second"}. Then reply with the word done. Do nothing else.`
  const child = session(prompt)
  // Both pipes read from the start, so a child that fills one never stalls, and what it said is there after it ends.
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]).then(
    (parts) => parts.join("\n"),
    (error: unknown) => `(its output: ${String(error)})`
  )
  // One deadline for the whole turn, a minute inside the test's timeout: time for the cleanup below.
  const deadline = Date.now() + TIMEOUT - 60_000
  try {
    // The app's restart keeps its own minute.
    while ((await parked(first)) === undefined) {
      if (Date.now() > deadline - 60_000) throw new Error("no first park")
      await sleep(250)
    }
    const pid = app?.pid
    await stopApp()
    await startApp()
    const restarted = Date.now()
    Fs.writeFileSync(restartedFile, "")
    expect(app?.pid).not.toBe(pid)
    await Promise.race([child.exited, sleep(Math.max(0, deadline - Date.now()))])
    if (child.exitCode === null) throw new Error("the session did not end")
    const after = await parked(second)
    if (after === undefined) throw new Error("no second park")
    expect(Date.parse(after.createdAt)).toBeGreaterThan(restarted)
  } catch (error) {
    // Ended before its output is read: a session still running would hold its pipes open past the test's timeout.
    child.kill("SIGKILL")
    await child.exited
    throw new Error(`${error instanceof Error ? error.message : String(error)}: ${await output}`, { cause: error })
  }
}

/** The MCP settings launch.sh gives a Claude agent. */
const claudeConfig = () =>
  JSON.stringify({
    mcpServers: {
      orchestration: {
        type: "http",
        url: url(),
        headers: { Authorization: "Bearer ${BOARD_MCP_TOKEN}" },
        alwaysLoad: true
      }
    }
  })

test("a Claude Code lead's tool call works across a restart of the app", async () => {
  const work = tempDir("mcp-canary-claude-")
  await acrossRestart((prompt) =>
    Bun.spawn(
      [
        "claude",
        "-p",
        "--model",
        "haiku",
        "--setting-sources",
        "project,local",
        "--strict-mcp-config",
        "--mcp-config",
        claudeConfig(),
        "--output-format",
        "stream-json",
        "--verbose",
        "--allowedTools",
        "mcp__orchestration",
        "Bash",
        "--",
        prompt
      ],
      { cwd: work, env: { ...process.env, BOARD_MCP_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe" }
    )
  )
  Fs.rmSync(work, { recursive: true, force: true })
})

test("a Codex lead's tool call works across a restart of the app", async () => {
  const work = tempDir("mcp-canary-codex-")
  const settings = [
    `mcp_servers.orchestration.url="${url()}"`,
    'mcp_servers.orchestration.bearer_token_env_var="BOARD_MCP_TOKEN"',
    "mcp_servers.orchestration.required=true",
    `mcp_servers.orchestration.enabled_tools=[${TOOLS.map((tool) => `"${tool}"`).join(",")}]`,
    ...TOOLS.map((tool) => `mcp_servers.orchestration.tools.${tool}.approval_mode="approve"`),
    'model_reasoning_effort="low"'
  ]
  await acrossRestart((prompt) =>
    Bun.spawn(
      [
        "codex",
        "exec",
        "--skip-git-repo-check",
        "-s",
        "read-only",
        ...settings.flatMap((setting) => ["-c", setting]),
        prompt
      ],
      { cwd: work, env: { ...process.env, BOARD_MCP_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe" }
    )
  )
  Fs.rmSync(work, { recursive: true, force: true })
})

const worker = "canary-fix"

/** A task of the lead's for the worker, and the worker's token for it. */
const workerTask = async () => {
  const id = String(
    (await board.exec(lead, "tasks", "create", channel, "Canary work", "--label", `wake=${lead}`)).task.id
  )
  return { id, token: launched(workerToken(where(worker), BoardId.make(id))).token }
}

/** One Claude Code process taking turns on stdin (stream-json), as a pane's session does; each turn's result awaited. */
const claudeTurns = (workerToken: string) => {
  const work = tempDir("mcp-canary-worker-")
  const child = Bun.spawn(
    [
      "claude",
      "-p",
      "--model",
      "haiku",
      "--setting-sources",
      "project,local",
      "--strict-mcp-config",
      "--mcp-config",
      claudeConfig(),
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--allowedTools",
      "mcp__orchestration",
      "Bash"
    ],
    {
      cwd: work,
      env: { ...process.env, BOARD_MCP_TOKEN: workerToken },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe"
    }
  )
  const lines: Array<string> = []
  // Read through a function: the loop below waits on the reader's count.
  const results = () => lines.filter((line) => line.includes('"type":"result"')).length
  void (async () => {
    const decoder = new TextDecoder()
    let rest = ""
    for await (const chunk of child.stdout) {
      rest += decoder.decode(chunk, { stream: true })
      const parts = rest.split("\n")
      rest = parts.pop() ?? ""
      lines.push(...parts)
    }
  })()
  const turn = async (text: string, deadline = Date.now() + 180_000) => {
    const before = results()
    await child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`)
    await child.stdin.flush()
    while (results() === before) {
      if (Date.now() > deadline || child.exitCode !== null)
        throw new Error(`no answer to "${text.slice(0, 40)}": ${lines.slice(-20).join("\n")}`)
      await sleep(250)
    }
  }
  const end = async () => {
    await child.stdin.end()
    await Promise.race([child.exited, sleep(10_000)])
    child.kill("SIGKILL")
    Fs.rmSync(work, { recursive: true, force: true })
  }
  return { turn, end, lines }
}

/** The worker's calls of `tool` in a session's output, after the line at `from`. */
const callsOf = (lines: ReadonlyArray<string>, tool: string, from = 0) =>
  lines.slice(from).filter((line) => line.includes('"type":"tool_use"') && line.includes(`mcp__orchestration__${tool}`))

const workerReplies = async (id: string) =>
  (await readThread(id)).replies.filter((reply) => reply.by.profile === worker)

test("a Claude Code worker keeps its tools across a compaction", async () => {
  const { id, token: workerToken } = await workerTask()
  const session = claudeTurns(workerToken)
  try {
    await session.turn("Call the orchestration MCP server's task tool once, then reply with its state field only.")
    expect(callsOf(session.lines, "task")).toHaveLength(1)
    await session.turn("/compact")
    const compacted = session.lines.findIndex((line) => line.includes("compact_boundary"))
    expect(compacted).toBeGreaterThan(-1)
    await session.turn("Call the orchestration MCP server's claim tool once, then reply with the word done.")
    expect(callsOf(session.lines, "claim", compacted)).toHaveLength(1)
    expect((await board.exec(undefined, "read", id)).message.task.claim.actor).toEndWith(`+${worker}`)
  } finally {
    await session.end()
  }
})

test("a Claude Code worker's submit cut off by a restart of the app, between its reply and its hold, is resent once", async () => {
  const { id, token: workerToken } = await workerTask()
  // The app's board CLI, which kills the app as it would hold the task: the reply is on the Board, the hold not.
  const dying = Path.join(state, "dying.mjs")
  Fs.writeFileSync(
    dying,
    `if (process.argv.includes("block")) process.kill(process.ppid, "SIGKILL")\nawait import(${JSON.stringify(BOARD_CLI)})\n`
  )
  await stopApp()
  await startApp({ BOARD_CLI: dying })
  const restartedFile = Path.join(state, `restarted-${id}`)
  const session = claudeTurns(workerToken)
  try {
    await session.turn("Call the orchestration MCP server's claim tool once, then reply with the round it gave.")
    const submitting = session.turn(
      'Call the orchestration MCP server\'s submit tool with the round claim gave you, check "the canary" and ' +
        'result "Canary result.". If the call fails, run this shell command in the foreground and wait for it to ' +
        `end: \`for i in $(seq 120); do test -f ${restartedFile} && break; sleep 1; done\`, then call submit again ` +
        "with the same input, once. Then reply with the word done."
    )
    // The app dies at the hold; it comes back with this checkout's board CLI.
    await Promise.race([app?.exited, sleep(170_000)])
    expect(app?.exitCode ?? app?.signalCode).not.toBeNull()
    app = undefined
    await startApp()
    Fs.writeFileSync(restartedFile, "")
    await submitting
    expect(callsOf(session.lines, "submit").length).toBeGreaterThanOrEqual(2)
    expect(await workerReplies(id)).toHaveLength(1)
    expect((await board.exec(undefined, "read", id)).message.task.blocked).toEqual({
      kind: "review",
      reason: "the canary"
    })
  } finally {
    await session.end()
  }
})
