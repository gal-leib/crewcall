/**
 * launch.sh (`launch.ts`'s `program`, in this process) against a stand-in Rex and Board: what it starts, from a
 * disposable launch, and what it refuses. The state database it writes (launches, tokens), the files it writes
 * (token handoffs, standing lines) and the process table it reads are real, in a folder of the test's own.
 */
import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as Crypto from "node:crypto"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { ClaimError, ReleaseClaim } from "@orchestration/agents/Claims"
import { Endpoint, LaunchBoard, LaunchError, type TaskRead, TerminalBoard } from "@orchestration/agents/Launch"
import { codexProfileName } from "@orchestration/agents/programs/codex"
import { type NewWindow, NotFound, Rex, RexError, Unavailable } from "@orchestration/agents/Rex"
import * as RexTrust from "@orchestration/agents/RexTrust"
import { BoardId, Channel, Cursor, Profile, RexSessionId, SessionId, TokenHash } from "@orchestration/core/Ids"
import { Pane } from "@orchestration/core/Pane"
import { me } from "@orchestration/core/Proc"
import type { Launch, Token } from "@orchestration/core/state/Launches"
import { ConfigProvider, DateTime, Deferred, Effect, Layer, Option, Schema } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import rexRules from "../../../packages/agents/test/fixtures/rex-config-check-resume-rules.json"
import { rexStandIn } from "../../../packages/agents/test/RexStandIn.ts"
import {
  launchDatabase,
  launchRow,
  leadLaunchRow,
  leadTokenRow,
  tokenRow
} from "../../../packages/core/test/LaunchRows.ts"
import { tempDir } from "../../../packages/core/test/LocalBoard.ts"
import { program } from "../src/launch.ts"

/** The flags Rex's built-in resume rule for claude trusts, as `rex config check --json` gave them (the fixture). */
const BUILT_IN: ReadonlyArray<string> = rexRules.resume_rules.flatMap(({ name, rule }) =>
  name === "claude" ? Object.keys(rule.flags ?? {}) : []
)
/** With the standing-lines flag, which the block `launch.sh trust-rex` keeps in Rex's init.lua trusts. */
const CLAUDE_TRUSTED: ReadonlyArray<string> = [...BUILT_IN, "--append-system-prompt-file"]

/** What the stand-ins answer, and what they were asked. */
interface World {
  /** What Rex was asked, in order: `session.new_window`, `block close <pane>`, `block call <pane> <method>`, ... */
  readonly rex: Array<string>
  readonly windows: Array<NewWindow>
  /** A pane's answer to each method; a pane or method not here is one Rex does not find. */
  readonly panes: Map<string, Record<string, unknown>>
  /** Rex opens no pane; Rex answers no call. */
  rexFails: boolean
  rexSilent: boolean
  /** Rex closes no pane. */
  closeFails: boolean
  onClose: Effect.Effect<void>
  /** Runs as Rex opens the pane, before it answers. */
  onOpen: (window: NewWindow) => void
  /** The pane Rex opens next. */
  newPane: Pane
  readonly reads: Map<string, TaskRead>
  readonly cursors: Map<string, string>
  /** The Board writes, as the board CLI's arguments. */
  readonly board: Array<string>
  readonly releases: Array<ReadonlyArray<string>>
  releaseError: ClaimError | undefined
  /** What the Board app's endpoint answers a call with no token: 401 is it up. */
  endpoint: number
  reloads: number
  reloadFails: boolean
}

let root: string
let state: string
let launches: string
let home: string
let proc: string
/** The init.lua the stand-in Rex names as its own (`rex config check`). */
let rexConfig: string
let world: World
let database: Awaited<ReturnType<typeof launchDatabase>>

beforeEach(async () => {
  root = tempDir("launch-")
  state = Path.join(root, "state")
  launches = Path.join(state, "board-launch")
  home = Path.join(root, "home")
  proc = Path.join(root, "proc")
  rexConfig = Path.join(home, ".config", "rex", "init.lua")
  for (const dir of [launches, proc, Path.join(home, ".codex"), Path.dirname(rexConfig)])
    Fs.mkdirSync(dir, { recursive: true })
  // A machine trust-rex has run on: Rex's init.lua has the block.
  Fs.writeFileSync(rexConfig, `${RexTrust.block}\n`)
  // Where the launch finds the database from its environment: $XDG_STATE_HOME/orchestration/state.db.
  database = await launchDatabase(Path.join(state, "orchestration", "state.db"))
  hooks({ Stop: [{ hooks: [{ type: "command", command: "/x/scripts/wake.sh --hook", timeout: 86400 }] }] })
  world = {
    rex: [],
    windows: [],
    panes: new Map(),
    rexFails: false,
    rexSilent: false,
    closeFails: false,
    onClose: Effect.void,
    onOpen: () => {},
    newPane: Pane.make("block:new-1"),
    reads: new Map(),
    cursors: new Map(),
    board: [],
    releases: [],
    releaseError: undefined,
    endpoint: 401,
    reloads: 0,
    reloadFails: false
  }
})
afterEach(() => Fs.rmSync(root, { recursive: true, force: true }))

/** Codex's config: its hooks.json registers the Stop hook that wakes a Codex agent. */
const hooks = (hooks: unknown) => Fs.writeFileSync(Path.join(home, ".codex/hooks.json"), JSON.stringify({ hooks }))

const rexError = (reason: NotFound | Unavailable) => new RexError({ reason })

const standIns = Layer.mergeAll(
  Layer.sync(Rex, () =>
    rexStandIn({
      open: (window) =>
        Effect.suspend(() => {
          world.rex.push("session.new_window")
          world.windows.push(window)
          if (world.rexFails) return Effect.fail(rexError(new Unavailable({ message: "rex exited 1" })))
          world.onOpen(window)
          return Effect.succeed({ pane: world.newPane, session: RexSessionId.make("sess-1") })
        }),
      sessionOf: (pane) =>
        world.rex.includes(`block close ${pane}`)
          ? Effect.fail(rexError(new NotFound({ message: `block ${pane} not found` })))
          : Effect.succeed(RexSessionId.make("sess-1")),
      close: (pane) =>
        world.closeFails
          ? Effect.fail(rexError(new Unavailable({ message: "rex exited 4" })))
          : world.onClose.pipe(
              Effect.andThen(
                Effect.sync(() => {
                  world.rex.push(`block close ${pane}`)
                  world.panes.delete(pane)
                })
              )
            ),
      configFile: Effect.sync(() => rexConfig),
      reloadConfig: Effect.suspend(() => {
        world.reloads += 1
        return world.reloadFails ? Effect.fail(rexError(new Unavailable({ message: "rex exited 4" }))) : Effect.void
      }),
      call: (pane, method) =>
        Effect.suspend(() => {
          world.rex.push(`block call ${pane} ${method}`)
          if (world.rexSilent) return Effect.fail(rexError(new Unavailable({ message: "rex exited 1" })))
          const answer = world.panes.get(pane)?.[method]
          return answer === undefined
            ? Effect.fail(rexError(new NotFound({ message: `block ${pane} not found` })))
            : Effect.succeed(JSON.stringify(answer))
        })
    })
  ),
  Layer.sync(LaunchBoard, () =>
    LaunchBoard.of({
      cursor: (_at, channel) =>
        Effect.sync(() =>
          Option.map(Option.fromUndefinedOr(world.cursors.get(channel)), (cursor) => Cursor.make(cursor))
        ),
      task: (_at, id) =>
        Effect.suspend(() => {
          const read = world.reads.get(id)
          return read === undefined
            ? Effect.fail(new LaunchError({ message: `board read ${id} failed`, notes: [] }))
            : Effect.succeed(read)
        }),
      label: (_at, id, pane, unset) =>
        Effect.sync(
          () => void world.board.push(`label ${id} pane=${pane}${unset.map((label) => ` --unset ${label}`).join("")}`)
        )
    })
  ),
  Layer.sync(ReleaseClaim, () =>
    ReleaseClaim.of({
      saved: () => Effect.succeedNone,
      release: ({ board, task, profile }) =>
        Effect.suspend(() => {
          world.releases.push([board, task, profile])
          if (!closed().includes("block:old-1")) return Effect.die("claim released before the pane closed")
          if (world.releaseError !== undefined) return Effect.fail(world.releaseError)
          const read = world.reads.get(task)
          if (read !== undefined) world.reads.set(task, { ...read, claimant: Option.none() })
          return Effect.void
        })
    })
  ),
  Layer.sync(TerminalBoard, () =>
    TerminalBoard.of({
      createChannel: (_at, channel, profile) =>
        Effect.sync(() => void world.board.push(`channels create ${channel} --as ${profile}`))
    })
  ),
  Layer.sync(Endpoint, () => Endpoint.of({ up: () => Effect.sync(() => world.endpoint === 401) }))
)

/** Runs `effect` on a clock a second of which passes in a millisecond. */
const hurried = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.now())
    const tick = TestClock.withLive(Effect.sleep("1 millis")).pipe(Effect.andThen(TestClock.adjust("1 second")))
    return yield* Effect.raceFirst(effect, Effect.forever(tick))
  }).pipe(Effect.provide(TestClock.layer()))

/**
 * `launch.sh ARGS` (a resume of proj-lead by default) in this process, its waits `hurry`-ing past: its exit status and
 * what it printed.
 */
const launch = (
  args: ReadonlyArray<string> = ["resume", "proj-lead"],
  env: Record<string, string> = {},
  hurry = false
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const run = program(args, Layer.merge(standIns, database.layer))
      const code = yield* hurry ? hurried(run) : run
      const out = (yield* TestConsole.logLines).join("\n")
      const err = (yield* TestConsole.errorLines).join("\n")
      return { code, out, err }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          BunServices.layer,
          TestConsole.layer,
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                HOME: home,
                XDG_STATE_HOME: state,
                CODEX_HOME: Path.join(home, ".codex"),
                PATH: "/usr/bin:/bin",
                LAUNCH_PROC: proc,
                REX_BLOCK: "block:caller",
                ...env
              }
            })
          )
        )
      )
    )
  )

/** The launch of pane `block:<name>`, as the database has it. */
const readLaunch = async (name: string): Promise<Launch> =>
  Option.getOrThrow(await database.run((launches) => launches.ofPane(`block:${name}`)))
/** Records a launch, as an earlier launch.sh did. */
const putLaunch = (launch: Launch) => database.run((launches) => launches.open(launch))
/** Runs SQL on the database as another process would: what the launch's own writes cannot do. */
const sql = (query: string, ...params: Array<string>) => {
  const db = new Database(database.file)
  try {
    db.run("PRAGMA busy_timeout = 5000")
    db.prepare(query).run(...params)
  } finally {
    db.close()
  }
}

/** The sessions the tests' launches run: a Codex one its Stop hook bound, and a Claude one its launch fixed. */
const CODEX_SESSION = SessionId.make("019a0000-0000-7000-8000-000000000001")
const CLAUDE_SESSION = SessionId.make("00000000-0000-4000-8000-000000000001")

/** A Codex lead's launch in block:old-1, its session bound. */
const oldRecord = (change: Partial<typeof Launch.cases.lead.Type> = {}) =>
  putLaunch(
    leadLaunchRow({
      block: "block:old-1",
      rex_session: Option.some(RexSessionId.make("sess-1")),
      title: "Proj · Lead",
      runtime: "codex",
      profile: Profile.make("proj-lead"),
      channel: Channel.make("proj"),
      agent_session: Option.some(CODEX_SESSION),
      cwd: root,
      argv: ["codex", "-p", "board-proj-lead", "start"],
      opened_at: DateTime.makeUnsafe("2026-12-03T10:00:00Z"),
      env: { PATH: "/usr/bin", XDG_STATE_HOME: state, BOARD_URL: "http://board.test" },
      cursor: Option.none(),
      ...change
    })
  )

