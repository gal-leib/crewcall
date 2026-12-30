/**
 * A Rex restart: a lead and a worker launched into a Rex server of the case's own that restores its
 * panes, never the run's or the live one. After a SIGTERM and a new start, the same panes run their sessions again
 * (`claude --resume <id>`) with their identity from their settings alone: a Board post starts the worker's turn, the
 * worker's board CLI writes as its profile and its MCP call carries its launch's token, and the lead has the leads'
 * rex first on its PATH.
 */
import * as Path from "node:path"
import * as RexTrust from "@orchestration/agents/RexTrust"
import { Array, Effect, Exit, FileSystem, Option, Record, Ref, Result, Schedule, Schema, Scope } from "effect"
import { ChildProcessSpawner } from "effect/process"
import {
  argOf,
  heardPost,
  listenerOf,
  mcpReplyOf,
  poll,
  replyOf,
  tokenOf,
  wakeLog,
  wakeWords,
  wokeAfter
} from "./Agents.ts"
import { Board } from "./Board.ts"
import * as Env from "./Env.ts"
import { CommandFailed, type E2eError, mismatch, unavailable, undecodable } from "./Errors.ts"
import * as Proc from "./Proc.ts"
import { type Group, proved, Recorder, type Spec } from "./Report.ts"
import { Rex, serverArgs } from "./Rex.ts"
import { printed, runOk } from "./Run.ts"
import * as StateDb from "./StateDb.ts"
import { World } from "./World.ts"

const REX = "/usr/bin/rex"
const group: Group = "Rex restart"

const Created = Schema.Struct({ session_id: Schema.String })
// A restored pane runs its shell, and its program in it: the foreground process is the program either way.
const ProcessAnswer = Schema.Struct({
  foreground: Schema.OptionFromOptionalNullOr(Schema.Struct({ pid: Schema.Finite })),
  last_exit: Schema.OptionFromOptionalNullOr(Schema.Unknown)
})
const ResumeRecords = Schema.Struct({
  records: Schema.Array(
    Schema.Struct({
      chosen: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      trusted: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      command: Schema.OptionFromOptionalNullOr(Schema.Array(Schema.String))
    })
  )
})
const SessionRow = Schema.Struct({ block: Schema.String, agent_session: Schema.OptionFromNullOr(Schema.String) })

/** The case's Rex server: where its commands reach it, and a start and a stop of it. */
interface Server {
  readonly env: Readonly<Record<string, string>>
  /** Its init.lua, empty until `launch.sh trust-rex` puts its block in. */
  readonly config: string
  readonly rex: (args: ReadonlyArray<string>) => Effect.Effect<string, E2eError>
  readonly start: Effect.Effect<void, E2eError>
  /** SIGTERM, as a host's shutdown sends it, and its exit. */
  readonly stop: Effect.Effect<void>
}

/**
 * A Rex server in `dir` that restores its panes, started with a clean environment (the suite's allowed one, the
 * agents' homes, its own location): what a restored pane has is what Rex's resume rule keeps, and nothing of the run's.
 */
const restoringServer = (dir: string, homes: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    yield* fs.makeDirectory(Path.join(dir, "rex"), { recursive: true, mode: 0o700 }).pipe(unavailable(dir))
    const config = Path.join(dir, "init.lua")
    yield* fs.writeFileString(config, "").pipe(unavailable(config))
    const location = {
      REX_SERVER: `unix://${Path.join(dir, "rex", "server.sock")}`,
      XDG_RUNTIME_DIR: dir,
      REX_CONFIG: config
    }
    const env = { ...Env.base(), ...homes, ...location }
    const state = Path.join(dir, "state")
    const log = Path.join(dir, "server.log")
    const rex = (args: ReadonlyArray<string>) =>
      runOk(REX, ["--autostart=false", ...args], { env, limit: "30 seconds" }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )
    // The scope of the server's process while it runs: closing it sends the SIGTERM.
    const running = yield* Ref.make(Option.none<Scope.Closeable>())
    const stop = Effect.flatMap(Ref.getAndSet(running, Option.none()), (scope) =>
      Option.match(scope, { onNone: () => Effect.void, onSome: (scope) => Scope.close(scope, Exit.void) })
    )
    const start = Effect.gen(function* () {
      const scope = yield* Scope.make()
      yield* Ref.set(running, Option.some(scope))
      yield* Proc.daemon(
        REX,
        serverArgs(location, state, { restore: true, logLevel: "info" }),
        // Rex saves its panes as it ends on a SIGTERM, as at a host's shutdown: time for that.
        { env: { ...env, XDG_STATE_HOME: state }, log, grace: "20 seconds" }
      ).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )
      yield* rex(["ls", "--json"]).pipe(Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 50 }))
    })
    yield* Effect.addFinalizer(() => stop)
    return { env, config, rex, start, stop } satisfies Server
  })

