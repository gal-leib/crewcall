/**
 * The agents' MCP endpoint (Mcp.ts) against a throwaway local Board, in this process through `HttpRouter.toWebHandler`:
 * who may call, which tools each role is shown, a step run as the caller and sent twice, and a refusal as a tool
 * error. Requests are the 2026-07-28 revision's, sessionless, as Claude Code sends them.
 */
import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Os from "node:os"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { WorkDir } from "@orchestration/agents/Checkouts"
import { BOARD_CLI } from "@orchestration/agents/Claims"
import { GitHub } from "@orchestration/agents/GitHub"
import { toolsOf } from "@orchestration/agents/Launch"
import { type NewWindow, NotFound, Rex, RexError } from "@orchestration/agents/Rex"
import { LeadError } from "@orchestration/agents/StepInputs"
import { RepoChecks, type RepoList } from "@orchestration/agents/SubmitChecks"
import { Action, Actions, Board, Domain, Owner, PageSource, Today } from "@orchestration/core"
import { BoardId, Channel, Profile, RexSessionId, type TokenHash } from "@orchestration/core/Ids"
import { Pane } from "@orchestration/core/Pane"
import { State } from "@orchestration/core/State"
import { TokenWhere } from "@orchestration/core/state/Launches"
import { board as makeBoardClient } from "@vercel/board"
import {
  Array,
  Cause,
  ConfigProvider,
  DateTime,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Schema,
  Scope,
  Stream
} from "effect"
import { Sse } from "effect/encoding"
import { HttpRouter } from "effect/http"
import { Leases } from "../../../apps/cli/src/Leases.ts"
import { onState } from "../../../apps/cli/test/WakeFiles.ts"
import { rexStandIn } from "../../agents/test/RexStandIn.ts"
import { launchDatabase, launchRow } from "../../core/test/LaunchRows.ts"
import { fileBoard, freePort, owner, tempDir } from "../../core/test/LocalBoard.ts"
import { git } from "../../core/test/RepoTestDir.ts"
import { layer, routes } from "../src/Mcp.ts"
import { serialized } from "../src/TaskActions.ts"
import { leadToken, putToken, workerToken } from "./Tokens.ts"

const board = await fileBoard()
let dir: string
let database: string
let handler: (request: Request) => Promise<Response>
let dispose: () => Promise<void>
let tests = 0
let channel = ""
let profile = ""
const stateHome = process.env.XDG_STATE_HOME
const codexHome = process.env.CODEX_HOME
const userHome = process.env.HOME
const configHome = process.env.XDG_CONFIG_HOME

beforeEach(async () => {
  tests += 1
  channel = `mcp${tests}`
  profile = `${channel}-lead`
  dir = tempDir("mcp-")
  // Where the launches, their tokens and the starts are: this test's, not the user's.
  process.env.XDG_STATE_HOME = dir
  // The home whose levels file a launch reads. The board CLI and the endpoint still share one place for claims.
  process.env.HOME = dir
  process.env.XDG_CONFIG_HOME = configHome ?? Path.join(Os.homedir(), ".config")
  database = (await launchDatabase(Path.join(dir, "state.db"))).file
  // Codex's config, where a Codex launch finds its Stop hook.
  process.env.CODEX_HOME = Path.join(dir, ".codex")
  Fs.mkdirSync(process.env.CODEX_HOME)
  Fs.mkdirSync(Path.join(dir, "work"))
  Fs.mkdirSync(Path.join(dir, ".local/bin"), { recursive: true })
  for (const command of ["claude", "codex", "agy"])
    Fs.writeFileSync(Path.join(dir, ".local/bin", command), "#!/bin/sh\n", { mode: 0o755 })
  Fs.writeFileSync(
    Path.join(process.env.CODEX_HOME, "hooks.json"),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "/x/scripts/wake.sh --hook" }] }] } })
  )
  closed.length = 0
  status = "gone"
  opening = 0
  opened.length = 0
  missingSessions.clear()
  lists.clear()
  ;({ handler, dispose } = serve())
})

/** The home's levels file. */
const writeLevels = (levels: unknown) => {
  Fs.mkdirSync(Path.join(dir, ".config/orchestration"), { recursive: true })
  Fs.writeFileSync(Path.join(dir, ".config/orchestration/levels.json"), JSON.stringify(levels))
}

/** Both programs' own files, with the percent used of a week that ends in an hour. */
const writeAllowances = (used: { claude: number; codex: number }) => {
  const resets = Math.floor(Date.now() / 1000) + 3600
  const cache = Path.join(dir, ".cache/ccstatusline")
  const sessions = Path.join(dir, ".codex/sessions/2026/01/08")
  for (const folder of [cache, sessions]) Fs.mkdirSync(folder, { recursive: true })
  const weeklyResetAt = new Date(resets * 1000).toISOString()
  Fs.writeFileSync(Path.join(cache, "usage-1a.json"), JSON.stringify({ weeklyUsage: used.claude, weeklyResetAt }))
  const primary = { used_percent: used.codex, window_minutes: 10080, resets_at: resets }
  const line = JSON.stringify({ payload: { type: "token_count", rate_limits: { primary, secondary: null } } })
  Fs.writeFileSync(Path.join(sessions, "rollout-1.jsonl"), `${line}\n`)
}

/** The tabs launch_worker's launches opened. */
const opened: Array<NewWindow> = []
const closed: Array<string> = []
let status = "gone"
/** How long a tab takes to open, in ms: a test of two starts at once sets it, so they overlap. */
let opening = 0
const missingSessions = new Set<RexSessionId>()
const missing = (id: string) => Effect.fail(new RexError({ reason: new NotFound({ message: `no such target ${id}` }) }))

/** Rex as a launch uses it. */
const launching = Layer.succeed(
  Rex,
  rexStandIn({
    call: (pane, method) =>
      Effect.gen(function* () {
        if (status === "missing") return yield* missing(pane)
        if (method === "process" && status === "shell")
          return '{"child":{"pid":1,"argv0":"-fish"},"foreground":{"pid":1}}'
        if (method === "process") return status === "gone" ? "{}" : '{"child":{"pid":1}}'
        return JSON.stringify({ records: status === "unknown" ? [] : [{ state: status }] })
      }),
    close: (pane) =>
      Effect.sync(() => {
        closed.push(pane)
      }),
    open: (window) =>
      Effect.gen(function* () {
        const session = Option.getOrElse(window.session, () => RexSessionId.make("sess-lead"))
        if (missingSessions.has(session)) return yield* missing(session)
        yield* Effect.sleep(opening)
        opened.push(window)
        return { pane: Pane.make(opened.length === 1 ? "block:w" : `block:w-${opened.length}`), session }
      })
  })
)

/** What reading each repo's checks list gives a submit, by `owner/repo`: no list for a repo not here. */
const lists = new Map<string, Effect.Effect<Option.Option<RepoList>, LeadError>>()
const listedAs = (list: RepoList) => lists.set(list.repo, Effect.succeedSome(list))
const unreadable = (repo: string) => lists.set(repo, Effect.fail(new LeadError({ message: `cannot read ${repo}` })))

const repoChecks = Layer.succeed(
  RepoChecks,
  RepoChecks.of({
    listed: (ref) =>
      Effect.suspend(() =>
        Option.getOrElse(Option.fromUndefinedOr(lists.get(`${ref.owner}/${ref.repo}`)), () => Effect.succeedNone)
      )
  })
)

// The default provider may have cached another test's Board before this server started.
const boardConfig = () =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...process.env, BOARD_URL: board.url } }))

/** The endpoint as the app mounts it, with `cli` as the board CLI a worker's claim writes run. */
const serve = (
  cli = BOARD_CLI,
  afterToken: Effect.Effect<void> = Effect.void,
  afterLookup: Effect.Effect<void> = Effect.void,
  afterLock: (taken: boolean) => Effect.Effect<void> = () => Effect.void
) =>
  HttpRouter.toWebHandler(
    routes({
      board: board.url,
      cli,
      launching,
      endpoint: "http://127.0.0.1:4199/mcp",
      github: Layer.mock(GitHub, {}),
      repoChecks
    }).pipe(
      Layer.updateService(State, (state) => ({
        ...state,
        launches: {
          ...state.launches,
          takeStart: (...args) => state.launches.takeStart(...args).pipe(Effect.tap(afterLock)),
          token: (hash) => state.launches.token(hash).pipe(Effect.tap(() => afterLookup)),
          putToken: (row) => state.launches.putToken(row).pipe(Effect.tap(() => afterToken))
        }
      })),
      Layer.provide(Layer.succeed(WorkDir, Path.join(dir, "work"))),
      Layer.provide(boardConfig()),
      Layer.provide(BunServices.layer),
      Layer.provide(State.layer(database))
    ),
    { disableLogger: true }
  )

afterEach(async () => {
  await dispose()
  Fs.rmSync(dir, { recursive: true, force: true })
  if (stateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = stateHome
  if (codexHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = codexHome
  process.env.HOME = userHome
  if (configHome === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = configHome
})

/** Where a launch of `who` runs, on the Board `on`; without its Rex session while its pane opens (not `opened`). */
const where = (who: string, on: string, opened: boolean) =>
  TokenWhere.make({
    profile: Profile.make(who),
    channel: Channel.make(channel),
    cwd: "/work/lead",
    path: "/lead/bin:/usr/bin:/bin",
    board: on,
    rex_session: Option.filter(Option.some(RexSessionId.make("sess-lead")), () => opened)
  })

/** A lead's launch token on the Board `on`, kept as a launch keeps it. */
const launch = (on = board.url, opened = true) => putToken(database, leadToken(where(profile, on, opened)))

/** A worker's launch token on `task`, as `who`. */
const launchWorker = (task: string, who = profile) =>
  putToken(database, workerToken(where(who, board.url, true), BoardId.make(task)))

/** Forgets a launch's token, as a close or resume does. */
const forget = (hash: TokenHash) =>
  Effect.runPromise(State.use(({ launches }) => launches.dropToken(hash)).pipe(Effect.provide(State.layer(database))))

const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }
}

let ids = 0
const post = (token: string | undefined, method: string, params: Record<string, unknown>, headers = {}) =>
  handler(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...headers
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++ids, method, params: { ...params, _meta: meta } })
    })
  )

// `any`: the JSON-RPC answer, read field by field
const rpc = async (token: string, method: string, params: Record<string, unknown> = {}): Promise<any> => {
  const response = await post(token, method, params)
  expect(response.status).toBe(200)
  return response.json()
}

const call = async (token: string, name: string, args: Record<string, unknown>) => {
  const answer = await rpc(token, "tools/call", { name, arguments: args })
  if (answer.error !== undefined) return { error: answer.error as { code: number; message: string } }
  const result = answer.result as { isError: boolean; content: Array<{ text: string }> }
  return { isError: result.isError, text: result.content.map((part) => part.text).join("") }
}

const read = (id: string) => board.exec(undefined, "read", id)
const task = async (lead = profile, ch = channel) =>
  String((await board.exec(lead, "tasks", "create", ch, "Ship the redesign", "--label", `wake=${lead}`)).task.id)

const recordWorker = async (id: string, worker: string, token_hash = Option.none<TokenHash>()) => {
  const state = await launchDatabase(database)
  const launch = launchRow({
    token_hash,
    channel: Channel.make(channel),
    profile: Profile.make(worker),
    task: BoardId.make(id),
    env: { BOARD_URL: board.url }
  })
  await state.run((launches) => launches.open(launch))
  await board.exec(profile, "label", id, `pane=${launch.block}`)
}

const closeWorker = async (id: string) => {
  const state = await launchDatabase(database)
  await state.run((launches) => launches.close(Pane.make("block:w")))
  await board.exec(profile, "label", id, "--unset", "pane")
}