/** A Claude lead's launch in block:old-1, of the session its launch fixed. */
const oldClaude = (change: Partial<typeof Launch.cases.lead.Type> = {}) =>
  oldRecord({
    runtime: "claude",
    agent_session: Option.some(CLAUDE_SESSION),
    argv: ["claude", "--session-id", CLAUDE_SESSION, "--", "start"],
    ...change
  })

/** Everything Rex was asked to run in the new pane. */
const pane = () => world.windows.at(-1)?.argv ?? []

/** The command the new pane runs: what follows `env VAR=...` and the token's wrapper. */
const started = (runtime = "codex") => pane().slice(pane().indexOf(runtime))

/** A Codex agent's profile file, as `codex -p` reads it. */
const CodexProfile = Schema.Struct({
  sandbox_mode: Schema.String,
  approval_policy: Schema.Unknown,
  developer_instructions: Schema.String,
  sandbox_workspace_write: Schema.Struct({
    network_access: Schema.Boolean,
    writable_roots: Schema.Array(Schema.String)
  }),
  mcp_servers: Schema.optionalKey(
    Schema.Struct({
      orchestration: Schema.Struct({
        url: Schema.String,
        bearer_token_env_var: Schema.String,
        required: Schema.Boolean,
        enabled_tools: Schema.Array(Schema.String),
        tools: Schema.Record(Schema.String, Schema.Struct({ approval_mode: Schema.String }))
      })
    })
  )
})
const codexFile = (profile: string) =>
  Path.join(home, ".codex", `${codexProfileName(Profile.make(profile))}.config.toml`)
/** The profile file `profile`'s Codex pane was started with. */
const codexProfile = (profile = "proj-lead") =>
  Schema.decodeUnknownSync(CodexProfile)(Bun.TOML.parse(Fs.readFileSync(codexFile(profile), "utf8")))

/** A Claude agent's settings and MCP files, as its command line names them: what Claude reads of them. */
const ClaudeSettings = Schema.fromJsonString(
  Schema.Struct({
    env: Schema.Record(Schema.String, Schema.String),
    permissions: Schema.Struct({ allow: Schema.Array(Schema.String), deny: Schema.Array(Schema.String) })
  })
)
const ClaudeMcp = Schema.fromJsonString(
  Schema.Struct({
    mcpServers: Schema.Struct({
      orchestration: Schema.Struct({ type: Schema.Literal("http"), url: Schema.String, headersHelper: Schema.String })
    })
  })
)
/** The file the new Claude pane's `flag` names, read. */
const named = (flag: string, claude = started("claude")) => {
  expect(claude.filter((word) => word === flag)).toHaveLength(1)
  return Fs.readFileSync(claude[claude.indexOf(flag) + 1] ?? "", "utf8")
}
const claudeSettings = (claude = started("claude")) => Schema.decodeSync(ClaudeSettings)(named("--settings", claude))
const claudeMcp = (claude = started("claude")) =>
  Schema.decodeSync(ClaudeMcp)(named("--mcp-config", claude)).mcpServers.orchestration

/** The new pane's launch as an earlier pane's, its session bound to `session` when its launch fixed none. */
const asOldPane = async (session: SessionId = CODEX_SESSION) => {
  sql(
    "UPDATE launches SET block = 'block:old-1', agent_session = coalesce(agent_session, ?) WHERE block = 'block:new-1'",
    session
  )
  return readLaunch("old-1")
}

/** A pane whose program runs, its root status `status`, its children's `children`. */
const live = (block: string, status = "idle", children: ReadonlyArray<string> = []) =>
  world.panes.set(block, {
    process: { child: { pid: 9 }, last_exit: null },
    program_status: {
      records: [
        { state: status, app: "claude-code", msg: "", updated_at: "2026-12-06T10:00:00Z" },
        ...children.map((state, id) => ({ id: `child-${id}`, state }))
      ]
    }
  })

/** A process in the table the launch reads, in Rex pane `block` (none: outside Rex), as `profile`. */
const processOf = (pid: number, argv: ReadonlyArray<string>, block?: string, profile?: string) => {
  const dir = Path.join(proc, String(pid))
  Fs.mkdirSync(dir)
  Fs.writeFileSync(Path.join(dir, "cmdline"), `${argv.join("\0")}\0`)
  const environ = [
    "HOME=/h",
    ...(block ? [`REX_BLOCK=${block}`] : []),
    ...(profile ? [`BOARD_PROFILE=${profile}`] : [])
  ]
  Fs.writeFileSync(Path.join(dir, "environ"), `${environ.join("\0")}\0`)
}

const opened = () => world.rex.includes("session.new_window")
const closed = () => world.rex.flatMap((call) => (call.startsWith("block close ") ? [call.slice(12)] : []))

const task1234: TaskRead = {
  channel: Channel.make("proj"),
  text: "Task: t",
  parked: false,
  pane: Option.none(),
  claimant: Option.none()
}

/** A worker launched for task 1234 of proj; `args` follow the command (`--` and the CLI's own). */
const worker = (args: ReadonlyArray<string> = [], runtime = "claude", env: Record<string, string> = {}) => {
  world.reads.set("1234", task1234)
  return launch(["worker", "proj-fix", "1234", "--runtime", runtime, "--cwd", "/work/fix", ...args], env)
}

const newWorker = async (runtime = "claude") => {
  const result = await worker([], runtime)
  expect(result.err).toBe("")
  expect(result.code).toBe(0)
  return result
}

/** A lead launched on proj in /work/proj, while the Board app's endpoint answers `endpoint`. */
const newLead = async (runtime = "claude", endpoint = 401) => {
  world.endpoint = endpoint
  const result = await launch(["lead", "proj-lead", "proj", "--runtime", runtime, "--cwd", "/work/proj"])
  expect(result.code).toBe(0)
  return result
}

const mcpDir = () => Path.join(state, "board-mcp")
/** The token handoff files no pane has read yet: a test's panes never start. */
const handoffs = () => (Fs.existsSync(mcpDir()) ? Fs.readdirSync(mcpDir()).sort() : [])
/** The hashes of the tokens the database knows. */
const tokens = async () => (await database.run((launches) => launches.tokens)).map(({ hash }) => hash)
/** A launch's token hash. */
const hashOf = (launch: Launch) => Option.getOrThrow(launch.token_hash)

describe("resume", () => {
  test("resumes the bound session with the model given", async () => {
    await oldRecord()
    expect((await launch(["resume", "proj-lead", "--model", "gpt-x"])).code).toBe(0)
    expect(started().slice(0, 5)).toEqual(["codex", "resume", CODEX_SESSION, "-p", "board-proj-lead"])
    expect(started()[started().indexOf("-m") + 1]).toBe("gpt-x")
    expect((await readLaunch("new-1")).model).toEqual(Option.some("gpt-x"))
  })

  test("--model and CLI arguments replace the launch's, and the launch's carry over when none are given", async () => {
    await oldRecord({ model: Option.some("old-model"), cli: ["-c", "model_reasoning_effort=high"] })
    expect((await launch(["resume", "proj-lead", "--model", "gpt-y"])).code).toBe(0)
    expect(started()).not.toContain("old-model")
    expect(started().filter((word) => word === "-m")).toHaveLength(1)
    expect(started()[started().indexOf("-m") + 1]).toBe("gpt-y")
    expect(started()).toContain("model_reasoning_effort=high")
    sql("DELETE FROM launches WHERE block = 'block:new-1'")
    await oldRecord({ model: Option.some("old-model"), cli: ["-c", "model_reasoning_effort=high"] })
    expect((await launch(["resume", "proj-lead", "--", "-c", "model_reasoning_effort=low"])).code).toBe(0)
    expect(started()[started().indexOf("-m") + 1]).toBe("old-model")
    expect(started()).toContain("model_reasoning_effort=low")
    expect(started()).not.toContain("model_reasoning_effort=high")
    expect((await readLaunch("new-1")).cli).toEqual(["-c", "model_reasoning_effort=low"])
  })

  test("a launch with no bound session is refused, naming the fix and its saved command, before any Rex call", async () => {
    await oldRecord({ agent_session: Option.none() })
    const result = await launch()
    expect(result.code).toBe(2)
    expect(result.err).toContain("pane block:old-1 has no bound session: start proj-lead again with launch.sh lead")
    expect(result.err).not.toContain("saved")
    expect(world.rex).toEqual([])
    sql("DELETE FROM launches")
    await oldRecord({
      agent_session: Option.none(),
      resume: Option.some(["codex", "resume", "s-1", "-c", 'writable_roots=["/a b"]', "it's"])
    })
    expect((await launch()).err).toContain(`or run its saved codex resume s-1 -c 'writable_roots=["/a b"]' 'it'\\''s'`)
  })

  test("the record carries the Board's cursor at launch: what the first turn's posts come after", async () => {
    world.cursors.set("proj", "77")
    await oldRecord()
    expect((await launch()).code).toBe(0)
    expect((await readLaunch("new-1")).cursor).toEqual(Option.some(Cursor.make("77")))
    expect((await readLaunch("new-1")).profile).toBe(Profile.make("proj-lead"))
  })

  test("a Board that gives no cursor leaves none in the record", async () => {
    await oldRecord()
    expect((await launch()).code).toBe(0)
    expect((await readLaunch("new-1")).cursor).toEqual(Option.none())
  })

  test("a model after the separator is refused, pointing at --model, before any Rex call", async () => {
    await oldRecord()
    const result = await launch(["resume", "proj-lead", "--", "-m", "gpt-x"])
    expect(result.code).toBe(2)
    expect(result.err).toContain("--model")
    expect(world.rex).toEqual([])
  })

  test("empty options are options not given", async () => {
    world.reads.set("1234", task1234)
    const result = await launch(["worker", "proj-fix", "1234", "--session", "", "--title", "", "--model", ""])
    expect(result.code).toBe(0)
    expect(world.windows.at(-1)?.session).toEqual(Option.none())
    expect(world.windows.at(-1)?.title).toBe("Proj · t")
    expect(pane()).not.toContain("--model")
  })

  test("a worker's profile is StepInputs' WorkerProfile: a lead's or one ending in a task number is refused", async () => {
    world.reads.set("1234", task1234)
    for (const { profile, expected } of [
      { profile: "proj-lead", expected: "a worker's profile, not a lead's" },
      { profile: "proj-1234", expected: "a worker's profile with no task number as its last word" },
      {
        profile: "Proj-fix",
        expected: "a worker's profile, <project>-<slug>: lowercase words joined by single hyphens, a letter first"
      }
    ]) {
      const result = await launch(["worker", profile, "1234"])
      expect(result).toMatchObject({ code: 2, err: `launch.sh: Expected ${expected}` })
    }
    expect(world.rex).toEqual([])
  })

  test("a lead's channel is a name starting with a lowercase letter, or a path; another is refused", async () => {
    for (const channel of ["Proj", "1proj", ""]) {
      const result = await launch(["lead", "proj-lead", channel])
      expect(result).toMatchObject({ code: 2, err: "launch.sh: channel?" })
    }
    expect(world.rex).toEqual([])
    expect(world.board).toEqual([])
  })

  test("a worker's task is a Board ID, and close takes no CLI arguments", async () => {
    const result = await launch(["worker", "proj-fix", "#1234"])
    expect(result).toMatchObject({ code: 2, err: "launch.sh: Expected a Board ID, without #: 4254" })
    await oldRecord()
    expect(await launch(["close", "proj-lead", "--", "--effort", "high"])).toMatchObject({
      code: 2,
      err: "launch.sh: close takes no CLI ARGS"
    })
    expect(world.rex).toEqual([])
  })

  test("a profile over 32 characters is refused before the pane opens", async () => {
    world.reads.set("1234", task1234)
    for (const args of [
      ["worker", "proj-search-page-with-new-filters", "1234"],
      ["lead", `${"a".repeat(28)}-lead`, "proj"]
    ]) {
      const result = await launch(args)
      expect(result.code).toBe(2)
      expect(result.err).toContain("33 characters")
    }
    expect(world.rex).toEqual([])
  })

  test("a profile of 32 characters is launched", async () => {
    world.reads.set("1234", task1234)
    const result = await launch(["worker", "proj-search-page-and-new-filters", "1234"])
    expect(result.code).toBe(0)
    expect(result.out).toContain("worker proj-search-page-and-new-filters on #1234")
  })
})