const decoded =
  <S extends Schema.Decoder<unknown>>(schema: S, what: string) =>
  (text: string) =>
    Schema.decodeEffect(Schema.fromJsonString(schema))(text.trim() || "{}").pipe(undecodable(`rex ${what}`))

/** The pid of the program `block` runs on `server`; none while it runs none. */
const programOf = (server: Server, block: string) =>
  server.rex(["block", "call", "-s", block, "-b", block, "process"]).pipe(
    Effect.flatMap(decoded(ProcessAnswer, "process")),
    Effect.map(({ foreground, last_exit }) =>
      Option.filter(
        Option.map(foreground, ({ pid }) => pid),
        () => Option.isNone(last_exit)
      )
    ),
    Effect.orElseSucceed(() => Option.none<number>())
  )

/** The agent in `block`: its pid, once claude runs there (launch.sh starts it through `env`, which execs it). */
const agentOf = (server: Server, block: string) =>
  poll(
    `claude running in ${block}`,
    "1 minute",
    Effect.flatMap(programOf(server, block), (pid) =>
      Option.match(pid, {
        onNone: () => Effect.succeedNone,
        onSome: (pid) =>
          Effect.map(Effect.option(Proc.argvOf(pid)), (argv) =>
            Option.filter(
              Option.map(argv, () => pid),
              () => Option.exists(Option.flatMap(argv, Array.head), (program) => Path.basename(program) === "claude")
            )
          )
      })
    )
  )

/** The launch row of `profile` the run's database has open: its pane and session. */
export const openLaunchOf = (db: string, profile: string) =>
  Effect.flatMap(
    StateDb.rows(
      db,
      SessionRow,
      "SELECT block, agent_session FROM launches WHERE profile = ? AND closed_at IS NULL",
      profile
    ),
    (rows) =>
      Option.match(
        Option.flatMap(Array.head(rows), (row) =>
          Option.map(row.agent_session, (session) => ({ block: row.block, session }))
        ),
        {
          onNone: () => mismatch(`no open launch of ${profile} with a session: ${JSON.stringify(rows)}`),
          onSome: Effect.succeed
        }
      )
  )

interface Agent {
  readonly profile: string
  readonly block: string
  readonly session: string
  readonly pid: number
  readonly token: string
}

/** One of the case's agents, as launch.sh opened it on `server` with `args`. */
const launchedOn = (server: Server, profile: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const world = yield* World
    const ran = yield* world.launchWith({ ...world.env, ...server.env }, args)
    if (ran.code !== 0)
      return yield* new CommandFailed({ command: `launch.sh ${args.join(" ")}`, code: ran.code, said: printed(ran) })
    const { block, session } = yield* openLaunchOf(world.state.db, profile)
    const pid = yield* agentOf(server, block)
    const token = yield* tokenOf({ block, pid })
    // Its first turn ended: its Stop hook ran.
    yield* listenerOf(world.state.db, profile, "3 minutes")
    return { profile, block, session, pid, token } satisfies Agent
  })

/**
 * Types `prompt` into `agent`'s pane and submits it (`rex send`, on the case's server alone), as the director would: the checks
 * after the wake are of what the restored agent can do, not of how its turn began.
 */
const typeInto = (server: Server, agent: Agent, prompt: string) =>
  Effect.asVoid(server.rex(["send", "-s", agent.block, "-b", agent.block, "--submit", prompt]))