/** The director's action on task `id`, as the app writes it. */
const ownerSays = (id: string, action: Action.Action) =>
  board.exec(undefined, "reply", id, Action.format({ action, mention: Domain.actorOf(owner, profile) }))

/** The director's start of task `id`, on the runtime they chose. */
const ownerStarts = (id: string, runtime: Action.Runtime | null) =>
  ownerSays(id, Action.Action.cases.Start.make({ runtime, note: "Go." }))

const question = {
  question: "Ship the redesign now?",
  why: "It changes what customers see.",
  options: [
    { name: "Ship now", happens: "Customers see it today.", cost: "No soak time." },
    { name: "Wait a week", happens: "It soaks on staging.", cost: "A week later." }
  ],
  recommend: { option: "Wait a week", because: "Staging found two bugs last time." },
  know: [],
  dontKnow: []
}

describe("who may call", () => {
  test("no token, an unknown one, or a launch removed since: 401, before any MCP", async () => {
    const { token, hash } = launch()
    expect((await post(undefined, "tools/list", {})).status).toBe(401)
    expect((await post("not-a-token-of-any-launch", "tools/list", {})).status).toBe(401)
    expect((await post(token, "tools/list", {})).status).toBe(200)
    await forget(hash)
    const removed = await post(token, "tools/list", {})
    expect(removed.status).toBe(401)
    expect(removed.headers.get("www-authenticate")).toContain("Bearer")
  })

  test("a database that cannot be read: 503, not a token refused", async () => {
    const { token } = launch()
    const db = new Database(database)
    db.run("ALTER TABLE tokens RENAME TO tokens_gone")
    db.close()
    const answer = await post(token, "tools/list", {})
    expect(answer.status).toBe(503)
    expect(answer.headers.get("www-authenticate")).toBeNull()
  })

  test("a launch on another Board: 401", async () => {
    const { token } = launch("http://127.0.0.1:1/api/board")
    expect((await post(token, "tools/list", {})).status).toBe(401)
  })

  test("a browser's Origin: 403, even with a known token", async () => {
    const { token } = launch()
    expect((await post(token, "tools/list", {}, { origin: "https://evil.example" })).status).toBe(403)
  })
})

/** A role's tools as launch.sh lets a Codex agent use them by name: its `LEAD_TOOLS=(...)` or `WORKER_TOOLS=(...)`. */
describe("the list", () => {
  test("a lead is shown the lead's steps, each with its input and description; a worker none of them", async () => {
    const lead = await rpc(launch().token, "tools/list")
    // biome-ignore lint/suspicious/noExplicitAny: the JSON-RPC answer
    const tools = lead.result.tools as Array<any>
    // A launch lets a Codex lead use these by name: the same list.
    expect(toolsOf("lead")).toEqual(tools.map((tool) => tool.name))
    expect(toolsOf("lead")).toContain("launch_worker")
    const ask = tools.find((tool) => tool.name === "ask_owner")
    expect(ask.description).toContain("Put a question")
    expect(ask.inputSchema.additionalProperties).toBe(false)
    expect(ask.inputSchema.properties.task.description).toContain("task the ask is on")
    expect(ask.inputSchema.properties).not.toHaveProperty("channel")
    expect(tools.find((tool) => tool.name === "note_show").annotations.readOnlyHint).toBe(true)

    const worker = await rpc(launchWorker("1", `${channel}-fix`).token, "tools/list")
    // biome-ignore lint/suspicious/noExplicitAny: the JSON-RPC answer
    const workers = worker.result.tools as Array<any>
    expect(toolsOf("worker")).toEqual(workers.map((tool) => tool.name))
    const submit = workers.find((tool) => tool.name === "submit")
    expect(submit.inputSchema.properties).not.toHaveProperty("task")
    expect(submit.inputSchema.properties.round.description).toContain("round")
    expect(workers.find((tool) => tool.name === "task").annotations.readOnlyHint).toBe(true)
    const refused = await call(launchWorker("1").token, "note_show", {})
    expect(refused.error?.message).toContain("not found")
    const leadOnly = await call(launch().token, "claim", {})
    expect(leadOnly.error?.message).toContain("not found")
  })
})

const appActions = (afterWrite: Effect.Effect<void> = Effect.void) =>
  serialized.pipe(
    Layer.updateService(Actions, (actions) => ({
      ...actions,
      send: (request) => actions.send(request).pipe(Effect.tap(() => afterWrite))
    })),
    Layer.provide(Actions.live),
    Layer.provide(Board.layer),
    Layer.provide(boardConfig())
  )

test("app note and lead completion exclude each other, then a lost response replays", async () => {
  const { token } = launch()
  const id = await task()
  const other = await task()
  await call(token, "ask_owner", { task: id, data: question })
  await makeBoardClient()
    .as(profile)
    .post(channel, { text: "Project", labels: { state: "current", wake: profile } })
  const send = (task: string | null, key: string, after = Effect.void) =>
    onState(database)(
      Actions.use((s) =>
        s.send({
          task,
          channel,
          id: key + "-" + task,
          seen: null,
          fromCompleted: false,
          action: Action.Action.cases.NoteFromOwner.make({ text: "Check again" })
        })
      ).pipe(Effect.provide(appActions(after)))
    )
  expect(await send("#123", "invalid").catch((e: unknown) => e)).toMatchObject({
    _tag: "ActionRejected",
    message: "Use a numeric task ID without #."
  })
  const waiting = Promise.withResolvers<void>()
  const observed: Array<boolean> = []
  const original = handler
  const race = serve(BOARD_CLI, Effect.void, Effect.void, (taken) =>
    Effect.promise(async () => {
      observed.push(taken)
      if (!taken) return waiting.resolve()
      for (const key of ["first", "late"])
        expect(await send(id, key).catch((e: unknown) => e)).toMatchObject({ _tag: "ActionStale", busy: true })
      expect((await send(other, "other")).id).toBeTruthy()
      expect((await send(null, "project")).id).toBeTruthy()
    })
  )
  try {
    handler = race.handler
    // Hold the app lease after posting until the lead actually tries to take it.
    const completion = Promise.withResolvers<Awaited<ReturnType<typeof call>>>()
    const first = await send(
      id,
      "first",
      Effect.promise(async () => {
        completion.resolve(call(token, "answered", { task: id, did: "Checked", complete: "Ready", answer: "Proceed" }))
        await Promise.race([waiting.promise, completion.promise])
      })
    )
    expect((await completion.promise).isError).toBe(false)
    expect(observed[0]).toBe(false)
    expect(observed.at(-1)).toBe(true)
    expect((await send(id, "first")).id).toBe(first.id)
    expect(await send(id, "late").catch((e: unknown) => e)).toMatchObject({ _tag: "ActionStale" })
    const before = await read(id)
    expect(before.message.task.state).toBe("completed")
    expect(before.replies).toHaveLength(3)
  } finally {
    handler = original
    await race.dispose()
  }
}, 15000)