describe("a resume leaves one copy of the agent: no other pane may still run its session", () => {
  test("the record's pane still running at rest is closed before the new one opens", async () => {
    await oldRecord()
    live("block:old-1")
    const result = await launch()
    expect(result.code).toBe(0)
    expect(world.rex.indexOf("block close block:old-1")).toBeLessThan(world.rex.indexOf("session.new_window"))
    expect(result.err).toContain("closed pane block:old-1")
    expect((await readLaunch("old-1")).agent_session).toEqual(Option.some(CODEX_SESSION))
  })

  test("a pane mid-turn or at a prompt refuses the resume and is named", async () => {
    for (const status of ["working", "blocked"]) {
      world.rex.length = 0
      await oldRecord()
      live("block:old-1", status)
      const result = await launch()
      expect(result.code).toBe(2)
      expect(result.err).toContain(`pane block:old-1 still runs proj-lead and is ${status}`)
      expect(opened()).toBe(false)
      expect(closed()).toEqual([])
    }
  })

  test("a pane no record names running the session is found by its process and closed", async () => {
    // A pane rexurrect restored after a Rex restart, or an earlier resume's: only its process names it.
    await oldClaude()
    live("block:restored-1")
    processOf(
      4242,
      ["claude", "--resume", "00000000-0000-4000-8000-000000000001", "--permission-mode", "auto"],
      "block:restored-1"
    )
    // Neither another session, nor a command that merely names this one, is the agent.
    live("block:other-1")
    processOf(4243, ["claude", "--resume", "00000000-0000-4000-8000-000000000002"], "block:other-1")
    live("block:grep-1")
    processOf(4244, ["grep", "-r", "00000000-0000-4000-8000-000000000001"], "block:grep-1")
    expect((await launch()).code).toBe(0)
    expect(closed()).toEqual(["block:restored-1"])
    expect(opened()).toBe(true)
  })

  test("a pane running as the profile is found though its command names no session", async () => {
    // A fresh Codex pane: its argv has no session id, but the launch gave it BOARD_PROFILE.
    await oldRecord()
    live("block:fresh-1")
    processOf(4242, ["codex", "-s", "workspace-write", "go"], "block:fresh-1", "proj-lead")
    live("block:fresh-2")
    processOf(4243, ["codex", "-s", "workspace-write", "go"], "block:fresh-2", "proj-other")
    expect((await launch()).code).toBe(0)
    expect(closed()).toEqual(["block:fresh-1"])
  })

  test("a closed pane's own token goes with it", async () => {
    await oldClaude()
    // An earlier launch's pane, closed on purpose and then restored: its token is still known.
    const restored = leadTokenRow({ hash: TokenHash.make("b".repeat(64)) })
    await database.run((launches) => launches.putToken(restored))
    Fs.mkdirSync(mcpDir())
    Fs.writeFileSync(Path.join(mcpDir(), `${restored.hash}.token`), "t")
    await putLaunch(
      leadLaunchRow({
        block: "block:restored-1",
        token_hash: Option.some(restored.hash),
        closed_at: Option.some(DateTime.makeUnsafe("2026-12-03T09:00:00Z"))
      })
    )
    live("block:restored-1")
    processOf(4242, ["claude", "--resume", "00000000-0000-4000-8000-000000000001"], "block:restored-1")
    expect((await launch()).code).toBe(0)
    expect(Fs.existsSync(Path.join(mcpDir(), `${restored.hash}.token`))).toBe(false)
    expect(await tokens()).not.toContain(restored.hash)
  })

  test("a busy pane found by its process refuses the resume", async () => {
    await oldClaude()
    live("block:restored-1", "working")
    processOf(4242, ["claude", "--resume", "00000000-0000-4000-8000-000000000001"], "block:restored-1")
    const result = await launch()
    expect(result.code).toBe(2)
    expect(result.err).toContain("pane block:restored-1 still runs proj-lead and is working")
    expect(opened()).toBe(false)
  })

  test("the generated Codex profile prevents duplicate resume even when its environment is denied", async () => {
    await oldRecord()
    processOf(4242, ["/bin/codex", "-p", "board-proj-lead", "go"])
    Fs.chmodSync(Path.join(proc, "4242", "environ"), 0)
    const result = await launch()
    expect(result.err).toContain("process 4242 runs proj-lead outside Rex")
    expect(result.code).toBe(2)
    expect(opened()).toBe(false)
    Fs.writeFileSync(Path.join(proc, "4242", "cmdline"), "codex\0-p\0board-proj-lead-other\0go\0")
    expect((await launch()).code).toBe(0)
    expect(opened()).toBe(true)
  })

  test("a process outside Rex running the session refuses the resume", async () => {
    await oldClaude()
    processOf(4242, ["/usr/local/bin/claude", "--resume", "00000000-0000-4000-8000-000000000001"])
    const result = await launch()
    expect(result.code).toBe(2)
    expect(result.err).toContain("process 4242 runs proj-lead outside Rex")
    expect(opened()).toBe(false)
  })

  test("the pane running this launch is never closed", async () => {
    await oldRecord()
    live("block:old-1")
    const result = await launch(undefined, { REX_BLOCK: "block:old-1" })
    expect(result.code).toBe(2)
    expect(result.err).toContain("where this launch.sh runs")
    expect(closed()).toEqual([])
  })

  /** A worker resumed by profile, whose task's pane= names block:labelled-1, a live pane launched as `profile`. */
  const labelled = async (profile: string) => {
    await newWorker()
    await asOldPane()
    live("block:labelled-1")
    // An older launch, closed since: the resume reads the newest.
    await putLaunch(
      launchRow({
        block: "block:labelled-1",
        profile: Profile.make(profile),
        opened_at: DateTime.makeUnsafe("2026-12-01T10:00:00Z"),
        closed_at: Option.some(DateTime.makeUnsafe("2026-12-01T11:00:00Z"))
      })
    )
    world.reads.set("1234", {
      channel: Channel.make("proj"),
      text: "",
      parked: false,
      pane: Option.some("block:labelled-1"),
      claimant: Option.none()
    })
    world.rex.length = 0
    return launch(["resume", "proj-fix"])
  }

  test("the task's pane still running is closed for a worker", async () => {
    expect((await labelled("proj-fix")).code).toBe(0)
    expect(closed()).toEqual(["block:labelled-1"])
  })

  test("the task's pane of another profile is not this agent", async () => {
    expect((await labelled("proj-other")).code).toBe(0)
    expect(closed()).toEqual([])
  })

  test("a pane reporting no status refuses the resume: busy or not, the launch cannot tell", async () => {
    await oldRecord()
    live("block:old-1")
    world.panes.set("block:old-1", { ...world.panes.get("block:old-1"), program_status: {} })
    const result = await launch()
    expect(result.code).toBe(2)
    expect(result.err).toContain("is reporting no status")
    expect(opened()).toBe(false)
  })

  test("a Rex that does not answer refuses the resume", async () => {
    await oldRecord()
    world.rexSilent = true
    const result = await launch()
    expect(result.code).toBe(2)
    expect(result.err).toContain("Rex did not answer for pane block:old-1")
    expect(opened()).toBe(false)
  })

  test("a new pane that fails to open leaves the closed one resumable", async () => {
    await oldClaude()
    live("block:old-1")
    world.rexFails = true
    expect((await launch()).code).toBe(2)
    expect(closed()).toEqual(["block:old-1"])
    expect((await readLaunch("old-1")).agent_session).toEqual(Option.some(CLAUDE_SESSION))
    world.rexFails = false
    expect((await launch()).code).toBe(0)
    expect(started("claude").slice(0, 3)).toEqual(["claude", "--resume", CLAUDE_SESSION])
  })

  test("a launch with no Rex session resumes in the current session", async () => {
    await oldRecord({ rex_session: Option.none() })
    expect((await launch()).code).toBe(0)
    expect(world.windows.at(-1)?.session).toEqual(Option.none())
  })

  test("the session is read from --resume= and found in a long command line", async () => {
    await oldClaude()
    live("block:restored-1")
    processOf(
      4242,
      ["claude", "--resume=00000000-0000-4000-8000-000000000001", "--append-system-prompt", "x".repeat(200000)],
      "block:restored-1"
    )
    expect((await launch()).code).toBe(0)
    expect(closed()).toEqual(["block:restored-1"])
  })

  test("dead panes are left alone", async () => {
    await oldRecord()
    expect((await launch()).code).toBe(0)
    expect(closed()).toEqual([])
    expect(opened()).toBe(true)
  })
})