export const restart = Effect.gen(function* () {
  const world = yield* World
  const rec = yield* Recorder
  const spec = (name: string): Spec => ({ group, name })
  const channel = `e2e${world.run}r`
  const leadProfile = `${channel}-lead`
  const workerProfile = `e2e${world.run}-rworker`
  const { env: rexEnv, claudeHome } = yield* Rex
  const homes = Record.filter(rexEnv, (_, name) => Array.contains(["CLAUDE_CONFIG_DIR", "CODEX_HOME"], name))
  const server = yield* restoringServer(Path.join(world.root, "rr"), homes)
  yield* server.start
  // As deploy.sh runs it: the block that makes the server trust a launched Claude pane's record.
  const trusted = yield* world.launchWith({ ...world.env, ...server.env }, ["trust-rex"])
  if (trusted.code !== 0)
    return yield* new CommandFailed({ command: "launch.sh trust-rex", code: trusted.code, said: printed(trusted) })

  const launched = yield* rec.check(
    spec("a lead and a worker launched into a Rex server that restores its panes"),
    Effect.gen(function* () {
      const board = yield* Board
      const session = yield* server
        .rex(["new", `e2e-launch-${world.run}-restart`, "--json", "--keep-open", "--", "sleep", "infinity"])
        .pipe(
          Effect.flatMap(decoded(Created, "new")),
          Effect.map(({ session_id }) => session_id)
        )
      const goal =
        "This lead is an automated end-to-end test of a Rex restart on throwaway tasks, not a project: do not load " +
        "any skill, do not do the start routine and do not write a state note. End your turn at once now. Later, do " +
        "exactly what each prompt says and nothing else."
      const lead = yield* launchedOn(server, leadProfile, [
        "lead",
        leadProfile,
        channel,
        "--model",
        "haiku",
        "--cwd",
        world.work,
        "--session",
        session,
        "--prompt",
        goal,
        "--",
        ...world.claudeArgs
      ])
      const task = yield* board.create(
        `E2E launch test ${world.run}, on the run's own Board. Do not claim this task and do nothing for it: end your ` +
          "turn at once, without any tool call. Later, do exactly what each prompt says and nothing else.",
        { wake: leadProfile },
        channel
      )
      const leadTask = yield* board.create(
        `E2E launch test ${world.run}: the restart case's lead's task. Nothing to do.`,
        { wake: leadProfile },
        channel
      )
      const worker = yield* launchedOn(server, workerProfile, [
        "worker",
        workerProfile,
        task,
        "--model",
        "haiku",
        "--cwd",
        world.work,
        "--session",
        session,
        "--",
        ...world.claudeArgs
      ])
      return {
        value: { lead, worker, task, leadTask },
        evidence: `${lead.block} runs ${leadProfile} (session ${lead.session}); ${worker.block} runs ${workerProfile} on #${task} (session ${worker.session})`
      }
    })
  )
  const opened = { step: "the launches", value: launched }

  yield* rec.after(
    opened,
    spec(
      "launch.sh trust-rex put its block in the server's init.lua, and Rex trusts each pane's resume record: claude --resume its session"
    ),
    ({ lead, worker }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const config = yield* fs.readFileString(server.config).pipe(unavailable(server.config))
        if (!config.includes(RexTrust.block)) return yield* mismatch(`${server.config} has no block: ${config}`)
        const said = yield* Effect.forEach([lead, worker], (agent) =>
          poll(
            `a resume record of ${agent.block}`,
            "1 minute",
            server.rex(["block", "call", "-s", agent.block, "-b", agent.block, "program_resume_records"]).pipe(
              Effect.flatMap(decoded(ResumeRecords, "program_resume_records")),
              Effect.map(({ records }) => Array.findFirst(records, (record) => record.chosen))
            )
          ).pipe(
            Effect.flatMap((record) => {
              const command = Option.getOrElse(record.command, Array.empty)
              if (!record.trusted) return mismatch(`${agent.block}'s record is not trusted: ${command.join(" ")}`)
              if (!Option.contains(argOf(command, "--resume"), agent.session))
                return mismatch(
                  `${agent.block}'s record resumes ${command.slice(0, 3).join(" ")}, not ${agent.session}`
                )
              return Effect.succeed(
                `${agent.profile}: trusted, ${command.slice(0, 3).join(" ")} (${command.length} words)`
              )
            })
          )
        )
        return proved(`${server.config} has the block; ${said.join("; ")}`)
      })
  )

  const restored = yield* rec.after(
    opened,
    spec("after a SIGTERM and a new start, the same panes run claude --resume their sessions"),
    ({ lead, worker }) =>
      Effect.gen(function* () {
        yield* server.stop
        const down = yield* Effect.result(server.rex(["ls", "--json"]))
        if (Result.isSuccess(down)) return yield* mismatch("the case's Rex server still answers after its SIGTERM")
        yield* server.start
        const agents = yield* Effect.forEach([lead, worker], (agent) =>
          Effect.gen(function* () {
            const pid = yield* agentOf(server, agent.block)
            if (pid === agent.pid) return yield* mismatch(`${agent.block} still runs pid ${pid}: no restart happened`)
            const argv = yield* Proc.argvOf(pid)
            if (!Option.contains(argOf(argv, "--resume"), agent.session))
              return yield* mismatch(`${agent.block} runs ${argv.slice(0, 3).join(" ")}, not --resume ${agent.session}`)
            // Rex restores the command alone: none of the launch's environment.
            const profile = yield* Proc.envVar(pid, "BOARD_PROFILE")
            return { ...agent, pid, inherited: profile }
          })
        )
        return {
          value: agents,
          evidence: agents
            .map(
              (agent) =>
                `${agent.block}: pid ${agent.pid}, claude --resume ${agent.session}; BOARD_PROFILE in its environment: ` +
                Option.getOrElse(agent.inherited, () => "none")
            )
            .join("; ")
        }
      })
  )
  const back = { step: "the restart", value: Option.all({ agents: restored, launched }) }

  // First, before any turn is typed into a restored pane: only the settings' SessionStart hook listens then.
  yield* rec.after(
    back,
    spec("after the restore, a Board post starts the worker's turn by itself"),
    ({ launched: { worker, task } }) =>
      Effect.gen(function* () {
        const board = yield* Board
        const fs = yield* FileSystem.FileSystem
        const after = yield* Effect.map(wakeLog(world.state.db, workerProfile), (log) =>
          Option.getOrElse(
            Option.map(Array.last(log), ({ id }) => id),
            () => 0
          )
        )
        const thread = yield* board.read(task)
        const post = yield* board
          .as(leadProfile)
          .reply(
            task,
            `@[${thread.message.by.principal}+${workerProfile}] E2E launch test ${world.run}: a wake after the restart. ` +
              "End your turn at once, without any tool call."
          )
        const row = yield* wokeAfter(world.state.db, workerProfile, after, "3 minutes")
        // A worker hears its lead's post on its task as one, or as a mention while it holds the task.
        const wakes = [
          wakeWords(task, leadProfile, Option.none()),
          wakeWords(task, leadProfile, Option.none(), "mention")
        ]
        if (!wakes.some((prefix) => row.line.startsWith(`woke: ${prefix}`))) return yield* mismatch(row.line)
        const transcript = yield* poll(
          `${worker.session}'s transcript with the wake`,
          "2 minutes",
          Effect.gen(function* () {
            const projects = Path.join(claudeHome, "projects")
            const dirs = yield* fs.readDirectory(projects).pipe(unavailable(projects))
            const files = Array.map(dirs, (dir) => Path.join(projects, dir, `${worker.session}.jsonl`))
            const found = yield* Effect.findFirst(files, (file) =>
              Effect.map(
                Effect.orElseSucceed(fs.readFileString(file), () => ""),
                (text) => heardPost(text, task, post, leadProfile)
              )
            )
            return found
          })
        )
        return proved(`#${post}: ${row.line}; ${Path.basename(transcript)} holds it`)
      })
  )

  yield* rec.after(
    back,
    spec("the restored worker's board CLI writes as its profile, and its MCP reply carries its launch's token"),
    ({ launched: { worker, task } }) =>
      Effect.gen(function* () {
        const cli = `e2e restored cli ${world.run}`
        const mcp = `e2e restored mcp ${world.run}`
        yield* typeInto(
          server,
          worker,
          `Run this command with the Bash tool: board reply ${task} "${cli}". Then call the orchestration MCP tool ` +
            `\`reply\` once with the text "${mcp}". Then end your turn. Do nothing else.`
        )
        const byCli = yield* replyOf(task, workerProfile, cli, "3 minutes")
        const byMcp = yield* mcpReplyOf(world.app, {
          task,
          profile: workerProfile,
          marker: mcp,
          token: worker.token,
          tool: "reply",
          limit: "3 minutes"
        })
        return proved(
          `#${byCli.id} by ${workerProfile} through the board CLI; #${byMcp.id} through the MCP with its launch's token`
        )
      })
  )

  yield* rec.after(
    back,
    spec("the restored lead has the leads' rex first on its PATH"),
    ({ launched: { lead, leadTask } }) =>
      Effect.gen(function* () {
        const marker = `e2e restored path ${world.run}`
        yield* typeInto(
          server,
          lead,
          `Run this command with the Bash tool: board reply ${leadTask} "${marker} rex=$(command -v rex)". Then end ` +
            "your turn. Do nothing else."
        )
        const reply = yield* replyOf(leadTask, leadProfile, marker, "3 minutes")
        const leadRex = Path.join(world.state.home, "board-launch", "lead-bin", "rex")
        if (!reply.text.includes(`rex=${leadRex}`))
          return yield* mismatch(`#${reply.id} says ${reply.text}, not rex=${leadRex}`)
        return proved(`#${reply.id} by ${leadProfile}: ${reply.text}`)
      })
  )
}).pipe(
  Effect.catch((error: E2eError) =>
    Effect.flatMap(Recorder, (rec) => rec.check({ group, name: "the case runs (its Rex server)" }, Effect.fail(error)))
  ),
  Effect.scoped
)