describe("a step", () => {
  test("ask_owner counts the title and separator in the Board message limit", async () => {
    const { token } = launch()
    const ask = (brief: string) =>
      call(token, "ask_owner", { decision: { title: "iOS", brief }, part_of: "none", data: question })
    expect((await ask("x".repeat(9996))).isError).toBe(false)
    expect((await ask("x".repeat(9997))).isError).toBe(true)
    expect((await ask("invalid\0brief")).isError).toBe(true)
    expect((await ask("invalid\ud800brief")).isError).toBe(true)
  })

  test("ask_owner retries literal titles independently of identical legacy text", async () => {
    const { token } = launch()
    const decision = { title: "#123 iOS 🚀", brief: "Inspect imports\nKeep this line." }
    const text = `${decision.title}\n${decision.brief}`
    const ask = async (value: string | typeof decision) => {
      const result = await call(token, "ask_owner", { decision: value, part_of: "none", data: question })
      expect(result.isError).toBe(false)
    }
    const search = async (query: string) => (await board.exec(undefined, "read", channel, "--text", query)).threads
    await ask(text)
    await ask(decision)
    await ask(decision)
    const roots = await search("#123 iOS")
    expect(roots).toHaveLength(2)
    const [marked, legacy] = roots[0].message.labels["task-format"] ? roots : roots.toReversed()
    expect(legacy.message.labels["task-format"]).toBeUndefined()
    expect(marked.message.labels["task-format"]).toBe("v1")
    expect(marked.message.text).toBe(text)
    expect(marked.replies).toBe(1)
    const id = marked.message.id
    expect(id).not.toBe(legacy.message.id)
    await board.exec(profile, "edit", id, "eBay 🚀\nNew brief")
    const edited = await search("ebay")
    expect(edited).toHaveLength(1)
    expect(edited[0].message.id).toBe(id)
    expect(edited[0].message.labels["task-format"]).toBe("v1")
    expect(await search("#123 iOS")).toHaveLength(1)
  }, 30000)

  test("ask_owner runs as the caller, on its channel; sent twice, it writes once", async () => {
    const { token } = launch()
    const id = await task()
    const first = await call(token, "ask_owner", { task: id, data: question })
    expect(first.isError).toBe(false)
    expect(first.text).toMatch(
      new RegExp(`^asked on #${id}: reply #\\d+ with owner-question@1, labelled ask=owner, held for the decision$`)
    )
    const again = await call(token, "ask_owner", { task: id, data: question })
    expect(again.isError).toBe(false)
    const thread = await read(id)
    expect(thread.replies).toHaveLength(1)
    expect(thread.replies[0].by.profile).toBe(profile)
    expect(thread.message.labels.ask).toBe("owner")
    expect(thread.message.task.state).toBe("blocked")
  })

  test("a to-do asked as a question: Done from the app, then answered completes the task", async () => {
    const { token } = launch()
    const id = await task()
    const todo = {
      ...question,
      question: "Turn on previews for the demo project",
      why: "The design team needs a link to the next build.",
      options: [
        { name: "Done", happens: "The lead opens the build and checks that Preview loads.", cost: "Two minutes." },
        { name: "I can't", happens: "The lead helps on this thread.", cost: "The link waits." }
      ],
      recommend: { option: "Done", because: "only the director can change this setting" }
    }
    const details = "In project settings, turn on Previews and save."
    expect((await call(token, "ask_owner", { task: id, data: todo, details })).isError).toBe(false)
    const finish = () => call(token, "answered", { task: id, did: "Preview loads.", complete: "Previews are on." })
    expect((await finish()).text).toContain("has not answered")
    const pages = PageSource.live.pipe(Layer.provide(Board.layer), Layer.provide(boardConfig()))
    await onState(database)(
      Effect.gen(function* () {
        const page = yield* PageSource.use((p) => p.task(id))
        const actions = yield* Actions
        yield* actions.send({
          task: id,
          channel,
          id: `done-${id}`,
          seen: page.lastActivityAt,
          responseVersion: Option.getOrThrow(page.responseVersion),
          action: Action.Action.cases.Decision.make({ option: "Done", note: null })
        })
      }).pipe(Effect.provide(Layer.merge(pages, appActions())))
    )
    expect((await finish()).isError).toBe(false)
    const { message } = await read(id)
    expect(message.task).toMatchObject({ state: "completed", result: "Previews are on." })
    expect(message.labels.ask).toBeUndefined()
  })

  test("a refusal is a tool error with the step's sentence, and nothing is written", async () => {
    const { token } = launch()
    const theirs = await task("other-lead", "other")
    const refused = await call(token, "ask_owner", { task: theirs, data: question })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain(`#${theirs} is other-lead's task`)
    expect((await read(theirs)).replies).toHaveLength(0)
  })

  test("an input that does not fit, an extra property among them, is refused before the step runs", async () => {
    const { token } = launch()
    const id = await task()
    const extra = await call(token, "ask_owner", { task: id, data: question, channel: "other" })
    expect(extra).toEqual({
      isError: true,
      text: `Invalid parameters for tool 'ask_owner': Expected no excess property\n  at ["channel"]`
    })
    const both = await call(token, "ask_owner", { task: id, decision: "Ship?", part_of: "none", data: question })
    expect(both.isError).toBe(true)
    expect(both.text).toContain("task or decision, not both")
    const field = await call(token, "ask_owner", { task: id, data: { ...question, reason: "Staging is quiet." } })
    expect(field.text).toContain(`["data"]["reason"]`)
    expect(field.text).not.toContain("step")
    expect((await read(id)).replies).toHaveLength(0)
  })

  test("note_write then note_show: the note in the caller's channel, and its revision", async () => {
    const { token } = launch()
    const note = { direction: "Ship it once it soaks.", stuck: [], next: "Watch staging." }
    const written = await call(token, "note_write", { file: JSON.stringify(note) })
    expect(written.text).toMatch(new RegExp(`^posted the state note of ${channel}: #\\d+$`))
    expect((await call(token, "note_write", { file: JSON.stringify(note) })).text).toContain("already says this")
    const shown = await rpc(token, "tools/call", { name: "note_show", arguments: {} })
    expect(shown.result.structuredContent.text).toContain("json#owner-note@2")
    expect(Number.isInteger(shown.result.structuredContent.revision)).toBe(true)
  })

  test("launch_worker launches as the lead: in its folder and Rex session, on its Board, its PATH the pane's", async () => {
    const { token } = launch()
    const id = await task()
    // The app's own settings stay the app's.
    process.env.OWNER_LOGIN = "owner@example.com"
    await ownerStarts(id, "codex")
    // An empty model, as a tool call may send for an option it leaves out, is none.
    const started = await call(token, "launch_worker", {
      task: id,
      profile: `${channel}-redesign`,
      part_of: "none",
      level: "hard",
      model: "",
      cli: ["--strict-mcp-config"]
    })
    expect(started.text).toMatch(new RegExp(`^started #${id}: launched ${channel}-redesign on Codex, reply #\\d+$`))
    expect(opened).toHaveLength(1)
    const [tab] = opened
    const title = `${channel[0]?.toUpperCase()}${channel.slice(1)} · Ship the redesign`
    expect(tab).toMatchObject({ cwd: "/work/lead", title })
    expect(tab?.session).toEqual(Option.some(RexSessionId.make("sess-lead")))
    const argv = tab?.argv ?? []
    expect(argv.slice(0, 5)).toEqual([
      "env",
      "PATH=/lead/bin:/usr/bin:/bin",
      `XDG_STATE_HOME=${dir}`,
      `BOARD_URL=${board.url}`,
      `BOARD_PROFILE=${channel}-redesign`
    ])
    expect(argv).toContain("codex")
    expect(argv).not.toContain("--strict-mcp-config")
    expect(argv).toContain("model_reasoning_effort=high")
    // This endpoint's own URL, not the live app's default.
    const profile = Fs.readFileSync(Path.join(dir, ".codex", `board-${channel}-redesign.config.toml`), "utf8")
    expect(profile).toContain('url = "http://127.0.0.1:4199/mcp"')
    expect(argv).not.toContain("-m")
    expect(argv.join(" ")).not.toContain("owner@example.com")
    expect((await read(id)).message.labels.pane).toBe("block:w")
    delete process.env.OWNER_LOGIN
  })

  test("launch_worker whose launch is refused: the launch's reason, and what it said on the way", async () => {
    const { token } = launch()
    const id = await task()
    await ownerStarts(id, null)
    missingSessions.add(RexSessionId.make("sess-lead"))
    const refused = await call(token, "launch_worker", {
      task: id,
      profile: `${channel}-redesign`,
      part_of: "none",
      level: "hard"
    })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("no such target sess-lead")
    expect(opened).toEqual([])
  })

  test("the levels file gives a level its model and effort; the lead's own model wins; an effort below medium is refused", async () => {
    const { token } = launch()
    const levels = async (file: unknown, input = {}) => {
      writeLevels(file)
      const id = await task()
      await ownerStarts(id, "claude")
      const profile = `${channel}-worker${opened.length}`
      const { isError, text } = await call(token, "launch_worker", {
        task: id,
        profile,
        part_of: "none",
        level: "normal",
        ...input
      })
      return { isError, text, said: (await read(id)).replies.at(-1).text, argv: opened.at(-1)?.argv.join(" ") ?? "" }
    }
    const file = { normal: { effort: "xhigh", models: [{ runtime: "claude", model: "sample-model" }] } }
    const chosen = await levels(file)
    expect(chosen.said).toEndWith("on Claude, normal: sample-model, xhigh effort.")
    expect(chosen.argv).toContain("--model sample-model")
    expect(chosen.argv).toContain("--effort xhigh")
    expect((await levels(file, { model: "other" })).said).toEndWith("on Claude, normal: other, xhigh effort.")
    expect((await levels(file, { level: "simple" })).said).toEndWith("on Claude, simple: default model, medium effort.")
    expect(opened).toHaveLength(3)
    const refused = await levels({ normal: { effort: "low" } })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("levels.json")
    expect(refused.text).toContain(`Expected "medium" | "high" | "xhigh"`)
    expect(opened).toHaveLength(3)
  }, 30000)

  test("a start reads what is left of each allowance from the programs' own files", async () => {
    const { token } = launch()
    writeAllowances({ claude: 95, codex: 0 })
    const id = await task()
    await ownerStarts(id, null)
    const args = { task: id, profile: `${channel}-worker`, part_of: "none", level: "normal" }
    expect((await call(token, "launch_worker", args)).isError).toBe(false)
    expect((await read(id)).replies.at(-1).text).toEndWith(
      "on Codex, normal: default model, medium effort. Claude has 5% left."
    )
  }, 30000)

  test("launch_worker checks installed programs on the lead's pane PATH, not the app's", async () => {
    const paneBin = Path.join(dir, "pane-bin")
    Fs.mkdirSync(paneBin, { recursive: true })
    Fs.writeFileSync(Path.join(paneBin, "codex"), "#!/bin/sh\n", { mode: 0o755 })
    Fs.rmSync(Path.join(dir, ".local/bin/claude"))
    Fs.rmSync(Path.join(dir, ".local/bin/codex"))
    const { token } = putToken(database, leadToken({ ...where(profile, board.url, true), path: paneBin }))
    const id = await task()
    await ownerStarts(id, null)
    const args = { task: id, profile: `${channel}-worker`, part_of: "none", level: "normal" }
    const launched = await call(token, "launch_worker", args)
    expect(launched.isError).toBe(false)
    expect(launched.text).toContain("on Codex")
  }, 30000)

  for (const hold of ["blocked", "waiting"]) {
    test(`launch_worker leaves a ${hold} park intact on bad CLI arguments and accepts a corrected retry`, async () => {
      const { token } = launch()
      const id = await task()
      const after = hold === "waiting" ? [await task()] : undefined
      expect((await call(token, "park", { task: id, when: "Ready", after })).isError).toBe(false)
      await ownerStarts(id, "codex")
      const before = await read(id)
      expect(before.message.task.state).toBe(hold)
      const args = { task: id, profile: `${channel}-redesign`, part_of: "none", level: "hard" }
      const refused = await call(token, "launch_worker", { ...args, cli: ["--sandbox", "read-only"] })
      expect(refused.isError).toBe(true)
      expect(refused.text).toContain("Invalid parameters")
      expect(opened).toEqual([])
      expect(await read(id)).toEqual(before)

      expect((await call(token, "launch_worker", args)).isError).toBe(false)
      const { message } = await read(id)
      expect(message.task.state).toBe("ready")
      expect(message.task.needs).toEqual([])
      expect(message.labels.later).toBeUndefined()
      expect(opened).toHaveLength(1)
    })
  }

  test("two calls race for one explicit Start and launch once", async () => {
    const { token } = launch()
    const id = await task()
    await ownerStarts(id, null)
    const input = { task: id, profile: `${channel}-redesign`, part_of: "none", level: "hard" }
    opening = 300
    const answers = await Promise.all([call(token, "launch_worker", input), call(token, "launch_worker", input)])
    expect(opened).toHaveLength(1)
    expect(answers.map((answer) => answer.isError)).toEqual([false, false])
    expect(answers.filter((answer) => answer.text?.includes("already")).length).toBe(1)
    expect((await call(token, "launch_worker", input)).text).toContain("already")
    expect(opened).toHaveLength(1)
    expect(
      (await read(id)).replies.filter((reply: { text: string }) => reply.text.startsWith("Started:"))
    ).toHaveLength(1)
  })

  test("launch_worker before the launch's Rex session is recorded: refused, nothing launched", async () => {
    const { token } = launch(board.url, false)
    const id = await task()
    await ownerStarts(id, null)
    const refused = await call(token, "launch_worker", {
      task: id,
      profile: `${channel}-redesign`,
      part_of: "none",
      level: "hard"
    })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("Rex session is not recorded yet")
    expect(opened).toEqual([])
  })
})