describe("restart", () => {
  let versions: string
  let env: Record<string, string>
  /** Puts version `name` of a CLI on the panes' PATH, as its installer does: a new file, and a link to it. */
  const install = (cli: "claude" | "codex", name: string) => {
    const file = Path.join(versions, name)
    Fs.rmSync(file, { force: true })
    Fs.writeFileSync(file, "", { mode: 0o755 })
    Fs.rmSync(Path.join(root, "bin", cli), { force: true })
    Fs.symlinkSync(file, Path.join(root, "bin", cli))
  }
  beforeEach(() => {
    versions = Path.join(Fs.realpathSync(root), "versions")
    Fs.mkdirSync(versions)
    Fs.mkdirSync(Path.join(root, "bin"))
    install("claude", "claude-2")
    install("codex", "codex-2")
    env = { BOARD_PANE_PATH: `${Path.join(root, "bin")}:/usr/bin:/bin` }
    world.onOpen = ({ argv }) => {
      world.newPane = Pane.make(`block:new-${world.windows.length}`)
      if (argv.includes("claude")) {
        live(world.newPane, "idle")
        listens("proj-lead", world.newPane, CLAUDE_SESSION)
      } else {
        live(world.newPane)
        listens("proj-fix", world.newPane, CODEX_SESSION)
      }
    }
  })

  const restart = (...args: ReadonlyArray<string>) => launch(["restart", ...args], env)
  /** The profile's Stop-hook listener in `block`, run by this test's process. */
  const listens = (profile: string, block: string, session: string = CLAUDE_SESSION) => {
    const { pid, started, boot } = me()
    sql("DELETE FROM listeners WHERE profile = ?", profile)
    sql(
      `INSERT INTO listeners (profile, pid, started, boot, by_hook, agent_session, pane, cancelled, registered_at)
       VALUES (?, ${pid}, ?, ?, 1, ?, ?, 0, '2026-12-06T10:00:00Z')`,
      profile,
      started,
      boot,
      session,
      block
    )
  }
  const codexWorker = (change: Partial<typeof Launch.cases.worker.Type> = {}) =>
    putLaunch(
      launchRow({
        block: "block:codex-1",
        runtime: "codex",
        agent_session: Option.some(CODEX_SESSION),
        argv: ["codex", "-p", "board-proj-fix", "start"],
        cwd: root,
        opened_at: DateTime.makeUnsafe("2026-12-03T10:00:00Z"),
        env: { PATH: "/usr/bin", XDG_STATE_HOME: state, BOARD_URL: "http://board.test" },
        ...change
      })
    )
  const task77 = (pane: Pane) => world.reads.set("77", { ...task1234, pane: Option.some(pane) })

  test("with nothing to restart named, or both names and --all, it prints its help", async () => {
    for (const args of [[], ["--dry-run"], ["proj-lead", "--all"]]) {
      const { code, out } = await restart(...args)
      expect(code).toBe(2)
      expect(out).toContain("launch.sh restart")
      expect(out).toContain("a restart drops text not sent")
    }
    expect(world.rex).toEqual([])
  })

  test("--all restarts each running agent on an older CLI, and a second run leaves them alone", async () => {
    await oldClaude({ model: Option.some("opus"), cli: ["--effort", "high"] })
    live("block:old-1", "done")
    listens("proj-lead", "block:old-1")
    await codexWorker()
    live("block:codex-1", "working")
    listens("proj-fix", "block:codex-1", CODEX_SESSION)
    task77("block:codex-1")
    const now = DateTime.makeUnsafe(Date.now() + 1000)
    await putLaunch(leadLaunchRow({ block: "block:new-cli", profile: Profile.make("proj-current"), opened_at: now }))
    live("block:new-cli", "idle")
    await putLaunch(leadLaunchRow({ block: "block:gone", profile: Profile.make("proj-gone") }))

    const first = await restart("--all")
    expect(first.code).toBe(0)
    expect(first.out).toBe("restarted proj-lead\nrestarted proj-fix")
    expect(closed().toSorted()).toEqual(["block:codex-1", "block:old-1"])
    expect(world.windows.map(({ session }) => session)).toEqual(Array(2).fill(Option.some("sess-1")))
    const command = (cli: string) =>
      world.windows.flatMap(({ argv }) => (argv.includes(cli) ? [argv.slice(argv.indexOf(cli))] : [])).flat()
    // Claude listens again by its SessionStart hook: with no message it starts no turn.
    expect(command("claude").slice(0, 3)).toEqual(["claude", "--resume", CLAUDE_SESSION])
    expect(command("claude")).toContain("opus")
    expect(command("claude").slice(-2)).toEqual(["--effort", "high"])
    expect(command("codex")).toContain(CODEX_SESSION)
    expect(command("codex").at(-1)).toContain("Do nothing now")
    expect(world.board).toHaveLength(1)
    expect(world.board[0]).toStartWith("label 77 pane=block:new-")

    const second = await restart("--all")
    expect(second.code).toBe(0)
    expect(second.out).toContain("no running agent has an older CLI")
    // An update can keep the path.
    install("codex", "codex-2")
    expect((await restart("--all", "--dry-run")).out).toContain("to restart proj-fix")
  })

  test("--dry-run lists them, says what a restart loses, and closes nothing", async () => {
    await oldClaude()
    live("block:old-1", "idle")
    listens("proj-lead", "block:old-1")
    const { code, out } = await restart("--all", "--dry-run")
    expect(code).toBe(0)
    expect(out).toContain("to restart proj-lead")
    expect(out).toContain("a restart drops text not sent")
    expect(closed()).toEqual([])
    expect(opened()).toBe(false)
  })

  test("an agent at work, at a prompt or in this pane is skipped, and named again it restarts once at rest", async () => {
    await oldClaude()
    const skipped = async (why: string) => {
      const { code, out } = await restart("proj-lead")
      expect(code).toBe(0)
      expect(out).toContain(why)
      expect(closed()).toEqual([])
    }
    live("block:old-1", "working")
    listens("proj-lead", "block:old-1")
    await skipped("skipped proj-lead: pane block:old-1 still runs proj-lead and is working")
    live("block:old-1", "blocked")
    await skipped("is blocked")
    live("block:old-1", "done", ["done", "working"])
    await skipped("its subagents still work")
    live("block:old-1", "idle")
    env.REX_BLOCK = "block:old-1"
    await skipped("where this launch.sh runs")
    delete env.REX_BLOCK
    sql("UPDATE listeners SET cancelled = 1")
    await skipped("not listening for wakes")
    // Its wake came: its listener ended, and its turn is about to start.
    sql("DELETE FROM listeners")
    await skipped("not listening for wakes")
    // After /clear and a join, its pane's conversation is not its launch's.
    listens("proj-lead", "block:old-1", "another-session")
    await skipped("not listening for wakes")
    listens("proj-lead", "block:old-1")
    expect((await restart("proj-lead")).out).toContain("restarted proj-lead")
  })

  test("a working Codex agent is at rest only as a worker waiting in its Stop hook", async () => {
    await codexWorker()
    task77("block:codex-1")
    live("block:codex-1", "working")
    // Woken: its turn began as the hook's listener ended. Then a listener of an earlier pane.
    expect((await restart("proj-fix")).out).toContain("and is working")
    listens("proj-fix", "block:codex-0", CODEX_SESSION)
    expect((await restart("proj-fix")).out).toContain("and is working")
    listens("proj-fix", "block:codex-1", CODEX_SESSION)
    live("block:codex-1", "blocked")
    expect((await restart("proj-fix")).out).toContain("and is blocked")
    // A lead's listener runs beside its turns.
    await oldRecord()
    live("block:old-1", "working")
    listens("proj-lead", "block:old-1", CODEX_SESSION)
    expect((await restart("proj-lead")).out).toContain("and is working")
    expect(closed()).toEqual([])
  })

  test("a name that is unknown, closed or exited stops before any restart", async () => {
    await oldClaude()
    live("block:old-1")
    listens("proj-lead", "block:old-1")
    await putLaunch(leadLaunchRow({ block: "block:gone", profile: Profile.make("proj-gone") }))
    const { code, err } = await restart("proj-lead", "proj-gone", "proj-typo")
    expect(code).toBe(2)
    expect(err).toContain("not running: proj-gone, proj-typo")
    expect(closed()).toEqual([])
  })

  /** A pane at its login shell's prompt, as a Rex restart leaves one whose program it cannot resume. */
  const atShell = (block: string) =>
    world.panes.set(block, { process: { child: { pid: 9, argv0: "-fish" }, foreground: { pid: 9 }, last_exit: null } })

  test("an agent whose pane is left at a shell is not running: skipped, named or not", async () => {
    await oldClaude()
    atShell("block:old-1")
    listens("proj-lead", "block:old-1")
    for (const args of [["proj-lead"], ["--all"], ["--all", "--dry-run"]]) {
      const { code, out } = await restart(...args)
      expect(code).toBe(0)
      expect(out).toContain("skipped proj-lead: it is not running in block:old-1")
    }
    expect(closed()).toEqual([])
    expect(opened()).toBe(false)
  })

  test("a new pane left at a shell is not back, nor running on the next run", async () => {
    await oldClaude()
    live("block:old-1", "idle")
    listens("proj-lead", "block:old-1")
    world.onOpen = () => atShell(world.newPane)
    const { code, err } = await launch(["restart", "proj-lead"], env, true)
    expect(code).toBe(2)
    expect(err).toContain("proj-lead is closed and not back")
    expect((await restart("proj-lead")).out).toContain("skipped proj-lead: it is not running in block:new-1")
  })

  test("an agent that cannot come back is left running, and does not stop the others", async () => {
    await codexWorker()
    live("block:codex-1")
    listens("proj-fix", "block:codex-1", CODEX_SESSION)
    await oldClaude()
    live("block:old-1")
    listens("proj-lead", "block:old-1")
    world.reads.delete("77")
    const { code, out } = await restart("proj-fix", "proj-lead")
    expect(code).toBe(0)
    expect(out).toContain("skipped proj-fix: its task names another pane, or the Board did not answer")
    expect(out).toContain("restarted proj-lead")

    // Another worker took the task over: with its label back here, that one would not hear its wakes.
    await putLaunch(launchRow({ block: "block:other-1", profile: Profile.make("proj-other") }))
    task77("block:other-1")
    expect((await restart("proj-fix")).out).toContain("skipped proj-fix: its task names another pane")
    task77("block:codex-1")
    sql("UPDATE launches SET cwd = ? WHERE block = 'block:codex-1'", Path.join(root, "gone"))
    expect((await restart("proj-fix")).out).toContain(`skipped proj-fix: its folder ${Path.join(root, "gone")} is gone`)
    expect(closed()).toEqual(["block:old-1"])
    expect(world.board).toEqual([])
  })

  test("a second copy of an agent, as Rex restores one, is closed with it", async () => {
    await oldClaude()
    live("block:old-1", "idle")
    listens("proj-lead", "block:old-1")
    live("block:restored-1", "idle")
    processOf(4242, ["claude", "--resume", CLAUDE_SESSION], "block:restored-1")
    // The listener ends with its pane, which closes first.
    world.onClose = Effect.sync(() => sql("DELETE FROM listeners"))
    expect((await restart("proj-lead")).out).toContain("restarted proj-lead")
    expect(closed()).toEqual(["block:old-1", "block:restored-1"])
  })

  test("an agent closed by someone else during the run is skipped, not taken for one that did not come back", async () => {
    await oldClaude()
    live("block:old-1")
    listens("proj-lead", "block:old-1")
    await codexWorker()
    live("block:codex-1")
    world.onClose = Effect.sync(() => void world.panes.delete("block:codex-1"))
    const { code, out } = await restart("proj-lead", "proj-fix")
    expect(code).toBe(0)
    expect(out).toContain("skipped proj-fix: it is not running in block:codex-1")
  })

  test("an agent closed and not back stops the run: the others keep running", async () => {
    await oldClaude()
    live("block:old-1", "idle")
    listens("proj-lead", "block:old-1")
    await codexWorker()
    live("block:codex-1", "idle")
    world.onOpen = () => {}
    const { code, err } = await launch(["restart", "proj-lead", "proj-fix"], env, true)
    expect(code).toBe(2)
    expect(err).toContain("proj-lead is closed and not back: it does not listen 2 minutes after it reopened")
    expect(err).toContain("block:new-1 shows. Not tried: proj-fix")

    // So too when Rex opens no new pane.
    sql("DELETE FROM launches WHERE block = 'block:new-1'")
    world.rex.length = 0
    await oldClaude()
    live("block:old-1", "idle")
    listens("proj-lead", "block:old-1")
    world.rexFails = true
    expect((await restart("proj-lead", "proj-fix")).err).toContain("Not tried: proj-fix")
    expect(closed()).toEqual(["block:old-1"])
  })
})

describe("one open launch per profile: the database's rule, a launch closes a stale one first", () => {
  const openWorker = (token_hash: Option.Option<TokenHash> = Option.none(), task = "1234") =>
    putLaunch(
      launchRow({
        block: "block:old-1",
        profile: Profile.make("proj-fix"),
        task: BoardId.make(task),
        cwd: root,
        token_hash
      })
    )

  test("a launch of a profile whose pane still runs is refused, before any pane opens", async () => {
    await openWorker(Option.none(), "77")
    live("block:old-1")
    const result = await worker()
    expect(result.code).toBe(2)
    expect(result.err).toContain("proj-fix still runs in pane block:old-1: close it first (launch.sh close proj-fix)")
    expect(opened()).toBe(false)
    expect((await readLaunch("old-1")).closed_at).toEqual(Option.none())
  })

  test("a pane whose program Rex says ended, but whose process still runs as the profile, refuses the launch", async () => {
    await openWorker()
    world.panes.set("block:old-1", { process: { child: { pid: 9 }, last_exit: 0 } })
    processOf(4242, ["codex", "-s", "workspace-write", "go"], "block:old-1", "proj-fix")
    const result = await worker()
    expect(result.code).toBe(2)
    expect(result.err).toContain("proj-fix still runs in pane block:old-1")
    expect(opened()).toBe(false)
  })

  test("a profile's open launch whose pane is gone is marked closed, its token forgotten; the new one is open", async () => {
    const token = tokenRow({ hash: TokenHash.make("d".repeat(64)), task: BoardId.make("1234") })
    await database.run((launches) => launches.putToken(token))
    await openWorker(Option.some(token.hash))
    await newWorker()
    const old = await readLaunch("old-1")
    expect(Option.isSome(old.closed_at)).toBe(true)
    expect(old.token_hash).toEqual(Option.none())
    expect(await tokens()).not.toContain(token.hash)
    expect((await readLaunch("new-1")).closed_at).toEqual(Option.none())
  })
})

describe("a Codex agent's approvals, writable roots and Stop hook, at launch and on resume", () => {
  const APPROVALS = {
    granular: {
      sandbox_approval: false,
      rules: false,
      skill_approval: false,
      request_permissions: false,
      mcp_elicitations: true
    }
  }

  const roots = (profile = "proj-fix") => codexProfile(profile).sandbox_workspace_write.writable_roots
  const codexWorker = (args: ReadonlyArray<string> = []) => worker(args, "codex")
  const codexLead = () => launch(["lead", "proj-lead", "proj", "--runtime", "codex"])
  const work = (name: string) => Path.join(home, "work", name)

  test("MCP and connector approvals reach the director, and sandbox escalations stay refused", async () => {
    expect((await codexWorker()).code).toBe(0)
    expect(started()).toEqual([
      "codex",
      "-p",
      "board-proj-fix",
      "Task #1234 is yours: read it and its thread, claim it, and do it."
    ])
    const profile = codexProfile("proj-fix")
    expect(profile.approval_policy).toEqual(APPROVALS)
    expect(profile.sandbox_mode).toBe("workspace-write")
    expect(profile.sandbox_workspace_write.network_access).toBe(true)
    expect(Fs.statSync(codexFile("proj-fix")).mode & 0o777).toBe(0o600)
  })

  test("a worker may write claims and existing worktree directories", async () => {
    const worktrees = ["api-worktrees", "example-worktrees", "orchestration-worktrees", "shop-worktrees"]
    for (const name of [...worktrees, "checkout"]) Fs.mkdirSync(work(name), { recursive: true })
    Fs.writeFileSync(work("file-worktrees"), "")
    Fs.symlinkSync(launches, work("link-worktrees"))

    expect((await codexWorker()).code).toBe(0)
    expect(roots()).toEqual([Path.join(home, ".config/board"), ...worktrees.map(work)])
  })

  test("a worker can launch when there is no work directory", async () => {
    expect((await codexWorker()).code).toBe(0)
    expect(roots()).toEqual([Path.join(home, ".config/board")])
    expect(Fs.existsSync(Path.join(home, "work"))).toBe(false)
  })

  test("a lead may also write its workers' launches and tokens, and the state database", async () => {
    const worktree = work("shop-worktrees")
    Fs.mkdirSync(worktree, { recursive: true })
    expect((await codexLead()).code).toBe(0)
    expect(roots("proj-lead")).toEqual([
      Path.join(home, ".config/board"),
      worktree,
      launches,
      mcpDir(),
      Path.join(state, "orchestration")
    ])
  })

  test("each writable root exists before Codex starts", async () => {
    expect((await codexLead()).code).toBe(0)
    for (const dir of roots("proj-lead")) expect(Fs.statSync(dir).isDirectory()).toBe(true)
    expect(Fs.statSync(Path.join(state, "orchestration")).mode & 0o777).toBe(0o700)
  })

  test("Codex warns when a lead will stay in Stop or has no asynchronous listener", async () => {
    expect((await codexLead()).err).toContain("synchronous Stop hook keeps this Codex lead busy")
    const workers = { type: "command", command: "/x/scripts/wake.sh --hook --workers" }
    hooks({ Stop: [{ hooks: [workers] }] })
    expect((await codexLead()).err).toContain("no async wake.sh --hook --queue")
    hooks({
      Stop: [
        {
          hooks: [
            workers,
            { type: "command", command: "unrelated", async: "invalid" },
            { type: "command", command: "/x/scripts/wake.sh --hook --queue", async: true }
          ]
        }
      ]
    })
    expect((await codexLead()).err).not.toContain("Install the two Codex Stop hooks")
    expect((await codexWorker()).err).not.toContain("will not be woken")
  })

  test("Codex recognizes the installed Stop hooks for both roles", async () => {
    const installed = Path.join(home, ".local/bin/orch-hooks")
    hooks({
      Stop: [
        {
          hooks: [
            { type: "command", command: `${installed} wake --hook --workers` },
            { type: "command", command: `"${installed}" wake --hook --queue`, async: true }
          ]
        }
      ]
    })

    const lead = await codexLead()
    const worker = await codexWorker()
    expect([lead.code, worker.code]).toEqual([0, 0])
    expect([lead.err.includes("Install the two Codex Stop hooks"), worker.err.includes("will not be woken")]).toEqual([
      false,
      false
    ])
  })

  test("Codex warns about an installed synchronous legacy Stop hook even with an async queue", async () => {
    const installed = Path.join(home, ".local/bin/orch-hooks")
    hooks({
      Stop: [
        {
          hooks: [
            { type: "command", command: `"${installed}" wake --hook` },
            { type: "command", command: `"${installed}" wake --hook --queue`, async: true }
          ]
        }
      ]
    })

    const lead = await codexLead()
    expect(lead.code).toBe(0)
    expect(lead.err).toContain("synchronous Stop hook keeps this Codex lead busy")
  })

  test.each(["wrong async mode", "wrong executable path", "extra argument"])(
    "Codex still warns about installed Stop hooks with %s",
    async (nearMiss) => {
      const installedDir = nearMiss === "wrong executable path" ? "other/bin" : ".local/bin"
      const installed = Path.join(home, installedDir, "orch-hooks")
      const extra = nearMiss === "extra argument" ? " --extra" : ""
      const wrongAsync = nearMiss === "wrong async mode"
      hooks({
        Stop: [
          {
            hooks: [
              { type: "command", command: `${installed} wake --hook --workers${extra}`, async: wrongAsync },
              { type: "command", command: `${installed} wake --hook --queue${extra}`, async: !wrongAsync }
            ]
          }
        ]
      })

      const lead = await codexLead()
      const worker = await codexWorker()
      expect([lead.code, worker.code]).toEqual([0, 0])
      expect(lead.err).toContain("no async wake.sh --hook --queue")
      expect(worker.err).toContain("will not be woken")
    }
  )

  test("a missing Stop hook is said, and a registered one is not", async () => {
    expect((await codexWorker()).err).not.toContain("will not be woken")
    hooks({ Stop: [{ hooks: [{ type: "command", command: "moshi-hook codex-hook" }] }] })
    const result = await codexWorker()
    expect(result.code).toBe(0)
    expect(result.err).toContain(
      "has no Stop hook running wake.sh --hook: this Codex worker will not be woken: add it, then trust it in Codex /hooks"
    )
    Fs.rmSync(Path.join(home, ".codex/hooks.json"))
    expect((await codexWorker()).err).toContain("will not be woken")
  })

  test("approvals and writable roots after the separator are refused", async () => {
    for (const args of [
      ["--", "-c", "approval_policy=never"],
      ["--", "-a", "on-request"],
      ["--", "--ask-for-approval=never"],
      ["--", "-p", "mine"],
      ["--", "--profile=mine"],
      ["--", "--add-dir", "/work/review"]
    ]) {
      const result = await codexWorker(args)
      expect([args, result.code]).toEqual([args, 2])
      expect(result.err).toContain("launch.sh takes for codex only")
    }
  })

  test("a launch recorded with --add-dir resumes without it, and says so", async () => {
    await oldRecord({ cli: ["--add-dir", "/work/review", "-c", "model_reasoning_effort=high", "--add-dir=/work/b"] })
    const resumed = await launch()
    expect(resumed.code).toBe(0)
    expect(resumed.err).toContain("left out its --add-dir")
    expect(started().slice(5, -1)).toEqual(["-c", "model_reasoning_effort=high"])
  })

  test("a resumed agent gets the policy and roots as of now, its own CLI arguments kept", async () => {
    await oldRecord({ cli: ["-c", "model_reasoning_effort=high"] })
    Fs.writeFileSync(codexFile("proj-lead"), 'approval_policy = "never"\n')
    const worktree = work("orchestration-worktrees")
    Fs.mkdirSync(worktree, { recursive: true })
    expect((await launch()).code).toBe(0)
    expect(started()).not.toContain("never")
    expect(codexProfile().approval_policy).toEqual(APPROVALS)
    expect(roots("proj-lead")).toEqual([
      Path.join(home, ".config/board"),
      worktree,
      launches,
      mcpDir(),
      Path.join(state, "orchestration")
    ])
    expect(started().slice(0, -1)).toEqual([
      "codex",
      "resume",
      CODEX_SESSION,
      "-p",
      "board-proj-lead",
      "-c",
      "model_reasoning_effort=high"
    ])
  })

  test("a run that cannot write CODEX_HOME (a Codex sandbox) refuses a Codex launch and resume before anything", async () => {
    const codexHome = Path.join(home, ".codex")
    Fs.mkdirSync(codexHome, { recursive: true })
    Fs.chmodSync(codexHome, 0o500)
    try {
      const launched = await worker([], "codex")
      expect(launched.code).toBe(2)
      expect(launched.err).toContain(
        `proj-fix's codex profile goes in ${codexHome}, which this run cannot write: start it with launch_worker`
      )
      expect(opened()).toBe(false)
      await oldRecord()
      live("block:old-1")
      const resumed = await launch()
      expect(resumed.code).toBe(2)
      expect(resumed.err).toContain(
        "resume it with launch.sh resume proj-lead from the director's terminal or a Claude lead"
      )
      expect(closed()).toEqual([])
      expect(opened()).toBe(false)
    } finally {
      Fs.chmodSync(codexHome, 0o700)
    }
  })

  test("a Codex pane reads its profile from the home it was written to: CODEX_HOME is in its environment", async () => {
    await newWorker("codex")
    expect(pane()).toContain(`CODEX_HOME=${Path.join(home, ".codex")}`)
    expect(Fs.existsSync(codexFile("proj-fix"))).toBe(true)
    sql("DELETE FROM launches")
    await newWorker("claude")
    expect(pane().some((word) => word.startsWith("CODEX_HOME="))).toBe(false)
  })

  test("a resumed worker uses the current worktree directories", async () => {
    const previous = work("old-worktrees")
    Fs.mkdirSync(previous, { recursive: true })
    expect((await codexWorker()).code).toBe(0)
    await asOldPane()
    Fs.rmdirSync(previous)
    const current = work("new-worktrees")
    Fs.mkdirSync(current)

    expect((await launch(["resume", "proj-fix"])).code).toBe(0)
    expect(roots()).toEqual([Path.join(home, ".config/board"), current])
  })

  test("launching in a ~/work clone creates its -worktrees folder so the first checkout is writable in that same run", async () => {
    const AgySettings = Schema.fromJsonString(
      Schema.Struct({ permissions: Schema.Struct({ allow: Schema.Array(Schema.String) }) })
    )
    const stamps = work("stamps")
    Fs.mkdirSync(Path.join(stamps, ".git"), { recursive: true })
    world.reads.set("1234", task1234)
    expect((await launch(["worker", "proj-fix", "1234", "--runtime", "codex", "--cwd", stamps])).code).toBe(0)
    expect(Fs.statSync(work("stamps-worktrees")).isDirectory()).toBe(true)
    expect(roots()).toContain(work("stamps-worktrees"))

    sql("DELETE FROM launches")
    const parcels = work("parcels")
    Fs.mkdirSync(Path.join(parcels, ".git"), { recursive: true })
    expect((await launch(["worker", "proj-fix", "1234", "--runtime", "antigravity", "--cwd", parcels])).code).toBe(0)
    expect(Fs.statSync(work("parcels-worktrees")).isDirectory()).toBe(true)
    const agySettings = Schema.decodeSync(AgySettings)(
      Fs.readFileSync(Path.join(launches, "agents/proj-fix/settings.json"), "utf8")
    )
    expect(agySettings.permissions.allow).toContain(`write_file(${work("parcels-worktrees")})`)
    expect(agySettings.permissions.allow).toContain(`write_file(${Path.join(parcels, ".git/objects")})`)

    // Non-clones in ~/work (plain dir, gitdir file, or *-worktrees) never get a sibling -worktrees folder.
    for (const [name, setup] of [
      ["plain", (dir: string) => Fs.mkdirSync(dir, { recursive: true })],
      [
        "linked",
        (dir: string) => {
          Fs.mkdirSync(dir, { recursive: true })
          Fs.writeFileSync(Path.join(dir, ".git"), "gitdir: /elsewhere\n")
        }
      ],
      ["odd-worktrees", (dir: string) => Fs.mkdirSync(Path.join(dir, ".git"), { recursive: true })]
    ] as const) {
      sql("DELETE FROM launches")
      const dir = work(name)
      setup(dir)
      expect((await launch(["worker", "proj-fix", "1234", "--runtime", "codex", "--cwd", dir])).code).toBe(0)
      expect(Fs.existsSync(work(`${name}-worktrees`))).toBe(false)
    }
  })
})