describe("launch_worker", () => {
  test("a ready task launches once across concurrent staffing choices and after cleanup", async () => {
    const { token } = launch()
    const id = await task()
    const args = { task: id, profile: `${channel}-audit`, part_of: "none", level: "hard" }
    const run = (profile = args.profile) => call(token, "launch_worker", { ...args, profile })
    const other = `${channel}-other`
    opening = 300
    const results = await Promise.all([run(), run(other)])
    expect(results.filter((result) => result.text?.includes("already"))).toHaveLength(1)
    expect(opened).toHaveLength(1)
    const original = (await read(id)).replies[0]
    expect(original.text).toStartWith("Started:")
    expect(original.text).not.toContain("terminal")
    await closeWorker(id)
    for (const worker of [args.profile, other])
      expect((await run(worker)).text).toContain(`already: reply #${original.id}`)
    expect(opened).toHaveLength(1)
  }, 30000)

  test("the director's input after token setup stops the launch before Rex opens and rejects a stale retry", async () => {
    const { token } = launch()
    const id = await task()
    const args = { task: id, profile: `${channel}-audit`, part_of: "none", level: "hard" }
    const original = handler
    const race = serve(
      BOARD_CLI,
      Effect.promise(() => board.exec(undefined, "reply", id, "Keep the review local."))
    )
    try {
      handler = race.handler
      const refused = await call(token, "launch_worker", args)
      expect(refused.isError).toBe(true)
      expect(refused.text).toContain("changed before launch")
    } finally {
      handler = original
      await race.dispose()
    }
    expect(opened).toHaveLength(0)
    const thread = await read(id)
    expect(thread.message.labels.pane).toBeUndefined()
    expect(thread.replies).toHaveLength(1)
    expect(thread.replies[0].text).toBe("Keep the review local.")
    using db = new Database(database)
    expect(db.query("SELECT 1 FROM tokens WHERE profile = ?").get(args.profile)).toBeNull()
    expect((await call(token, "launch_worker", args)).text).toContain("newer input")
    expect(opened).toHaveLength(0)
    expect((await call(token, "launch_worker", { ...args, seen: thread.replies[0].id })).isError).toBe(false)
    expect(opened).toHaveLength(1)
  }, 30000)

  test("an ordinary decision stays in the thread. Read newer input before staffing", async () => {
    const { token } = launch()
    const id = await task()
    const args = { task: id, profile: `${channel}-audit`, part_of: "none", level: "hard" }
    const run = (seen?: string) => call(token, "launch_worker", { ...args, seen })
    expect((await call(token, "ask_owner", { task: id, data: question })).isError).toBe(false)
    expect((await run()).text).toContain("Launch only a ready task")
    await ownerSays(id, Action.Action.cases.Decision.make({ option: "Ship now", note: null }))
    expect((await call(token, "answered", { task: id, did: "Recorded the decision." })).isError).toBe(false)
    const ack = (await read(id)).replies.at(-1)
    await board.exec(undefined, "reply", id, "Keep the review local.")
    expect((await run()).text).toContain("newer input")
    expect((await run(ack.id)).text).toContain("newer input")
    expect((await run(await task())).text).toContain("seen must name a message")
    expect(opened).toHaveLength(0)
    expect((await run((await read(id)).replies.at(-1).id)).isError).toBe(false)
    expect((await read(id)).replies.at(-1).text).toStartWith("Started:")
    expect(opened).toHaveLength(1)
  }, 30000)

  test("wait_on_prs validates the whole batch and leaves task dependencies alone", async () => {
    const { token } = launch()
    const id = await task()
    const need = await task()
    await call(token, "park", { task: id, when: "Ready", after: [need] })
    const wait = (...prs: Array<string>) => call(token, "wait_on_prs", { task: id, prs })
    for (const refs of [[], ["acme/demo#1", "bad"], ["acme/" + "x".repeat(256) + "#1"]])
      expect((await wait(...refs)).isError).toBe(true)
    expect((await read(id)).message.labels.after).toBeUndefined()
    for (let i = 0; i < 2; i++) expect((await wait(" acme/demo#1 ", "acme/demo#2", "acme/demo#1")).isError).toBe(false)
    expect((await wait("acme/demo#3")).isError).toBe(true)
    const { message } = await read(id)
    expect(message.labels.after).toBe("acme/demo#1,acme/demo#2")
    expect(message.task.needs).toEqual([need])
  })

  test("wait_on_prs retries never restore consumed entries from the latest batch", async () => {
    const { token } = launch()
    const id = await task()
    const wait = (...prs: Array<string>) => call(token, "wait_on_prs", { task: id, prs })
    expect((await wait("acme/demo#1", "acme/demo#2")).isError).toBe(false)
    await board.exec(profile, "label", id, "after=acme/demo#2")
    expect((await wait("acme/demo#2", "acme/demo#1")).isError).toBe(false)
    expect((await read(id)).message.labels.after).toBe("acme/demo#2")
    await board.exec(profile, "label", id, "--unset", "after")
    expect((await wait("acme/demo#1", "acme/demo#2")).isError).toBe(false)
    expect((await read(id)).message.labels.after).toBeUndefined()
    // The follower has removed the label but has yet to post its reply.
    const next = async (...prs: Array<string>) => {
      const previous = (await read(id)).message.labels["after-batch"]
      return call(token, "wait_on_prs", { task: id, prs, previous })
    }
    expect((await next("acme/demo#1", "acme/demo#3")).text).toContain("at most once per task and PR")
    expect((await read(id)).message.labels.after).toBe("acme/demo#1,acme/demo#3")
    await board.exec(profile, "label", id, "--unset", "after")
    expect((await wait("acme/demo#1", "acme/demo#2")).isError).toBe(true)
    expect((await read(id)).message.labels.after).toBeUndefined()
    expect((await next("acme/demo#1", "acme/demo#3")).text).toContain("at most once per task and PR")
    expect((await read(id)).message.labels.after).toBe("acme/demo#1,acme/demo#3")
  })

  test("wait_on_prs protects another lead's task and existing numbered waits", async () => {
    const { token } = launch()
    const wait = (task: string) => call(token, "wait_on_prs", { task, prs: ["acme/demo#1"] })
    const theirs = await task("other-lead", "other")
    expect((await wait(theirs)).isError).toBe(true)
    expect((await read(theirs)).message.labels.after).toBeUndefined()
    const id = await task()
    await board.exec(profile, "label", id, "after.1=acme/demo#2")
    expect((await wait(id)).isError).toBe(true)
    expect((await read(id)).message.labels.after).toBeUndefined()
  })

  test("only an explicit start releases later work and a newer instruction stops a stale Start", async () => {
    const { token } = launch()
    const id = await task()
    const args = { task: id, profile: `${channel}-audit`, part_of: "none", level: "hard" }
    const run = (extra = {}) => call(token, "launch_worker", { ...args, ...extra })
    await board.exec(profile, "label", id, "later=1")
    expect((await run()).text).toContain("The director has not started")
    expect((await call(token, "park", { task: id, when: "after review" })).isError).toBe(false)
    expect((await run({ seen: id })).text).toContain("The director has not started")
    await ownerStarts(id, "codex")
    const seen = (await read(id)).replies.at(-1).id
    expect((await run({ seen, runtime: "claude" })).text).toContain("The director chose Codex")
    expect((await run({ seen, answer: "Go." })).text).toContain("already chose Start")
    await board.exec(undefined, "reply", id, "On Claude, please.")
    expect((await run({ seen })).text).toContain("newer input")
    expect((await run()).text).toContain("newer input")
    expect((await read(id)).message.task.state).toBe("blocked")
    expect(opened).toHaveLength(0)
    // Once they wrote again, the lead may follow another choice of theirs.
    expect((await run({ seen: (await read(id)).replies.at(-1).id, runtime: "claude" })).text).toContain("on Claude")
    expect((await read(id)).message.labels.later).toBeUndefined()
    expect(opened).toHaveLength(1)
  }, 30000)

  test("a Start counts through the lead's replies, question and the director's answer, for one launch", async () => {
    const { token } = launch()
    const id = await task()
    const worker = `${channel}-audit`
    const run = (extra = {}) =>
      call(token, "launch_worker", { task: id, profile: worker, part_of: "none", level: "hard", ...extra })
    const newest = async () => (await read(id)).replies.at(-1).id
    await call(token, "park", { task: id, when: "after review" })
    await ownerStarts(id, "codex")
    const start = await newest()
    await board.exec(profile, "reply", id, "Tool unavailable. Launch pending.")
    expect((await call(token, "ask_owner", { task: id, data: question })).isError).toBe(false)
    expect((await run({ seen: await newest() })).text).toContain("waits on the director")
    await ownerSays(id, Action.Action.cases.Decision.make({ option: "Ship now", note: null }))
    expect((await call(token, "answered", { task: id, did: "Recorded the decision." })).isError).toBe(false)
    const answered = await newest()
    await ownerSays(id, Action.Action.cases.NoteFromOwner.make({ text: "The link: example.com" }))
    for (const seen of [undefined, start, answered]) expect((await run({ seen })).text).toContain("newer input")
    expect(opened).toHaveLength(0)

    const seen = await newest()
    const results = await Promise.all([run({ seen }), run({ seen })])
    expect(results.map((result) => result.isError)).toEqual([false, false])
    expect(results.filter((result) => result.text?.includes("already"))).toHaveLength(1)
    const reply = (await read(id)).replies.at(-1)
    expect([reply.text, reply.labels.start]).toEqual([
      `Started: ${worker} on Codex, hard: default model, high effort.`,
      start
    ])

    // Closed and parked again: the old Start opens no second worker, their new words do.
    await closeWorker(id)
    expect((await call(token, "park", { task: id, when: "after release" })).isError).toBe(false)
    for (const other of [worker, `${channel}-other`])
      expect((await run({ seen: await newest(), profile: other })).text).toContain(`already: reply #${reply.id}`)
    expect(opened).toHaveLength(1)
    expect((await run({ seen: await newest(), answer: "Go again." })).text).toContain("launched")
    expect(opened).toHaveLength(2)
  }, 30000)

  test("a terminal start releases a park but leaves review and question holds intact", async () => {
    const { token } = launch()
    const id = await task()
    const args = { task: id, profile: `${channel}-audit`, part_of: "none", level: "hard", answer: "Go ahead." }
    for (const kind of ["review", "question"]) {
      await board.exec(profile, "tasks", "block", id, "Check first", "--kind", kind)
      expect((await call(token, "launch_worker", args)).text).toContain(kind === "review" ? "in review" : "is held")
      expect((await read(id)).message.task.blocked.kind).toBe(kind)
      await board.exec(profile, "tasks", "unblock", id)
    }
    expect((await call(token, "park", { task: id, when: "after review" })).isError).toBe(false)
    expect((await call(token, "launch_worker", args)).text).toContain("unblocked")
    expect((await read(id)).replies.at(-1).text).toContain("at the terminal: Go ahead.")
    expect(opened).toHaveLength(1)
  }, 30000)
})