describe("an agent's token for the Board app's MCP endpoint: made per launch, never on Rex's command line, in a launch or in the database", () => {
  /** Who the database says a launch's token names. */
  const known = async (launch: Launch): Promise<Token> =>
    Option.getOrThrow(await database.run((launches) => launches.token(hashOf(launch))))
  const pick = ({ hash: _, path: __, board: ___, created_at: ____, ...who }: Token) => who
  /** What the database's files hold, its write-ahead log too. */
  const stored = () =>
    [database.file, `${database.file}-wal`]
      .filter((file) => Fs.existsSync(file))
      .map((file) => Fs.readFileSync(file).toString("latin1"))
      .join("")
  test("a Claude lead gets the endpoint and a token only its pane reads, from a file kept until it is closed", async () => {
    await newLead()
    const record = await readLaunch("new-1")
    const hash = hashOf(record)
    const handoff = Path.join(mcpDir(), `${hash}.token`)
    const token = Fs.readFileSync(handoff, "utf8")
    expect(Crypto.createHash("sha256").update(token).digest("hex")).toBe(hash)
    expect(Fs.statSync(handoff).mode & 0o777).toBe(0o600)
    expect(Fs.statSync(mcpDir()).mode & 0o777).toBe(0o700)
    const facts = await known(record)
    expect(pick(facts)).toEqual({
      profile: Profile.make("proj-lead"),
      role: "lead",
      channel: Channel.make("proj"),
      cwd: "/work/proj",
      rex_session: Option.some(RexSessionId.make("sess-1"))
    })
    expect(facts.path.startsWith(Path.join(launches, "lead-bin"))).toBe(true)
    expect(facts.board).toBe("http://127.0.0.1:4100/api/board")
    // Neither Rex, the agent's files nor the database holds the token.
    const claude = started("claude")
    expect(pane().join(" ")).not.toContain(token)
    expect(pane()).not.toContain("bash")
    expect(stored()).toContain(hash)
    expect(stored()).not.toContain(token)
    const server = claudeMcp(claude)
    expect(server.url).toBe("http://127.0.0.1:4181/mcp")
    expect(server.type).toBe("http")
    const settings = claudeSettings(claude)
    expect(settings.env.BOARD_MCP_TOKEN_FILE).toBe(handoff)
    expect(settings.permissions.allow).toContain("mcp__orchestration")
    expect(JSON.stringify(settings)).not.toContain(token)
    const dir = Path.dirname(claude[claude.indexOf("--settings") + 1] ?? "")
    expect(dir).toBe(Path.join(launches, "agents", "proj-lead"))
    expect(Fs.statSync(dir).mode & 0o777).toBe(0o700)
    for (const file of Fs.readdirSync(dir)) expect(Fs.statSync(Path.join(dir, file)).mode & 0o777).toBe(0o600)
    // Twice: the helper reads the token on every connect, a restored pane's too.
    for (const _ of [1, 2]) {
      const out = Bun.spawnSync([server.headersHelper], {
        env: { BOARD_MCP_TOKEN_FILE: handoff, PATH: "/usr/bin:/bin" },
        stdout: "pipe"
      })
      expect(JSON.parse(out.stdout.toString())).toEqual({ Authorization: `Bearer ${token}` })
    }
    expect(Fs.existsSync(handoff)).toBe(true)
    const gone = Bun.spawnSync([server.headersHelper], { env: { PATH: "/usr/bin:/bin" }, stderr: "pipe" })
    expect(gone.exitCode).not.toBe(0)
  })

  test("a Codex pane reads its token once, from a wrapper that names the file", async () => {
    await newLead("codex")
    const hash = hashOf(await readLaunch("new-1"))
    const handoff = Path.join(mcpDir(), `${hash}.token`)
    const token = Fs.readFileSync(handoff, "utf8")
    expect(pane().join(" ")).not.toContain(token)
    const wrapper = pane().slice(pane().indexOf("bash"), pane().indexOf("bash") + 5)
    const out = Bun.spawnSync([...wrapper, "printenv", "BOARD_MCP_TOKEN"], { stdout: "pipe" })
    expect(out.stdout.toString().trim()).toBe(token)
    expect(Fs.existsSync(handoff)).toBe(false)
    // Run again, the pane's command finds no token, says so, and runs all the same.
    const again = Bun.spawnSync([...wrapper, "printenv", "BOARD_MCP_TOKEN"], { stdout: "pipe", stderr: "pipe" })
    expect(again.stderr.toString()).toContain("no MCP token: it was read already. launch.sh resume proj-lead")
    expect(again.stdout.toString().trim()).toBe("")
  })

  test("a Codex lead requires the endpoint and approves each lead tool", async () => {
    await newLead("codex")
    const server = codexProfile().mcp_servers?.orchestration
    expect(server?.url).toBe("http://127.0.0.1:4181/mcp")
    expect(server?.bearer_token_env_var).toBe("BOARD_MCP_TOKEN")
    expect(server?.required).toBe(true)
    expect(server?.tools.launch_worker).toEqual({ approval_mode: "approve" })
    expect(server?.enabled_tools).toEqual(Object.keys(server?.tools ?? {}))
    expect(server?.enabled_tools).toEqual([
      "ask_owner",
      "answered",
      "withdraw",
      "note_show",
      "note_write",
      "launch_worker",
      "resume_worker",
      "close_worker",
      "wait_on_prs",
      "park",
      "accept",
      "make_checkout"
    ])
    expect(await tokens()).toHaveLength(1)
    expect(handoffs()).toHaveLength(1)
  })

  test("resuming a v1 Codex lead keeps its session and refreshes its pinned launch tool", async () => {
    await oldRecord({ profile_version: Option.some(1) })
    world.endpoint = 401
    expect((await launch()).code).toBe(0)
    expect(started().slice(0, 3)).toEqual(["codex", "resume", CODEX_SESSION])
    const server = codexProfile().mcp_servers?.orchestration
    expect(server?.enabled_tools).toContain("launch_worker")
    expect(server?.enabled_tools).toContain("wait_on_prs")
    expect(server?.tools.wait_on_prs).toEqual({ approval_mode: "approve" })
    expect(server?.tools.launch_worker).toEqual({ approval_mode: "approve" })
  })

  test("a Codex lead launched while the app is down has lead.sh only, and says so", async () => {
    // Down, or something else on the port: only the endpoint's own 401 counts.
    for (const answer of [0, 404]) {
      const result = await newLead("codex", answer)
      expect(result.err).toContain("does not answer")
      expect(codexProfile().mcp_servers).toBeUndefined()
      expect(await tokens()).toEqual([])
      expect(handoffs()).toEqual([])
    }
  })

  test("a Codex lead launched while the app is down has no token and no wrapper", async () => {
    world.endpoint = 0
    const result = await launch(["lead", "proj-lead", "proj", "--runtime", "codex"])
    expect(result.code).toBe(0)
    expect(await tokens()).toEqual([])
    expect(handoffs()).toEqual([])
    expect(pane()).not.toContain("bash")
    expect((await readLaunch("new-1")).token_hash).toEqual(Option.none())
  })

  test("a Codex lead resumed while the app is down resumes without it", async () => {
    await newLead("codex")
    await asOldPane()
    world.endpoint = 0
    const result = await launch()
    expect(result.code).toBe(0)
    expect(result.err).toContain("lead.sh only")
    expect(codexProfile().mcp_servers).toBeUndefined()
    expect(started().slice(0, 3)).toEqual(["codex", "resume", CODEX_SESSION])
    expect(codexProfile().sandbox_workspace_write.network_access).toBe(true)
    expect(await tokens()).toEqual([])
    expect(handoffs()).toEqual([])
  })

  test("a Codex lead launched while the app was down gets it back on resume", async () => {
    await newLead("codex", 0)
    await asOldPane()
    world.endpoint = 401
    expect((await launch()).code).toBe(0)
    expect(codexProfile().mcp_servers?.orchestration.required).toBe(true)
    expect(started().slice(0, 3)).toEqual(["codex", "resume", CODEX_SESSION])
    expect(await tokens()).toHaveLength(1)
  })

  test("a resumed Claude lead's command line is its profile's, as a new one's, with its session resumed", async () => {
    await oldClaude({ cli: ["--effort", "high"] })
    for (const _ of [1, 2]) {
      expect((await launch()).code).toBe(0)
      const claude = started("claude")
      expect(claude.slice(0, 3)).toEqual(["claude", "--resume", CLAUDE_SESSION])
      expect(claude.filter((word) => word === "--mcp-config")).toHaveLength(1)
      expect(claude.filter((word) => word === "--settings")).toHaveLength(1)
      expect(claude[claude.indexOf("--effort") + 1]).toBe("high")
      // Every flag is one Rex's resume rule for claude trusts: a Rex restart restores the pane.
      for (const word of claude.slice(0, claude.indexOf("--")))
        if (word.startsWith("-")) expect(CLAUDE_TRUSTED).toContain(word)
      // The next resume starts from the launch this one recorded.
      sql("DELETE FROM launches WHERE block = 'block:old-1'")
      sql("UPDATE launches SET block = 'block:old-1' WHERE block = 'block:new-1'")
    }
  })

  test("a Claude worker gets the endpoint and a token naming its task", async () => {
    await newWorker()
    expect(pick(await known(await readLaunch("new-1")))).toEqual({
      profile: Profile.make("proj-fix"),
      role: "worker",
      channel: Channel.make("proj"),
      task: BoardId.make("1234"),
      cwd: "/work/fix",
      rex_session: Option.some(RexSessionId.make("sess-1"))
    })
    const claude = started("claude")
    expect(claudeMcp(claude).headersHelper.endsWith("/scripts/mcp-token.sh")).toBe(true)
    const { env, permissions } = claudeSettings(claude)
    expect(permissions.allow).toContain("mcp__orchestration")
    // Beside the board CLI; the board-worker skill is gone. A worker has no lead's rex, and no lead's denials.
    expect(permissions.allow).toContain("Bash(board:*)")
    expect(permissions.deny).toEqual([])
    expect(JSON.stringify(permissions)).not.toContain("board-worker")
    expect(env).toMatchObject({ BOARD_PROFILE: "proj-fix", XDG_STATE_HOME: state, PATH: "/usr/bin:/bin" })
  })

  test("a Codex worker approves each worker tool", async () => {
    await newWorker("codex")
    const server = codexProfile("proj-fix").mcp_servers?.orchestration
    expect(server?.required).toBe(true)
    expect(server?.tools.submit).toEqual({ approval_mode: "approve" })
    expect(server?.enabled_tools).toEqual([
      "task",
      "claim",
      "reply",
      "submit",
      "ask_lead",
      "track_pr",
      "fail",
      "make_checkout"
    ])
    expect(Object.keys(server?.tools ?? {})).not.toContain("ask_owner")
  })

  test("a worker launched where its token cannot be written has the CLI only, and says so", async () => {
    // A pane that may not write board-mcp (a Codex lead whose sandbox keeps it out): no token for its workers.
    Fs.writeFileSync(mcpDir(), "") // in the way, as the sandbox's refusal is
    const result = await worker()
    expect(result.code).toBe(0)
    expect(result.err).toContain("this worker has the board CLI only")
    expect(started("claude")).not.toContain("--mcp-config")
    expect((await readLaunch("new-1")).token_hash).toEqual(Option.none())
  })

  test("a resumed worker gets the MCP arguments once, and a new token", async () => {
    await newWorker()
    const old = hashOf(await asOldPane())
    world.reads.set("1234", { ...task1234, pane: Option.some("block:old-1") })
    expect((await launch(["resume", "proj-fix"])).code).toBe(0)
    const claude = started("claude")
    expect(claude.filter((word) => word === "--mcp-config")).toHaveLength(1)
    expect(claudeSettings(claude).permissions.allow.filter((rule) => rule === "mcp__orchestration")).toHaveLength(1)
    const fresh = hashOf(await readLaunch("new-1"))
    expect(fresh).not.toBe(old)
    expect(await tokens()).toEqual([fresh])
    expect(handoffs()).toEqual([`${fresh}.token`])
  })

  /** The labels the launch writes on a task it starts a worker on, parked or not. */
  const workerLabels = async (parked: boolean) => {
    world.reads.set("1234", { ...task1234, parked })
    world.board.length = 0
    expect((await launch(["worker", "proj-fix", "1234"])).code).toBe(0)
    return world.board.filter((call) => call.startsWith("label "))
  }

  test("a worker takes later off the ready task it starts, as after launch_worker", async () => {
    expect(await workerLabels(false)).toEqual(["label 1234 pane=block:new-1 --unset later"])
  })

  test("a worker on a parked task leaves it later: launch_worker releases it before later=1 comes off", async () => {
    expect(await workerLabels(true)).toEqual(["label 1234 pane=block:new-1"])
  })

  test("the pane gets BOARD_PANE_PATH when it is given: the app's launch_worker gives the lead's", async () => {
    world.reads.set("1234", task1234)
    const result = await launch(["worker", "proj-fix", "1234"], { BOARD_PANE_PATH: "/lead/bin:/usr/bin" })
    expect(result.code).toBe(0)
    expect(pane()).toContain("PATH=/lead/bin:/usr/bin")
  })

  test("a pane Rex did not open leaves no token", async () => {
    world.rexFails = true
    const result = await launch(["lead", "proj-lead", "proj"])
    expect(result.code).toBe(2)
    expect(result.err).toContain("Rex did not start the pane")
    expect(await tokens()).toEqual([])
    expect(handoffs()).toEqual([])
  })

  test("a resume whose pane does not open has forgotten the old pane's token all the same: its agent is gone", async () => {
    await newLead()
    const old = hashOf(await asOldPane())
    Fs.writeFileSync(Path.join(mcpDir(), `${old}.token`), "t")
    world.rexFails = true
    expect((await launch()).code).toBe(2)
    expect(await tokens()).toEqual([])
    expect(Fs.readdirSync(mcpDir())).toEqual([])
  })

  test("a launch the database cannot record closes its new pane again, and leaves no token", async () => {
    const breaks: ReadonlyArray<readonly [string, string]> = [
      // The new token's Rex session cannot be written.
      ["could not write the launch's Rex session", "CREATE TRIGGER broken BEFORE UPDATE OF rex_session ON tokens"],
      // Its launch cannot be recorded.
      ["could not record the launch in the state database", "CREATE TRIGGER broken BEFORE INSERT ON launches"]
    ]
    for (const [said, trigger] of breaks) {
      await newLead()
      await asOldPane()
      world.onOpen = () => sql(`${trigger} BEGIN SELECT RAISE(ABORT, 'broken'); END`)
      world.rex.length = 0
      const result = await launch()
      world.onOpen = () => {}
      sql("DROP TRIGGER broken")
      expect(result.code).not.toBe(0)
      expect(result.err).toContain(said)
      expect(closed()).toEqual(["block:new-1"])
      expect(await tokens()).toEqual([])
      expect(handoffs()).toEqual([])
      sql("DELETE FROM launches")
      sql("DELETE FROM tokens")
    }
  })

  test("a launch sweeps the tokens no open launch holds and the handoffs of no token, once 5 minutes have passed", async () => {
    const stale = TokenHash.make("d".repeat(64))
    // An open launch's token, from older launch.sh: its pane reads the handoff again each time its program starts.
    const held = TokenHash.make("c".repeat(64))
    const recent = TokenHash.make("e".repeat(64))
    const unread = TokenHash.make("f".repeat(64))
    const ago = (minutes: number) => DateTime.subtract(DateTime.nowUnsafe(), { minutes })
    await database.run((launches) => launches.putToken(tokenRow({ hash: stale, created_at: ago(10) })))
    await database.run((launches) => launches.putToken(tokenRow({ hash: recent, created_at: ago(1) })))
    await database.run((launches) => launches.putToken(tokenRow({ hash: held, created_at: ago(60) })))
    await database.run((launches) =>
      launches.open(
        launchRow({ block: "block:held-1", profile: Profile.make("proj-held"), token_hash: Option.some(held) })
      )
    )
    Fs.mkdirSync(mcpDir(), { recursive: true })
    const old = new Date(Date.now() - 10 * 60_000)
    for (const name of [`${stale}.token`, `${recent}.token`, `${unread}.token`, `${held}.token`]) {
      Fs.writeFileSync(Path.join(mcpDir(), name), "t")
      if (!name.startsWith(recent)) Fs.utimesSync(Path.join(mcpDir(), name), old, old)
    }
    await newLead()
    const fresh = hashOf(await readLaunch("new-1"))
    expect((await tokens()).sort()).toEqual([held, recent, fresh].sort())
    expect(handoffs()).toEqual([`${held}.token`, `${recent}.token`, `${fresh}.token`].sort())
  })

  test("a resume replaces the token, and a close forgets it", async () => {
    await newLead()
    const old = hashOf(await asOldPane())
    expect((await launch()).code).toBe(0)
    const fresh = hashOf(await readLaunch("new-1"))
    expect(fresh).not.toBe(old)
    expect(await tokens()).toEqual([fresh])
    expect((await readLaunch("old-1")).token_hash).toEqual(Option.none())
    expect((await launch(["close", "proj-lead"])).code).toBe(0)
    expect(await tokens()).toEqual([])
    expect(handoffs()).toEqual([])
  })
})