describe("the worker's recorded pane", () => {
  const target = (id: string) => ({ task: id, pane: "block:w-1" })
  const tools = ["launch_worker", "resume_worker", "close_worker"]
  test("a worker cannot call any of the lead's launch tools", async () => {
    const worker = launchWorker("1", `${channel}-audit`)
    for (const tool of tools) expect((await call(worker.token, tool, {})).error?.message).toContain("not found")
  })

  test("the channel, lead, task, board and pane must all match before a write", async () => {
    const { token } = launch()
    const id = await task()
    await recordWorker(id, `${channel}-fix`)
    const other = await task()
    await board.exec(profile, "label", other, "pane=block:w-1")
    const foreign = await task(profile, "other")
    await board.exec(profile, "label", foreign, "pane=block:w-1")
    await board.exec(profile, "label", id, "wake=other-lead")
    for (const task of [id, other, foreign]) {
      for (const tool of ["resume_worker", "close_worker"])
        expect((await call(token, tool, target(task))).isError).toBe(true)
      expect(
        (
          await call(token, "launch_worker", {
            task,
            profile: `${channel}-other`,
            part_of: "none",
            level: "hard",
            answer: "Go."
          })
        ).isError
      ).toBe(true)
    }
    await board.exec(profile, "label", id, `wake=${profile}`)
    const db = new Database(database)
    db.run("UPDATE launches SET env = '{}' ")
    db.close()
    expect((await call(token, "resume_worker", target(id))).text).toContain("not the recorded worker")
    expect(opened).toHaveLength(0)
    expect(closed).toHaveLength(0)
  }, 30000)

  for (const labelled of [true, false])
    test(`an interrupted start ${labelled ? "with" : "without"} its pane label launches nothing again, even under a different profile`, async () => {
      const { token } = launch()
      const id = await task()
      const worker = `${channel}-fix`
      await ownerStarts(id, "claude")
      const start = (await read(id)).replies.at(-1).id
      await recordWorker(id, worker)
      if (!labelled) await board.exec(profile, "label", id, "--unset", "pane")
      const run = (who: string) =>
        call(token, "launch_worker", { task: id, profile: who, part_of: "none", level: "hard" })
      expect((await run(`${channel}-other`)).text).toContain("already has a different worker")
      expect((await run(worker)).text).toContain("launched already")
      const { message, replies } = await read(id)
      expect([message.labels.pane, replies.at(-1).labels.start]).toEqual(["block:w-1", start])
      expect(opened).toHaveLength(0)
    }, 30000)

  test("a missing tab resumes in its recorded Rex session by default", async () => {
    const { token } = launch()
    const id = await task()
    await recordWorker(id, `${channel}-fix`)
    status = "missing"
    expect((await call(token, "resume_worker", target(id))).text).toContain("resumed #")
    const { session } = Option.getOrThrow(Array.head(opened))
    expect(session).toEqual(Option.some(RexSessionId.make("sess-1")))
  }, 30000)

  test("a destination cannot start a new conversation for an unbound worker", async () => {
    const { token } = launch()
    const id = await task()
    await recordWorker(id, `${channel}-fix`)
    using db = new Database(database)
    db.run("UPDATE launches SET runtime = 'codex', agent_session = NULL")
    const result = await call(token, "resume_worker", { ...target(id), session: "sess-lead" })
    expect(result.text).toContain("no bound session")
    expect(opened).toHaveLength(0)
  }, 30000)

  test("after a missing Rex session, retry the same bound worker in another session", async () => {
    const { token } = launch()
    const id = await task()
    const worker = `${channel}-fix`
    await recordWorker(id, worker)
    using db = new Database(database)
    db.run(`UPDATE launches SET model = 'sonnet', cli = '["--verbose"]'`)
    status = "missing"
    missingSessions.add(RexSessionId.make("sess-1"))
    missingSessions.add(RexSessionId.make("session:absent"))
    const session = RexSessionId.make("session:22222222-2222-4222-8222-222222222222")
    const resume = (args: Record<string, unknown> = {}) => call(token, "resume_worker", { ...target(id), ...args })
    for (const bad of ["", null, 12]) expect((await resume({ session: bad })).text).toContain("Invalid parameters")
    expect((await resume()).text).toContain("no such target sess-1")
    expect((await resume({ session: "session:absent" })).text).toContain("no such target session:absent")
    expect(opened).toHaveLength(0)
    expect((await read(id)).message.labels.pane).toBe("block:w-1")
    expect(db.query("SELECT * FROM tokens WHERE role = 'worker'").all()).toHaveLength(0)

    expect((await resume({ session })).text).toContain(`resumed #${id} (block:w)`)
    expect((await read(id)).message.labels.pane).toBe("block:w")
    expect((await resume({ session })).text).toContain("pane changed")
    expect(opened).toHaveLength(1)
    const { session: destination, argv } = Option.getOrThrow(Array.head(opened))
    expect(destination).toEqual(Option.some(session))
    expect(argv).toContain(`BOARD_PROFILE=${worker}`)
    const start = argv.indexOf("claude")
    expect(argv.slice(start, start + 5)).toEqual([
      "claude",
      "--resume",
      "11111111-1111-4111-8111-111111111111",
      "--model",
      "sonnet"
    ])
    expect(argv).toContain("--verbose")
    expect(db.query("SELECT rex_session FROM launches WHERE closed_at IS NULL").all()).toEqual([
      { rex_session: session }
    ])
    expect(db.query("SELECT rex_session FROM tokens WHERE role = 'worker'").all()).toEqual([{ rex_session: session }])
    expect(closed).toHaveLength(0)
  }, 30000)

  test("only the claim holder resumes. An interrupted label write repairs its replacement once", async () => {
    const { token } = launch()
    const id = await task()
    const worker = `${channel}-fix`
    await recordWorker(id, worker)
    const run = () => call(token, "resume_worker", target(id))
    const claim = await makeBoardClient().as(`${channel}-other`).tasks.claim(id)
    expect((await run()).isError).toBe(true)
    await claim.release()
    expect((await call(launchWorker(id, worker).token, "claim", {})).isError).toBe(false)
    expect((await run()).text).toContain("resumed #")
    await board.exec(profile, "label", id, "pane=block:w-1")
    expect((await run()).text).toContain("Restored its pane label")
    expect((await read(id)).message.labels.pane).toBe("block:w")
    expect(opened).toHaveLength(1)
    expect(closed).toHaveLength(0)
  }, 30000)

  for (const kind of ["review", "question"])
    test(`a ${kind} hold waits for release. Only a crashed worker resumes, once`, async () => {
      const { token } = launch()
      const id = await task()
      await recordWorker(id, `${channel}-fix`)
      await board.exec(profile, "tasks", "block", id, "Check this", "--kind", kind)
      const run = () => call(token, "resume_worker", { ...target(id), session: "sess-lead" })
      expect((await run()).text).toContain("resume after release")
      expect((await call(token, "close_worker", target(id))).isError).toBe(true)
      expect((await read(id)).message.task.blocked.kind).toBe(kind)
      await board.exec(profile, "tasks", "unblock", id)
      status = "idle"
      expect((await run()).text).toContain("still running")
      status = "shell"
      expect((await run()).text).toContain("Close it once you confirm")
      expect((await call(token, "resume_worker", { ...target(id), prompt: "Override" })).isError).toBe(true)
      status = "gone"
      opening = 300
      const attempts = await Promise.all([run(), run()])
      expect(attempts.map(({ text }) => text)).toContain(`resumed #${id} (block:w)`)
      expect((await read(id)).message.labels.pane).toBe("block:w")
      expect((await run()).isError).toBe(true)
      expect(opened).toHaveLength(1)
      expect(opened[0]?.argv).toContain("11111111-1111-4111-8111-111111111111")
      expect(opened[0]?.argv).toContain("--resume")
      expect(closed).toHaveLength(0)
      expect((await call(token, "accept", { task: id, result: "Finished." })).isError).toBe(false)
      expect((await call(token, "close_worker", target(id))).isError).toBe(true)
      expect(closed).toHaveLength(0)
    }, 30000)

  test("a close takes the task and pane alone, at rest, once, and never retries against a different pane", async () => {
    const { token } = launch()
    const id = await task()
    await recordWorker(id, `${channel}-fix`)
    expect((await call(token, "accept", { task: id, result: "Finished." })).isError).toBe(false)
    const close = () => call(token, "close_worker", target(id))
    for (const state of ["working", "blocked", "unknown"]) {
      status = state
      expect((await close()).isError).toBe(true)
    }
    status = "idle"
    for (const result of await Promise.all([close(), close()])) expect(result.isError).toBe(false)
    expect(closed).toEqual(["block:w-1"])
    expect((await read(id)).replies).toHaveLength(0)
    await board.exec(profile, "label", id, "pane=block:new")
    expect((await close()).isError).toBe(true)
    expect(closed).toEqual(["block:w-1"])
  }, 30000)
})

describe("checkouts", () => {
  const clone = () => {
    const [origin, repo] = [Path.join(dir, "origin"), Path.join(dir, "work/parcels")]
    Fs.mkdirSync(origin)
    git(origin, "init", "-q", "-b", "trunk")
    git(origin, "commit", "-q", "--allow-empty", "-m", "first")
    git(dir, "clone", "-q", origin, repo)
    return repo
  }

  test("a worker's and its lead's, made for the task they may name, go when the task completes, and one that stayed when its worker closes", async () => {
    const { token } = launch()
    const id = await task()
    await recordWorker(id, `${channel}-fix`)
    const worker = launchWorker(id, `${channel}-fix`)
    const repo = clone()
    const at = (what: string) => Path.join(dir, "work/parcels-worktrees", `${id}-${what}`)
    expect((await call(worker.token, "make_checkout", { repo, what: "fix" })).text).toBe(`${at("fix")} ## ${id}-fix`)
    expect((await call(token, "make_checkout", { task: id, repo, what: "review" })).text).toContain(at("review"))
    const foreign = await task("other-lead")
    for (const [who, input, why] of [
      [token, {}, "name the task"],
      [token, { task: foreign }, "other-lead's task"]
    ] as const) {
      const refused = await call(who, "make_checkout", { repo, what: "more", ...input })
      expect(refused.isError).toBe(true)
      expect(refused.text).toContain(why)
    }
    const accept = () => call(token, "accept", { task: id, result: "Finished." })
    Fs.writeFileSync(Path.join(at("review"), "notes.md"), "")
    const first = await accept()
    expect(first.isError).toBe(false)
    expect(first.text).toContain(`accepted #${id}`)
    expect(first.text).toContain(`removed ${at("fix")}`)
    expect(first.text).toContain(`${at("review")} stays: it holds`)
    expect((await call(token, "make_checkout", { task: id, repo, what: "late" })).text).toContain("not an open task")
    expect((await call(worker.token, "make_checkout", { repo, what: "late" })).text).toContain("not an open task")
    Fs.rmSync(Path.join(at("review"), "notes.md"))
    status = "idle"
    const shut = await call(token, "close_worker", { task: id, pane: "block:w-1" })
    expect(shut).toEqual({
      isError: false,
      text: `closed #${id} (block:w-1)\nremoved ${at("review")}; its branch stays`
    })
    expect(Fs.existsSync(at("review"))).toBe(false)
    expect((await accept()).text).toBe(`#${id} is completed already: Finished.`)
  }, 30000)

  test("a canceled task's stay when its worker closes", async () => {
    const { token } = launch()
    const id = await task()
    await recordWorker(id, `${channel}-fix`)
    launchWorker(id, `${channel}-fix`)
    const made = await call(token, "make_checkout", { task: id, repo: clone(), what: "fix" })
    expect(made.isError).toBe(false)
    await board.exec(profile, "tasks", "cancel", id, "Withdrawn")
    status = "idle"
    const shut = await call(token, "close_worker", { task: id, pane: "block:w-1" })
    expect(shut).toEqual({ isError: false, text: `closed #${id} (block:w-1)` })
    expect(Fs.existsSync(Path.join(dir, "work/parcels-worktrees", `${id}-fix`))).toBe(true)
  }, 30000)
})

describe("a follow-up", () => {
  const worker = () => `${channel}-fix`
  const session = "11111111-1111-4111-8111-111111111111"
  /** A finished task: its worker launched, accepted and closed, its launch's token gone with the close. */
  const finished = async (token: string, runtime: Action.Runtime = "claude") => {
    const id = await task()
    const old = launchWorker(id, worker())
    await recordWorker(id, worker(), Option.some(old.hash))
    using db = new Database(database)
    db.run("UPDATE launches SET runtime = ?, model = 'sonnet' WHERE task = ?", [runtime, id])
    expect((await call(token, "accept", { task: id, result: "Finished." })).isError).toBe(false)
    status = "idle"
    expect((await call(token, "close_worker", { task: id, pane: "block:w-1" })).isError).toBe(false)
    status = "gone"
    return { id, old: old.token }
  }
  /** The token the open launch on `id` was given, from its pane's file. */
  const tokenOf = (id: string) => {
    using db = new Database(database)
    const rows = db.query("SELECT token_hash FROM launches WHERE task = ? AND closed_at IS NULL").all(id)
    const [row] = rows as Array<{ token_hash: string }>
    return Fs.readFileSync(Path.join(dir, "board-mcp", `${row?.token_hash}.token`), "utf8")
  }
  /** Starts a new task of the director's and launches `profile` on it as a follow-up of `from`. */
  const follow = async (token: string, from: string, profile = worker()) => {
    const next = await task()
    await ownerStarts(next, null)
    return {
      next,
      result: await call(token, "launch_worker", { task: next, profile, part_of: "none", level: "hard", from })
    }
  }

  for (const [runtime, name, resumes, effort] of [
    ["claude", "Claude", "--resume", "--effort"],
    ["codex", "Codex", "resume", "model_reasoning_effort=high"],
    ["antigravity", "Antigravity", "--conversation", "--effort"]
  ] as const)
    test(`${runtime}: the closed worker resumes its session on a new task, claims it, and resumes again`, async () => {
      const { token } = launch()
      const earlier = await finished(token, runtime)
      // The other program's allowance is the one about to go to waste: a resumed worker stays on its own.
      writeAllowances(runtime === "claude" ? { claude: 95, codex: 0 } : { claude: 0, codex: 95 })
      // In no level until the director puts it there.
      if (runtime === "antigravity") writeLevels({ hard: { models: [{ runtime: "claude" }, { runtime }] } })
      const { next, result } = await follow(token, earlier.id)
      expect(result.text).toMatch(new RegExp(`^started #${next}: launched ${worker()} on ${name}, reply #\\d+$`))
      expect(opened).toHaveLength(1)
      const [tab] = opened
      expect(tab?.cwd).toBe("/work/proj")
      const argv = tab?.argv ?? []
      const at = argv.indexOf(resumes)
      expect(argv[at + 1]).toBe(session)
      expect(argv.at(-1)).toBe(
        `Your earlier task #${earlier.id} is finished. Your task is now #${next}: read it and its thread, claim it, ` +
          `and do it. Do not post on #${earlier.id}.`
      )
      const thread = await read(next)
      expect(thread.message.labels.pane).toBe("block:w")
      expect(thread.replies.at(-1).text).toContain(
        `on ${name}, hard: default model, high effort. It resumes its conversation from #${earlier.id}.`
      )
      // The level's, not the earlier launch's.
      expect(argv).not.toContain("sonnet")
      expect(argv).toContain(effort)
      // The earlier launch's token went with its close; the new one claims the new task.
      expect((await post(earlier.old, "tools/list", {})).status).toBe(401)
      expect((await call(tokenOf(next), "claim", {})).isError).toBe(false)
      expect((await read(next)).message.task.state).toBe("claimed")
      // The earlier task and its launch stay as they were.
      expect((await read(earlier.id)).message.task.state).toBe("completed")
      using db = new Database(database)
      expect(db.query("SELECT task, closed_at IS NOT NULL AS closed FROM launches ORDER BY rowid").all()).toEqual([
        { task: earlier.id, closed: 1 },
        { task: next, closed: 0 }
      ])
      // resume_worker on the new task, as for any worker.
      expect((await call(token, "resume_worker", { task: next, pane: "block:w" })).text).toContain(`resumed #${next}`)
      expect(opened[1]?.argv).toContain(session)
    }, 60000)

  test("another Board's later launch of the same task id is not the earlier worker; a retry finds its own launch", async () => {
    const { token } = launch()
    const earlier = await finished(token)
    const state = await launchDatabase(database)
    const elsewhere = launchRow({
      block: Pane.make("block:elsewhere"),
      task: BoardId.make(earlier.id),
      env: { BOARD_URL: "http://127.0.0.1:1/api/board" },
      agent_session: Option.none(),
      opened_at: DateTime.makeUnsafe("2030-01-01T00:00:00Z"),
      closed_at: Option.some(DateTime.makeUnsafe("2030-01-01T01:00:00Z"))
    })
    await state.run((launches) => launches.open(elsewhere))
    // An earlier try opened and recorded the follow-up's pane, then stopped before its label and reply.
    const next = await task()
    await ownerStarts(next, null)
    await state.run((launches) =>
      launches.open(
        launchRow({
          block: Pane.make("block:w-9"),
          channel: Channel.make(channel),
          profile: Profile.make(worker()),
          task: BoardId.make(next),
          env: { BOARD_URL: board.url }
        })
      )
    )
    const retry = await call(token, "launch_worker", {
      task: next,
      profile: worker(),
      part_of: "none",
      level: "hard",
      from: earlier.id
    })
    expect(retry.text).toContain("its worker was launched already")
    expect((await read(next)).message.labels.pane).toBe("block:w-9")
    expect(opened).toHaveLength(0)
  }, 60000)

  test("refused: an open worker, another profile, a session in use, no saved session, not the lead's or not completed", async () => {
    const { token } = launch()
    const refused = async (from: string, expected: string, profile = worker()) => {
      const { result } = await follow(token, from, profile)
      expect(result.isError).toBe(true)
      expect(result.text).toContain(expected)
    }
    const earlier = await task()
    await recordWorker(earlier, worker())
    expect((await call(token, "accept", { task: earlier, result: "Finished." })).isError).toBe(false)
    await refused(earlier, "is still open: close it first")
    using db = new Database(database)
    db.run("UPDATE launches SET closed_at = opened_at")
    await refused(earlier, `runs as its worker ${worker()}`, `${channel}-other`)
    // Another open launch in our records has the same session.
    const state = await launchDatabase(database)
    const other = launchRow({
      block: Pane.make("block:x"),
      channel: Channel.make(channel),
      profile: Profile.make(`${channel}-other`),
      task: BoardId.make("1"),
      env: { BOARD_URL: board.url }
    })
    await state.run((launches) => launches.open(other))
    await refused(earlier, `session ${session} of #${earlier} is open in block:x`)
    db.run("UPDATE launches SET closed_at = opened_at WHERE block = 'block:x'")
    db.run("UPDATE launches SET agent_session = NULL WHERE task = ?", [earlier])
    await refused(earlier, "has no saved session")
    db.run("UPDATE launches SET agent_session = ? WHERE task = ?", [session, earlier])
    await board.exec(profile, "label", earlier, "wake=other-lead")
    await refused(earlier, "is not your task")
    await board.exec(profile, "label", earlier, `wake=${profile}`)
    await refused(await task(), "is not completed")
    const { next } = await follow(token, earlier, `${channel}-third`)
    expect(
      (
        await call(token, "launch_worker", {
          task: next,
          profile: worker(),
          part_of: "none",
          level: "hard",
          from: next
        })
      ).text
    ).toContain("is not completed")
    expect(opened).toHaveLength(0)
  }, 60000)
})