describe("each agent's standing lines, filled in for it, in its system prompt; a resume passes them again, once", () => {
  /** What a Claude pane appends to its system prompt: the file its command line names, only its user reads. */
  const systemPrompt = (claude: Array<string>) => {
    expect(claude).not.toContain("--append-system-prompt")
    const file = claude[claude.indexOf("--append-system-prompt-file") + 1] ?? ""
    expect(Fs.statSync(file).mode & 0o777).toBe(0o600)
    return named("--append-system-prompt-file", claude)
  }
  /** The new Codex pane's developer_instructions, as Codex reads its profile. */
  const instructions = (profile = "proj-lead") => codexProfile(profile).developer_instructions

  test("a Claude worker has its lines filled in, and a one-line prompt", async () => {
    await newWorker()
    const claude = started("claude")
    const lines = systemPrompt(claude)
    expect(lines.startsWith("You are proj-fix, a Board worker on task #1234 in channel proj.")).toBe(true)
    expect(lines).toContain("`submit` it for review")
    expect(lines).not.toContain("{")
    expect(lines).toContain("the decisions are the director's.\nThe director is the one person this install works for")
    expect(claude.at(-1)).toBe("Task #1234 is yours: read it and its thread, claim it, and do it.")
  })

  test("a Claude lead gets the folder of its `check` agent, also on a resume, and a worker does not", async () => {
    const folders = (claude = started("claude")) => claude.filter((_, at) => claude[at - 1] === "--plugin-dir")
    await newLead()
    expect(folders().map((folder) => Fs.existsSync(Path.join(folder, "agents/check.md")))).toEqual([true])
    await asOldPane()
    expect((await launch()).code).toBe(0)
    expect(folders()).toHaveLength(1)
    await newWorker()
    expect(folders()).toEqual([])
  })

  test("a Codex lead has its lines as developer_instructions", async () => {
    expect((await launch(["lead", "proj-lead", "proj", "--runtime", "codex"])).code).toBe(0)
    const lines = instructions()
    expect(lines.startsWith("You are proj-lead, the lead for Board channel proj:")).toBe(true)
    expect(lines).toContain("wake=proj-lead")
    expect(lines).toMatch(/mention it as `@[a-z0-9][a-z0-9._-]*\/<its profile>`/)
    expect(lines).not.toMatch(/\{\w+\}/)
  })

  test("a resume passes the lines again, once, as they are now", async () => {
    await newWorker()
    await asOldPane()
    world.reads.set("1234", { ...task1234, pane: Option.some("block:old-1") })
    expect((await launch(["resume", "1234"])).code).toBe(0)
    const claude = started("claude")
    expect(systemPrompt(claude).startsWith("You are proj-fix")).toBe(true)
    expect(claude.at(-1)).toContain("Read your task and its thread again")
  })

  test("a Codex resume replaces the profile's instructions", async () => {
    await oldRecord()
    Fs.writeFileSync(codexFile("proj-lead"), 'developer_instructions = "old"\n')
    expect((await launch()).code).toBe(0)
    expect(instructions().startsWith("You are proj-lead")).toBe(true)
    expect(started().at(-1)).toContain("start routine")
  })

  test("a name with an ampersand is filled in as it is", async () => {
    expect((await launch(["lead", "r&d-lead", "r&d"])).code).toBe(0)
    expect(systemPrompt(started("claude")).startsWith("You are r&d-lead, the lead for Board channel r&d:")).toBe(true)
  })

  test("a resume message that starts with a dash reaches codex as its message, not as an option", async () => {
    await oldRecord()
    expect((await launch(["resume", "proj-lead", "--prompt=--yolo"])).code).toBe(0)
    expect(started().at(-1)).toBe(" --yolo")
  })

  test("a lead on Antigravity is refused before its channel is made", async () => {
    const result = await launch(["lead", "teapots-lead", "teapots", "--runtime", "antigravity"])
    expect(result.code).toBe(2)
    expect(result.err).toContain("Antigravity runs workers only")
    expect(world.board).toEqual([])
  })

  test("a system prompt given after the separator is refused", async () => {
    for (const [runtime, args] of [
      ["claude", ["--append-system-prompt", "x"]],
      ["codex", ["-c", "developer_instructions=x"]]
    ] as const) {
      const result = await launch(["lead", "proj-lead", "proj", "--runtime", runtime, "--", ...args])
      expect(result.code).toBe(2)
      expect(result.err).toContain("is refused: after -- launch.sh takes")
    }
    expect(world.rex).toEqual([])
  })
})