describe("a worker's steps", () => {
  // Claim, submit and fail run the Board CLI against the shared disposable server.
  const workerTest = (name: string, body: () => Promise<void>) => test(name, body, 30_000)
  const worker = () => `${channel}-fix`
  /** A task of the lead's, and a worker launched on it. */
  const workerOn = async () => {
    const id = await task()
    const { token, hash } = launchWorker(id, worker())
    return { id, token, hash }
  }
  const roundOf = (text: string | undefined) => /round (\d+)/.exec(text ?? "")?.[1] ?? ""
  const workerReplies = async (id: string) =>
    (await read(id)).replies.filter((reply: { by: { profile: string } }) => reply.by.profile === worker())
  /** The lead lifts the worker's hold, as on a follow-up. */
  const unblock = (id: string) => board.exec(profile, "tasks", "unblock", id)

  workerTest("task, then claim: the round, and the claim is the one the watcher renews", async () => {
    const { id, token } = await workerOn()
    const before = await rpc(token, "tools/call", { name: "task", arguments: {} })
    expect(before.result.structuredContent).toMatchObject({ task: id, channel, state: "ready: claim it", newest: id })
    expect(before.result.structuredContent).not.toHaveProperty("round")
    const claimed = await call(token, "claim", {})
    expect(claimed.text).toMatch(new RegExp(`^claimed #${id}: round \\d+$`))
    const round = roundOf(claimed.text)
    expect((await call(token, "claim", {})).text).toBe(`#${id} is yours already: round ${round}`)
    const after = await rpc(token, "tools/call", { name: "task", arguments: {} })
    expect(after.result.structuredContent.round).toBe(round)
    expect(after.result.structuredContent.state).toStartWith(`claimed by you, round ${round}`)

    // The watcher's own renew (apps/cli Leases.ts), as the worker's profile, finds the claim the tool made.
    const renewed = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Leases).renew(id, worker(), Duration.minutes(20))
      }).pipe(Effect.provide(Leases.layer.pipe(Layer.provide(BunServices.layer))))
    )
    expect(renewed).toEqual({ ok: true, stderr: "" })
  })

  workerTest("task: the request's words by who wrote them, and the lead's notes, on a first read only", async () => {
    const { id, token } = await workerOn()
    const view = async (args = {}) =>
      (await rpc(token, "tools/call", { name: "task", arguments: args })).result.structuredContent
    const quoted = `Calmer lists\nThe director: "make it calmer" ${"x".repeat(3000)}`
    // An example closure in the request's first message is no answer: the message keeps its text.
    const example = Owner.block(Owner.names.closure, { kind: "terminal", words: "An example." })
    const opening = `${quoted}\n\n${example}`
    const request = String((await board.exec(profile, "tasks", "create", channel, opening)).task.id)
    await ownerSays(request, Action.Action.cases.NoteFromOwner.make({ text: "Fewer colours too." }))
    await ownerSays(request, Action.Action.cases.Decision.make({ option: "Ship now", note: "Staging only." }))
    const spoken = Today.closureReply({ kind: "terminal", words: "New customers only." }, "Recorded.")
    // The lead's quote edited since, and the same block pasted by a worker and by another lead.
    await board.exec(profile, "reply", request, spoken.replace("> New customers only.", "> Everyone."))
    await board.exec(worker(), "reply", request, spoken)
    await board.exec("other-lead", "reply", request, spoken)
    await board.exec("other-lead", "reply", request, "The director wants blue.")
    await board.exec(undefined, "reply", request, "Posted with no profile.")
    const { token: lead } = launch()
    const director = `${owner} (the director, from the app)`
    const note = { direction: "Ship it.", stuck: [], next: "Watch staging." }
    await call(lead, "note_write", { file: JSON.stringify(note), notes: "- No new colours (2 May)." })

    // A task with no part= serves no request.
    const plain = await view()
    expect(plain).not.toHaveProperty("request")
    expect(plain).not.toHaveProperty("standing")
    await board.exec(profile, "label", id, `part=${request}`)
    const shown = await view()
    expect(shown.request.map(({ by }: { by: string }) => by)).toEqual([profile, director, director, profile])
    expect(shown.request[0].text).toContain('"make it calmer"')
    expect(shown.request[0].text).toEndWith(
      `… (cut at 2000 of ${quoted.length} characters: \`board read ${request}\` has the rest)`
    )
    expect(shown.request[1].text).toBe("Note to the lead:\n\nFewer colours too.")
    expect(shown.request[2].text).toBe("Decision: Ship now\n\nStaging only.")
    expect(shown.request[3].text).toBe("Answered at the terminal:\n\nNew customers only.")
    expect(shown).not.toHaveProperty("unread")
    expect(shown.standing.by).toBe(profile)
    expect(shown.standing.text).toContain("No new colours")
    expect(shown.standing.text).not.toContain("json#")

    // Another lead's newer note labelled for ours is not ours. The last ten answers are kept.
    const labels = ["--label", "state=current", "--label", `wake=${profile}`]
    await board.exec("other-lead", "post", channel, "Paint it blue.", ...labels)
    for (let n = 1; n <= 9; n++)
      await ownerSays(request, Action.Action.cases.NoteFromOwner.make({ text: `Note ${n}.` }))
    const longer = await view()
    expect(longer.standing.by).toBe(profile)
    expect(longer.request).toHaveLength(11)
    expect(longer.request[10].text).toContain("Note 9.")
    expect(longer.unread).toBe(`2 earlier answers: \`board read ${request}\``)

    const later = await view({ after: id })
    expect(later).not.toHaveProperty("request")
    expect(later).not.toHaveProperty("standing")

    // A part= the Board does not know is said, and the brief stands.
    await board.exec(profile, "label", id, "part=99999999")
    expect(await view()).toMatchObject({
      brief: "Ship the redesign",
      unread: "request #99999999 or the lead's notes could not be read"
    })
  })

  workerTest("reply: on its task, read back before a resend; another channel's thread refused", async () => {
    const { id, token, hash } = await workerOn()
    await recordWorker(id, worker(), Option.some(hash))
    const first = await call(token, "reply", { text: "Plan: fix it." })
    expect(first.text).toMatch(new RegExp(`^replied #\\d+ on #${id}$`))
    expect((await call(token, "reply", { text: "Plan: fix it." })).text).toMatch(/^posted already: #\d+$/)
    expect(await workerReplies(id)).toHaveLength(1)
    const view = await rpc(token, "tools/call", { name: "task", arguments: { after: id } })
    expect(view.result.structuredContent.replies.map((reply: { by: string }) => reply.by)).toEqual([worker()])
    // After someone else's word, the same text is a new reply, not a resend.
    await board.exec(profile, "reply", id, "Rerun it after #812 lands.")
    expect((await call(token, "reply", { text: "Plan: fix it." })).text).toMatch(/^replied #\d+/)
    expect(await workerReplies(id)).toHaveLength(2)

    const sibling = await task()
    const reply = String((await board.exec(profile, "reply", sibling, "Plan")).message.id)
    expect((await call(token, "reply", { thread: reply, text: "Update" })).text).toEndWith(`on #${sibling}`)
    expect(await workerReplies(sibling)).toHaveLength(1)

    const theirs = await task("other-lead", "other")
    const refused = await call(token, "reply", { text: "Hi", thread: theirs })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain(`#${theirs} is in other`)
  })

  workerTest("reply: a reply ID cannot stand in for the source task", async () => {
    const id = await task()
    const sibling = await task()
    const reply = String((await board.exec(profile, "reply", id, "Plan")).message.id)
    const { token, hash } = launchWorker(reply, worker())
    await recordWorker(reply, worker(), Option.some(hash))
    await board.exec(profile, "label", id, "pane=block:w-1")
    expect((await call(token, "reply", { thread: sibling, text: "Update" })).text).toContain("no longer open")
    expect(await workerReplies(sibling)).toHaveLength(0)
  })

  workerTest("reply: canceled source cannot write here or on a sibling", async () => {
    const { id, token, hash } = await workerOn()
    await recordWorker(id, worker(), Option.some(hash))
    const sibling = await task()
    await board.exec(profile, "tasks", "cancel", id, "Withdrawn")
    for (const thread of [id, sibling]) {
      expect((await call(token, "reply", { thread, text: "Late" })).isError).toBe(true)
      expect(await workerReplies(thread)).toHaveLength(0)
    }
  })

  workerTest("reply: reassignment and a foreign claim stop coordination", async () => {
    const { id, token, hash } = await workerOn()
    await recordWorker(id, worker(), Option.some(hash))
    const sibling = await task()
    const send = () => call(token, "reply", { thread: sibling, text: "Update" })
    await board.exec(profile, "tasks", "assign", id, "replacement")
    expect((await send()).isError).toBe(true)
    await board.exec(profile, "tasks", "assign", id, "--pool")
    await board.exec("replacement", "tasks", "claim", id)
    expect((await send()).isError).toBe(true)
    expect(await workerReplies(sibling)).toHaveLength(0)
  })

  workerTest("reply: missing, replaced and unreadable launches fail closed", async () => {
    const { id, token, hash } = await workerOn()
    const send = (caller = token) => call(caller, "reply", { text: "Update" })
    expect((await send()).isError).toBe(true)
    await recordWorker(id, worker(), Option.some(hash))
    expect((await send(launchWorker(id, worker()).token)).isError).toBe(true)
    await board.exec(profile, "label", id, "pane=block:new")
    expect((await send()).isError).toBe(true)
    await board.exec(profile, "label", id, "pane=block:w-1")
    const db = new Database(database)
    try {
      db.run("UPDATE launches SET env = '[]'")
    } finally {
      db.close()
    }
    expect((await send()).text).toContain("cannot verify")
    expect(await workerReplies(id)).toHaveLength(0)
  })

  for (const change of ["cancel", "detach"]) {
    workerTest(`reply: ${change} after authentication stops the write`, async () => {
      const { id, token, hash } = await workerOn()
      await recordWorker(id, worker(), Option.some(hash))
      const sibling = await task()
      const original = handler
      const race = serve(
        BOARD_CLI,
        Effect.void,
        Effect.promise(async () => {
          if (change === "detach") await forget(hash)
          else await board.exec(profile, "tasks", "cancel", id, "Withdrawn")
        })
      )
      try {
        handler = race.handler
        const result = await call(token, "reply", { thread: sibling, text: "Late" })
        expect(result.text).toContain(change === "detach" ? "no matching open launch" : "no longer open")
        expect(await workerReplies(sibling)).toHaveLength(0)
      } finally {
        handler = original
        await race.dispose()
      }
    })
  }

  /** Claims `id` in this process, as the claim tool's board CLI saves it, and gives the round: setup for the other tools. */
  const claimed = async (id: string) => {
    await board.claim(worker(), id)
    return String((await read(id)).message.task.epoch)
  }

  // Every post read: the cases that check another refusal pass the latest-instruction check.
  const readAll = "999999999"

  workerTest("submit sent twice: one reply, one hold; a late resend after a new round holds nothing", async () => {
    const { id, token } = await workerOn()
    const round = roundOf((await call(token, "claim", {})).text)
    const input = { round, seen: readAll, check: "the tests pass", result: "Done: PR acme/demo#1, `bun test` green." }
    const first = await call(token, "submit", input)
    expect(first.text).toMatch(
      new RegExp(`^submitted #${id} for review: reply #\\d+, held for review \\(the tests pass\\)$`)
    )
    expect((await call(token, "submit", input)).text).toBe(
      `submitted already in round ${round}: #${id} is held for review`
    )
    expect(await workerReplies(id)).toHaveLength(1)
    expect((await read(id)).message.task.blocked).toEqual({ kind: "review", reason: "the tests pass" })

    // The lead sends it back; the worker claims again: the old round's resend writes nothing.
    await unblock(id)
    const next = roundOf((await call(token, "claim", {})).text)
    expect(next).not.toBe(round)
    const late = await call(token, "submit", input)
    expect(late.isError).toBe(true)
    expect(late.text).toContain(`round ${round} is over`)
    expect(await workerReplies(id)).toHaveLength(1)
    expect((await read(id)).message.task.state).toBe("claimed")
  })

  workerTest(
    "submit and ask_lead refuse while a newer post of the lead's or the director's is on the task",
    async () => {
      const { id, token } = await workerOn()
      const round = await claimed(id)
      const mine = String((await board.exec(worker(), "reply", id, "Plan: fix it.")).message.id)
      const told = String((await board.exec(profile, "reply", id, "Also cover the retry.")).message.id)
      const input = { round, seen: mine, check: "the tests pass", result: "Done." }
      const crossed = await call(token, "submit", input)
      expect(crossed.isError).toBe(true)
      expect(crossed.text).toStartWith(`#${told} from ${profile} is newer than #${mine}, the newest you read`)
      expect(await workerReplies(id)).toHaveLength(1)
      expect((await read(id)).message.task.state).toBe("claimed")

      const word = String((await board.exec(undefined, "reply", id, "And keep it small.")).message.id)
      const ask = { round, seen: told, question: "Which retry?", recommendation: "The Board's." }
      expect((await call(token, "ask_lead", ask)).text).toStartWith(`#${word} from `)
      expect((await call(token, "submit", { ...input, seen: word })).text).toMatch(
        new RegExp(`^submitted #${id} for review`)
      )
    }
  )

  /** A task of the lead's on PR acme/demo#4, whose repo lists lint for every change and e2e for some. */
  const onListedPr = async () => {
    const { id, token } = await workerOn()
    await board.exec(profile, "label", id, "pr=acme/demo#4")
    listedAs({
      repo: "acme/demo",
      branch: "main",
      checks: [
        { name: "lint", how: "bun run lint", when: Option.none() },
        { name: "e2e", how: "bun run e2e", when: Option.some("a change to the core path") }
      ]
    })
    return { id, token, round: await claimed(id) }
  }
  const lint = { name: "lint", outcome: "passed" }
  const e2eNotNeeded = { name: "e2e", outcome: "not needed", note: "docs only" }

  workerTest("submit with a check its PR's repo lists left out: refused, nothing written", async () => {
    const { id, token, round } = await onListedPr()
    const refused = await call(token, "submit", {
      round,
      seen: readAll,
      check: "read it",
      result: "Done.",
      checks: [lint]
    })
    expect(refused.isError).toBe(true)
    expect(refused.text).toBe(
      "acme/demo lists checks on main you did not report: e2e. Run them and report each. Nothing was written"
    )
    expect(await workerReplies(id)).toHaveLength(0)
    expect((await read(id)).message.task.state).toBe("claimed")
  })

  workerTest("submit with every listed check: the result carries them, and the task is held", async () => {
    const { id, token, round } = await onListedPr()
    const input = {
      round,
      seen: readAll,
      check: "read it",
      result: "Done: PR acme/demo#4.",
      checks: [lint, e2eNotNeeded]
    }
    expect((await call(token, "submit", input)).text).toMatch(new RegExp(`^submitted #${id} for review`))
    expect((await call(token, "submit", input)).text).toBe(
      `submitted already in round ${round}: #${id} is held for review`
    )
    const replies = await workerReplies(id)
    expect(replies.map((reply: { text: string }) => reply.text)).toEqual([
      "Done: PR acme/demo#4.\n\n**Checks**\n- e2e: not needed (docs only)\n- lint: passed"
    ])
    expect((await read(id)).message.task.state).toBe("blocked")
  })

  workerTest("submit naming its own reply: the checks in a reply of their own, once", async () => {
    const { id, token, round } = await onListedPr()
    const result = String((await board.exec(worker(), "reply", id, "Done, with the report attached.")).message.id)
    const input = { round, seen: readAll, check: "read it", reply: result, checks: [lint, e2eNotNeeded] }
    expect((await call(token, "submit", input)).text).toBe(
      `submitted #${id} for review: reply #${result}, held for review (read it)`
    )
    await call(token, "submit", input)
    expect((await workerReplies(id)).map((reply: { text: string }) => reply.text)).toEqual([
      "Done, with the report attached.",
      "**Checks**\n- e2e: not needed (docs only)\n- lint: passed"
    ])
  })

  workerTest("submit: not needed on a check for every change, or a name no list has, is refused", async () => {
    const { id, token, round } = await onListedPr()
    const required = await call(token, "submit", {
      round,
      seen: readAll,
      check: "read it",
      result: "Done.",
      checks: [{ name: "lint", outcome: "not needed", note: "small" }, e2eNotNeeded]
    })
    expect(required.text).toStartWith("acme/demo lists lint on main for every change: run them and report them passed")
    const unlisted = await call(token, "submit", {
      round,
      seen: readAll,
      check: "read it",
      result: "Done.",
      checks: [lint, e2eNotNeeded, { name: "typecheck", outcome: "passed" }]
    })
    expect(unlisted.text).toStartWith("no list has typecheck: use the name the list gives")
    // "not needed" with no note is refused at decode.
    const bare = await call(token, "submit", {
      round,
      seen: readAll,
      check: "read it",
      result: "Done.",
      checks: [lint, { name: "e2e", outcome: "not needed" }]
    })
    expect(bare.text).toContain("a note on a check not needed")
    expect(await workerReplies(id)).toHaveLength(0)
  })

  workerTest("submit when its repo's list cannot be read: refused, nothing written", async () => {
    const { id, token, round } = await onListedPr()
    unreadable("acme/demo")
    const refused = await call(token, "submit", {
      round,
      seen: readAll,
      check: "read it",
      result: "Done.",
      checks: [lint]
    })
    expect(refused.isError).toBe(true)
    expect(refused.text).toBe("cannot read acme/demo")
    expect(await workerReplies(id)).toHaveLength(0)
  })

  workerTest("a resend after the result landed holds the task without reading the lists again", async () => {
    const { id, token, round } = await onListedPr()
    // The first send posted its result, as a submit cut off before its hold leaves it.
    await board.exec(worker(), "reply", id, "Done.\n\n**Checks**\n- e2e: not needed (docs only)\n- lint: passed")
    unreadable("acme/demo")
    const resent = await call(token, "submit", {
      round,
      seen: readAll,
      check: "read it",
      result: "Done.",
      checks: [lint, e2eNotNeeded]
    })
    expect(resent.text).toMatch(new RegExp(`^submitted #${id} for review`))
    expect((await read(id)).message.task.state).toBe("blocked")
  })

  workerTest("submit cut off between its reply and its hold: the resend holds, with no second reply", async () => {
    const { id, token } = await workerOn()
    const round = await claimed(id)
    // A CLI killed as it would hold the task: the reply is written, the hold is not.
    const dying = Path.join(dir, "dying.mjs")
    Fs.writeFileSync(
      dying,
      `if (process.argv.includes("block")) process.kill(process.pid, "SIGKILL")\nawait import(${JSON.stringify(BOARD_CLI)})\n`
    )
    const cut = serve(dying)
    const kept = handler
    ;({ handler } = cut)
    const input = { round, seen: readAll, check: "read the diff", result: "Done." }
    const first = await call(token, "submit", input)
    await cut.dispose()
    handler = kept
    expect(first.isError).toBe(true)
    expect(await workerReplies(id)).toHaveLength(1)
    expect((await read(id)).message.task.state).toBe("claimed")

    expect((await call(token, "submit", input)).text).toMatch(new RegExp(`^submitted #${id} for review`))
    expect(await workerReplies(id)).toHaveLength(1)
    expect((await read(id)).message.task.state).toBe("blocked")
  })

  workerTest("a hold that landed and whose answer was lost counts as held", async () => {
    const { id, token } = await workerOn()
    const round = await claimed(id)
    // The real CLI holds the task, then this one fails as if cut off before it answered.
    const lost = Path.join(dir, "lost.mjs")
    Fs.writeFileSync(
      lost,
      `const ran = Bun.spawnSync([process.execPath, ${JSON.stringify(BOARD_CLI)}, ...process.argv.slice(2)])\n` +
        `process.exit(process.argv.includes("block") ? 1 : ran.exitCode)\n`
    )
    const cut = serve(lost)
    ;({ handler } = cut)
    const asked = await call(token, "ask_lead", {
      round,
      seen: readAll,
      question: "Which port?",
      recommendation: "4181: the unit's."
    })
    await cut.dispose()
    expect(asked.text).toMatch(new RegExp(`^asked the lead on #${id}: reply #\\d+, held on your question`))
    expect((await read(id)).message.task.blocked).toEqual({ kind: "question", reason: "Which port?" })
  })

  workerTest("ask_lead sent twice: one reply with the question and the recommendation, one hold", async () => {
    const { id, token } = await workerOn()
    const round = await claimed(id)
    const input = {
      round,
      seen: readAll,
      question: "Which port?",
      recommendation: "4181: the unit's.",
      details: "Both are free."
    }
    expect((await call(token, "ask_lead", input)).isError).toBe(false)
    expect((await call(token, "ask_lead", input)).text).toBe(
      `asked already in round ${round}: #${id} is held on your question`
    )
    const replies = await workerReplies(id)
    expect(replies.map((reply: { text: string }) => reply.text)).toEqual([
      "**Question:** Which port?\n\n**Recommendation:** 4181: the unit's.\n\nBoth are free."
    ])
    expect((await read(id)).message.task.blocked).toEqual({ kind: "question", reason: "Which port?" })
    // Held, the claim is gone: a submit of that round is refused.
    const late = await call(token, "submit", { round, seen: readAll, check: "x", result: "y" })
    expect(late.text).toContain(`round ${round} is over: #${id} is held, question: Which port?`)
  })

  workerTest("submit naming a reply: the worker's own, on its task, in this round", async () => {
    const { id, token } = await workerOn()
    const post = async (who: string, text: string) => String((await board.exec(who, "reply", id, text)).message.id)
    const early = await post(worker(), "An old result")
    const round = await claimed(id)
    const lead = await post(profile, "The lead's words")
    const result = await post(worker(), "The result, with its files")
    for (const [reply, says] of [
      [early, "is not known to be posted since your claim"],
      [lead, `is ${profile}'s, not yours`],
      ["999999", "is not a reply on your task"]
    ]) {
      const refused = await call(token, "submit", { round, seen: readAll, check: "x", reply })
      expect(refused.text).toContain(says)
    }
    expect((await read(id)).message.task.state).toBe("claimed")
    expect((await call(token, "submit", { round, seen: readAll, check: "x", reply: result })).text).toContain(
      `reply #${result}`
    )
    expect(await workerReplies(id)).toHaveLength(2)
    const both = await call(token, "submit", { round, seen: readAll, check: "x", result: "y", reply: result })
    expect(both.text).toContain("result or reply, not both")
  })

  workerTest("fail: through the claim, and a resend says it is done", async () => {
    const { id, token, hash } = await workerOn()
    await recordWorker(id, worker(), Option.some(hash))
    expect((await call(token, "fail", { reason: "No access." })).text).toContain("You hold no claim")
    await call(token, "claim", {})
    expect((await call(token, "fail", { reason: "No access." })).text).toBe(`failed #${id}`)
    expect((await call(token, "fail", { reason: "No access." })).text).toBe(`#${id} is failed already`)
    expect((await call(token, "reply", { text: "Late" })).isError).toBe(true)
    expect(await workerReplies(id)).toHaveLength(0)
  })

  workerTest("the lead accepts a submission: it completes the task, and a resend says it is completed", async () => {
    const { id, token } = await workerOn()
    const round = await claimed(id)
    const lead = launch().token
    const early = await call(lead, "accept", { task: id, result: "Merged." })
    expect(early.isError).toBe(true)
    expect(early.text).toContain("outside its recorded worker launch")
    await call(token, "submit", { round, seen: readAll, check: "the tests pass", result: "Done: `bun test` green." })
    expect((await call(lead, "accept", { task: id, result: "Merged: the fix." })).text).toBe(
      `accepted #${id}: its hold lifted (review: the tests pass), completed`
    )
    expect((await call(lead, "accept", { task: id, result: "Merged: the fix." })).text).toBe(
      `#${id} is completed already: Merged: the fix.`
    )
    expect((await read(id)).message.task).toMatchObject({ state: "completed", result: "Merged: the fix." })
  })

  workerTest("accept completes a claimed follow-up and ends the worker's round", async () => {
    const { id, token, hash } = await workerOn()
    await recordWorker(id, worker(), Option.some(hash))
    const first = await claimed(id)
    const submitted = await call(token, "submit", {
      round: first,
      seen: readAll,
      check: "review",
      result: "Initial result."
    })
    expect(submitted.isError).toBe(false)
    const sibling = await task()
    for (const thread of [id, sibling])
      expect((await call(token, "reply", { thread, text: "Review note" })).isError).toBe(false)
    await board.exec(profile, "tasks", "unblock", id)
    const followUp = await claimed(id)
    expect(Number(followUp)).toBeGreaterThan(Number(first))
    await call(token, "reply", { text: "Follow-up done." })
    const dependent = await task()
    await board.exec(profile, "tasks", "needs", dependent, id)
    const lead = launch().token
    expect((await call(lead, "accept", { task: id, result: "Accepted." })).text).toBe(`accepted #${id}: completed`)
    expect((await read(id)).message.task).toMatchObject({
      state: "completed",
      claim: null,
      result: "Accepted."
    })
    expect((await read(dependent)).message.task.state).toBe("ready")
    expect((await call(token, "reply", { thread: sibling, text: "Late" })).isError).toBe(true)
    expect(await workerReplies(sibling)).toHaveLength(1)
    const late = await call(token, "submit", {
      round: followUp,
      seen: readAll,
      check: "review",
      result: "Late submission."
    })
    expect(late.text).toContain(`round ${followUp} is over`)
  })

  workerTest("answered with complete takes over the worker claim once the director's answer is given", async () => {
    const { id, token } = await workerOn()
    await recordWorker(id, worker())
    const lead = launch().token
    const round = await claimed(id)
    await call(token, "submit", { round, seen: readAll, check: "review", result: "Ready to ship." })
    await call(lead, "ask_owner", { task: id, data: { verdict: "Ready to ship." } })
    await board.exec(profile, "tasks", "unblock", id)
    await call(token, "claim", {})

    const args = { task: id, did: "Shipped.", complete: "Shipped." }
    expect((await call(lead, "answered", args)).text).toContain("has not answered")
    expect((await read(id)).message.task).toMatchObject({ state: "claimed" })
    expect((await call(lead, "answered", { ...args, answer: "Ship it." })).isError).toBe(false)
    const result = await read(id)
    expect(result.message.labels.ask).toBeUndefined()
    expect(result.message.task).toMatchObject({ state: "completed", claim: null, result: "Shipped." })
  })

  workerTest("accept refuses a task that waits on the director, and writes nothing", async () => {
    const { id, token } = await workerOn()
    const round = await claimed(id)
    await call(token, "submit", { round, seen: readAll, check: "read the diff", result: "Done." })
    const lead = launch().token
    await call(lead, "ask_owner", { task: id, data: { verdict: "Ready to merge." } })
    const refused = await call(lead, "accept", { task: id, result: "Merged." })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("waits on the director (ask=owner)")
    expect((await read(id)).message.task.state).toBe("blocked")
  })

  workerTest(
    "ask_owner refuses a Send back option and accept with a choice; accept alone goes to the director",
    async () => {
      const { id, token } = await workerOn()
      const round = await claimed(id)
      await call(token, "submit", { round, seen: readAll, check: "read the diff", result: "Done." })
      const lead = launch().token
      const verdict = "Ready to merge."
      const accept = { happens: "The PR merges tonight.", cost: "Nothing more." }
      const option = (name: string) => ({ name, happens: "It happens.", cost: "It costs." })
      const choice = {
        about: "the PR",
        options: [option("Merge"), option("Send Back")],
        recommend: { option: "Merge", because: "it passes" }
      }
      const sendBack = await call(lead, "ask_owner", { task: id, data: { verdict, choice } })
      expect(sendBack.isError).toBe(true)
      expect(sendBack.text).toContain("Send back is always the director's own button")
      expect(sendBack.text).toContain("accept ({ happens, cost })")
      const both = await call(lead, "ask_owner", { task: id, data: { verdict, accept, choice } })
      expect(both.isError).toBe(true)
      expect(both.text).toContain("accept or choice, not both")
      expect(
        (await read(id)).replies.filter((reply: { by: { profile: string } }) => reply.by.profile === profile)
      ).toHaveLength(0)
      const asked = await call(lead, "ask_owner", { task: id, data: { verdict, accept } })
      expect(asked.text).toContain("owner-review@2")
    }
  )

  workerTest("track_pr: added to pr= once", async () => {
    const { id, token } = await workerOn()
    expect((await call(token, "track_pr", { pr: "acme/demo#1" })).text).toBe(`labelled #${id} pr=acme/demo#1`)
    expect((await call(token, "track_pr", { pr: "acme/demo#2" })).text).toBe(
      `labelled #${id} pr=acme/demo#1,acme/demo#2`
    )
    expect((await call(token, "track_pr", { pr: "acme/demo#1" })).text).toBe(`#${id} has pr=acme/demo#1 already`)
    expect((await call(token, "track_pr", { pr: "demo 1" })).isError).toBe(true)
    expect((await read(id)).message.labels.pr).toBe("acme/demo#1,acme/demo#2")
  })
})

test("closing the MCP listener ends an acknowledged subscription with EOF", async () => {
  const port = await freePort()
  const config = ConfigProvider.fromEnvRecord({ BOARD_URL: board.url, MCP_PORT: String(port) })
  const scope = await Effect.runPromise(Scope.make())
  const close = Scope.close(scope, Exit.void)
  const abort = new AbortController()
  try {
    await Effect.runPromise(
      Layer.buildWithScope(
        layer.pipe(
          Layer.provide(ConfigProvider.layer(config)),
          Layer.provide(BunServices.layer),
          Layer.provide(State.layer(database))
        ),
        scope
      )
    )
    const method = "subscriptions/listen"
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      signal: abort.signal,
      headers: {
        authorization: `Bearer ${launch().token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: { _meta: meta, notifications: { toolsListChanged: true } }
      })
    })
    expect(response.status).toBe(200)
    const body = Option.getOrThrow(Option.fromNullOr(response.body))
    const acknowledged = Schema.Struct({ method: Schema.Literal("notifications/subscriptions/acknowledged") })
    const count = await Effect.runPromise(
      Stream.fromReadableStream({
        evaluate: () => body,
        onError: (cause) => new Cause.UnknownError(cause)
      }).pipe(
        Stream.decodeText,
        Stream.pipeThroughChannel(Sse.decodeDataSchema(acknowledged)),
        Stream.tap(() => close),
        Stream.runCount
      )
    )
    expect(count).toBe(1)
  } finally {
    abort.abort()
    await Effect.runPromise(close)
  }
})