describe("Rex restores a Claude pane after a restart: every flag on its command line is one Rex trusts", () => {
  /** The flags of the new Claude pane's command line, before its prompt. */
  const flags = () => {
    const claude = started("claude")
    return claude.slice(0, claude.indexOf("--")).filter((word) => word.startsWith("-"))
  }

  test("a new lead's, a new worker's and a resumed agent's command lines have only trusted flags", async () => {
    expect((await launch(["lead", "proj-lead", "proj", "--model", "opus", "--", "--effort", "high"])).code).toBe(0)
    for (const flag of flags()) expect(CLAUDE_TRUSTED).toContain(flag)
    await newWorker()
    for (const flag of flags()) expect(CLAUDE_TRUSTED).toContain(flag)
    sql("DELETE FROM launches")
    await oldClaude()
    expect((await launch()).code).toBe(0)
    for (const flag of flags()) expect(CLAUDE_TRUSTED).toContain(flag)
  })

  test("launch.sh trust-rex puts the block in the init.lua Rex reads, the rest kept, and has Rex read it again each time", async () => {
    Fs.writeFileSync(rexConfig, 'rex.bind("ctrl-x", "noop")\n')
    const kept = await launch(["trust-rex"])
    expect(kept).toMatchObject({ code: 0, out: `the block is in ${rexConfig} now, and Rex read it again` })
    expect(Fs.readFileSync(rexConfig, "utf8")).toBe(`rex.bind("ctrl-x", "noop")\n\n${RexTrust.block}\n`)
    expect((await launch(["trust-rex"])).out).toBe(`the block is in ${rexConfig}, and Rex read it again`)
    expect(world.reloads).toBe(2)
    rexConfig = Path.join(root, "rex-config", "init.lua")
    expect((await launch(["trust-rex"])).code).toBe(0)
    expect(Fs.readFileSync(rexConfig, "utf8")).toBe(`${RexTrust.block}\n`)
  })

  test("launch.sh trust-rex leaves a block with no end alone, and fails when Rex does not read it again", async () => {
    const broken = `${RexTrust.block.split("\n")[0]}\nrex.bind("ctrl-x", "noop")\n`
    Fs.writeFileSync(rexConfig, broken)
    const unclosed = await launch(["trust-rex"])
    expect(unclosed.code).toBe(2)
    expect(unclosed.err).toContain("has the block's first line with no last line after it")
    expect(Fs.readFileSync(rexConfig, "utf8")).toBe(broken)
    Fs.rmSync(rexConfig)
    world.reloadFails = true
    const failed = await launch(["trust-rex"])
    expect(failed.code).toBe(2)
    expect(failed.err).toContain("rex config reload")
  })

  test("only a lead's PATH starts with the leads' rex: a worker a lead starts gets the lead's PATH without it", async () => {
    world.reads.set("1234", task1234)
    const leadPath = `${Path.join(launches, "lead-bin")}:/usr/bin:/bin`
    expect((await launch(["worker", "proj-fix", "1234"], { BOARD_PANE_PATH: leadPath })).code).toBe(0)
    expect(pane()).toContain("PATH=/usr/bin:/bin")
    expect(claudeSettings().env.PATH).toBe("/usr/bin:/bin")
    sql("DELETE FROM launches")
    expect((await launch(["lead", "proj-lead", "proj"], { BOARD_PANE_PATH: leadPath })).code).toBe(0)
    expect(claudeSettings().env.PATH).toBe(leadPath)
  })
})

describe("close on a worker", () => {
  const worker = (change: Partial<typeof Launch.cases.worker.Type> = {}) =>
    launchRow({
      block: "block:old-1",
      title: "Proj · Fix",
      cwd: root,
      argv: ["claude", "--session-id", "00000000-0000-4000-8000-000000000001", "--", "start"],
      agent_session: Option.some(SessionId.make("00000000-0000-4000-8000-000000000001")),
      opened_at: DateTime.makeUnsafe("2026-12-03T10:00:00Z"),
      env: { PATH: "/usr/bin", XDG_STATE_HOME: state, BOARD_URL: "http://board.test" },
      ...change
    })
  const taskRead: TaskRead = { ...task1234, pane: Option.some("block:old-1") }
  beforeEach(async () => {
    world.reads.set("77", taskRead)
    await putLaunch(worker())
  })
  const close = async () => {
    const result = await launch(["close", "proj-fix"], { BOARD_PROFILE: "proj-lead" })
    return { result, closed: closed().length > 0 }
  }

  test("a lead's close needs only the worker, and marks the launch closed", async () => {
    const { result, closed } = await close()
    expect(result.code).toBe(0)
    expect(closed).toBe(true)
    expect(Option.isSome((await readLaunch("old-1")).closed_at)).toBe(true)
    // A resume starts its launch's session again.
    expect((await readLaunch("old-1")).agent_session).toEqual(Option.some(CLAUDE_SESSION))
  })

  test("a close of a launch whose session was never bound says it cannot be resumed", async () => {
    sql("UPDATE launches SET agent_session = NULL, runtime = 'codex' WHERE block = 'block:old-1'")
    const { result, closed } = await close()
    expect(result.code).toBe(0)
    expect(closed).toBe(true)
    expect(result.out).toContain("no bound session to resume")
  })

  test("another state writer commits while Rex is still closing the pane", async () => {
    const waiting = Deferred.makeUnsafe<void>()
    const gone = Deferred.makeUnsafe<void>()
    world.onClose = Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(gone)))
    const pending = close()
    await Effect.runPromise(Deferred.await(waiting))
    try {
      const marked = await readLaunch("old-1")
      expect(Option.isSome(marked.closing_at)).toBe(true)
      expect(marked.closed_at).toEqual(Option.none())
      await putLaunch(leadLaunchRow({ block: "block:other-1" }))
      expect((await readLaunch("other-1")).profile).toBe(Profile.make("proj-lead"))
      expect((await close()).result.err).toContain("another close of block:old-1 is in progress")
    } finally {
      Effect.runSync(Deferred.succeed(gone, undefined))
      await pending
    }
    expect((await pending).result.code).toBe(0)
    const closed = await readLaunch("old-1")
    expect(closed.closing_at).toEqual(Option.none())
    expect(Option.isSome(closed.closed_at)).toBe(true)
  }, 15000)

  test("a retry records an already gone pane when the first close could not commit", async () => {
    const token = tokenRow({ hash: TokenHash.make("c".repeat(64)), task: BoardId.make("77") })
    await database.run((launches) => launches.putToken(token))
    await putLaunch(worker({ token_hash: Option.some(token.hash) }))
    world.reads.set("77", { ...taskRead, claimant: Option.some("proj-fix") })
    sql("CREATE TRIGGER broken BEFORE UPDATE OF closed_at ON launches BEGIN SELECT RAISE(ABORT, 'broken'); END")
    const first = await close()
    expect(first.result.code).toBe(2)
    expect(first.result.err).toContain("record the close of block:old-1")
    expect(first.closed).toBe(true)
    const partial = await readLaunch("old-1")
    expect(Option.isSome(partial.closing_at)).toBe(true)
    expect(partial.closed_at).toEqual(Option.none())
    expect(await tokens()).toEqual([token.hash])
    expect(world.releases).toEqual([])
    sql("DROP TRIGGER broken")
    expect((await close()).result.code).toBe(0)
    const closed = await readLaunch("old-1")
    expect(closed.closing_at).toEqual(Option.none())
    expect(Option.isSome(closed.closed_at)).toBe(true)
    expect(await tokens()).toEqual([])
    expect(world.releases).toEqual([["http://board.test", "77", "proj-fix"]])
    expect(world.rex.filter((call) => call === "block close block:old-1")).toHaveLength(1)
  })

  test("a pane Rex could not close stays recorded open, its token kept", async () => {
    const token = tokenRow({ hash: TokenHash.make("c".repeat(64)), task: BoardId.make("77") })
    await database.run((launches) => launches.putToken(token))
    await putLaunch(worker({ token_hash: Option.some(token.hash) }))
    world.reads.set("77", { ...taskRead, claimant: Option.some("proj-fix") })
    world.closeFails = true
    const { result, closed } = await close()
    expect(result.code).toBe(2)
    expect(result.err).toContain("could not close pane block:old-1, which stays open: rex exited 4")
    expect(closed).toBe(false)
    expect((await readLaunch("old-1")).closed_at).toEqual(Option.none())
    expect((await readLaunch("old-1")).closing_at).toEqual(Option.none())
    expect(await tokens()).toEqual([token.hash])
    expect(world.releases).toEqual([])
  })

  test("releases the closed worker's claim on its saved Board, and a retry leaves the task ready", async () => {
    world.reads.set("77", { ...taskRead, claimant: Option.some("proj-fix") })
    expect((await close()).result.code).toBe(0)
    expect(world.releases).toEqual([["http://board.test", "77", "proj-fix"]])
    expect(world.reads.get("77")?.claimant).toEqual(Option.none())
    expect((await close()).result.code).toBe(0)
    expect(world.releases).toHaveLength(1)
  })

  test("keeps a replacement pane's claim, even with the same profile", async () => {
    world.reads.set("77", { ...taskRead, claimant: Option.some("proj-fix"), pane: Option.some("block:replacement") })
    expect((await close()).result.code).toBe(0)
    expect(world.releases).toEqual([])
  })

  test("a release failure is reported if the claim still stands, and close can retry it", async () => {
    world.reads.set("77", { ...taskRead, claimant: Option.some("proj-fix") })
    world.releaseError = new ClaimError({ reason: "claim_not_held", message: "no stored claim" })
    const { result } = await close()
    expect(result.code).toBe(2)
    expect(result.err).toContain(
      "pane block:old-1 closed, but could not release proj-fix's claim on #77: no stored claim"
    )
    expect(Option.isSome((await readLaunch("old-1")).closed_at)).toBe(true)
    world.releaseError = undefined
    expect((await close()).result.code).toBe(0)
    expect(world.reads.get("77")?.claimant).toEqual(Option.none())
  })
})
