/**
 * launch.sh: starts a Board lead or worker (Claude, Codex or, for a worker, Antigravity) in its own Rex tab, resumes one, or closes one
 * (packages/agents' `Launch`; scripts/README.md, "launch.sh").
 *
 *   launch.sh lead   PROFILE CHANNEL [options] [-- CLI ARGS]
 *   launch.sh worker PROFILE TASK    [options] [-- CLI ARGS]   PROFILE: <project>-<slug>, 32 characters at most
 *   launch.sh resume TASK|PROFILE    [options] [-- CLI ARGS]   starts the launch's bound session again; --model and
 *                                    CLI ARGS replace the launch's; first closes a pane still running it at rest,
 *                                    refuses one mid-turn
 *   launch.sh restart PROFILE... | --all [--dry-run]   reopens running agents at rest on the installed CLI, one at a
 *                                    time; --all: every one launched before that CLI was installed
 *   launch.sh close  TASK|PROFILE    close the pane; its session stays resumable
 *   launch.sh trust-rex              puts the block that makes Rex restore a launched Claude pane in Rex's init.lua
 *                                    and has Rex read it again (deploy.sh runs it)
 *
 * CLI ARGS go to the program, for this launch only (`-- --effort high`, `-- -c model_reasoning_effort=high`); only
 * the few a program's `takes` names are accepted. Env: BOARD_URL, BOARD_MCP_URL (the Board app's agents' endpoint),
 * BOARD_PANE_PATH (the new pane's PATH, when not this one's), BOARD_PROFILE (the lead running it for a worker), REX
 * (the rex to run), LAUNCH_PROC (the process table, for a test).
 */
import { BunServices } from "@effect/platform-bun"
import { boardCli, ReleaseClaim } from "@orchestration/agents/Claims"
import {
  decodeRequest,
  type Endpoint,
  launch,
  type LaunchBoard,
  Launched,
  LaunchError,
  nameOf,
  refuse,
  type Request,
  restartAgent,
  services,
  settings,
  type TerminalBoard
} from "@orchestration/agents/Launch"
import { toRestart } from "@orchestration/agents/Restart"
import { isEnded, processStateOf, Rex } from "@orchestration/agents/Rex"
import * as RexTrust from "@orchestration/agents/RexTrust"
import { Profile, Runtime } from "@orchestration/core/Ids"
import { State } from "@orchestration/core/State"
import { Config, Console, Effect, type FileSystem, Layer, Option, Result } from "effect"
import { Argument, CliError, Command, Flag } from "effect/cli"
import type { ChildProcessSpawner } from "effect/process"

const USAGE = 2
const LOSES =
  "Check the panes first: a restart drops text not sent, and returns to the conversation before a /clear or /new."

/** What launch.sh prints last: what it did. */
const lineOf = Launched.match({
  Lead: ({ profile, channel, pane }) => `lead ${profile} on ${channel} in ${pane}`,
  Worker: ({ profile, task, pane }) => `worker ${profile} on #${task} in ${pane}`,
  Resumed: ({ profile, pane }) => `resumed ${profile} in ${pane}`,
  Closed: ({ pane, who }) => `closed ${pane}; resume with: launch.sh resume ${nameOf(who)}`,
  ClosedForGood: ({ pane, role }) => `closed ${pane} (no bound session to resume: launch a fresh ${role} if needed)`
})

const tell = (notes: ReadonlyArray<string>) => Effect.forEach(notes, (note) => Console.error(`launch.sh: ${note}`))

/** Decodes and runs a request: what it said on the way on stderr, its last line on stdout. */
const run = (input: typeof Request.Encoded) =>
  Effect.gen(function* () {
    const request = yield* decodeRequest(input)
    const given = yield* settings
    const { launched, notes } = yield* launch(request, given)
    yield* tell(notes)
    yield* Console.log(lineOf(launched))
  })

const flag = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false))
// An empty option is one not given, as launch.sh took it.
const text = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(description),
    Flag.optional,
    Flag.map(Option.filter((value) => value !== ""))
  )
const runtime = Flag.Literals("runtime", Runtime.literals).pipe(
  Flag.withDescription("the agent's CLI (claude)"),
  Flag.withDefault("claude" as const)
)
const model = text("model", "the model; on resume, it replaces the saved one")
const session = text("session", "the full Rex session ID (the current one; on resume, the record's)")
const newAgent = {
  runtime,
  model,
  cwd: text("cwd", "the pane's folder (this one's)"),
  session,
  title: text(
    "title",
    'the tab and pane name for the director ("<Project> · Lead", or "<Project> · <the task\'s first line>")'
  )
}

const command = (cli: ReadonlyArray<string>) => {
  const profile = Argument.String("PROFILE")
  const who = Argument.String("TASK|PROFILE")
  const lead = Command.make(
    "lead",
    { profile, channel: Argument.String("CHANNEL"), goal: text("prompt", "the lead's goal"), ...newAgent },
    (options) => run({ _tag: "Lead", ...options, cli })
  ).pipe(Command.withDescription("A lead on its channel; its first turn does the orchestrator skill's start routine."))
  const worker = Command.make("worker", { profile, task: Argument.String("TASK"), ...newAgent }, (options) =>
    run({ _tag: "Worker", ...options, cli })
  ).pipe(Command.withDescription("A worker on a task, which it is told to claim; the task gets pane=."))
  const resume = Command.make(
    "resume",
    { who, model, session, prompt: text("prompt", "the message the resumed agent gets") },
    (options) => run({ _tag: "Resume", ...options, cli })
  ).pipe(Command.withDescription("Reopen an agent with its context, after closing a pane still running it at rest."))
  const restart = Command.make(
    "restart",
    {
      profiles: Argument.String("PROFILE").pipe(Argument.withSchema(Profile), Argument.variadic()),
      all: flag("all", "every running agent launched before its CLI was installed"),
      dryRun: flag("dry-run", "only list them")
    },
    Effect.fnUntraced(function* ({ profiles, all, dryRun }) {
      if (cli.length > 0 || all === profiles.length > 0)
        return yield* new CliError.ShowHelp({ commandPath: ["launch.sh", "restart"], errors: [] })
      const given = yield* settings
      const rex = yield* Rex
      const agents = yield* toRestart(profiles, given)
      if (agents.length === 0) yield* Console.log("no running agent has an older CLI")
      if (dryRun) yield* Console.log(LOSES)
      for (const [index, agent] of agents.entries()) {
        const before = yield* processStateOf(rex, agent.block)
        if (before === "shell" || isEnded(before)) {
          yield* Console.log(`skipped ${agent.profile}: it is not running in ${agent.block}`)
          continue
        }
        const result = yield* Effect.result(restartAgent(agent, given, dryRun))
        yield* tell(Result.merge(result).notes)
        if (Result.isSuccess(result)) {
          yield* Console.log(`${dryRun ? "to restart" : "restarted"} ${agent.profile}`)
          continue
        }
        const why = result.failure.sentence
        const state = yield* processStateOf(rex, agent.block)
        if (isEnded(state)) {
          // The new CLI may be why: the others keep running.
          const rest = agents.slice(index + 1).map(({ profile }) => profile)
          return yield* refuse(
            `${agent.profile} is closed and not back: ${why}. Not tried: ${rest.join(", ") || "none"}`
          )
        }
        yield* Console.log(`skipped ${agent.profile}: ${why}`)
      }
    })
  ).pipe(Command.withDescription(`Reopen running agents on the installed CLI, one at a time. ${LOSES}`))
  const close = Command.make(
    "close",
    { who },
    Effect.fnUntraced(function* (options) {
      if (cli.length > 0) return yield* new LaunchError({ message: "close takes no CLI ARGS", notes: [] })
      return yield* run({ _tag: "Close", ...options })
    })
  ).pipe(Command.withDescription("Close an agent's pane, and release its task claim; its session stays resumable."))
  const trustRex = Command.make(
    "trust-rex",
    {},
    Effect.fnUntraced(function* () {
      if (cli.length > 0) return yield* new LaunchError({ message: "trust-rex takes no CLI ARGS", notes: [] })
      const { file, changed } = yield* RexTrust.keep
      yield* Console.log(`the block is in ${file}${changed ? " now" : ""}, and Rex read it again`)
    })
  ).pipe(Command.withDescription("Make Rex restore a launched Claude pane: the block in its init.lua, read again."))
  return Command.make("launch.sh").pipe(
    Command.withDescription("Start a Board lead or worker in its own Rex tab, or resume, restart or close one."),
    Command.withSubcommands([lead, worker, resume, restart, close, trustRex])
  )
}

/**
 * The launch's services: Rex as `$REX` (which may start the server), the board CLI on PATH, and the
 * state database.
 */
export const outside = Layer.unwrap(
  Effect.gen(function* () {
    const rex = yield* Config.NonEmptyString("REX").pipe(Config.withDefault("/usr/bin/rex"))
    const cli = yield* boardCli
    return Layer.mergeAll(services({ rex, board: "board" }), State.fromConfig(), ReleaseClaim.layer(cli))
  })
)

/**
 * The CLI: runs the request and gives the exit status, 0 or 2 (launch.sh's). Its settings come from the
 * ConfigProvider (the environment), Rex, the Board and the state database from `services` (a test's stand-ins), and its output goes to
 * the Console.
 */
export const program = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  services: Layer.Layer<
    Rex | LaunchBoard | TerminalBoard | Endpoint | State | ReleaseClaim,
    Layer.Error<typeof outside>,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
  > = outside
) {
  // `-- ARGS`: what follows goes to the agent's CLI, untouched.
  const dash = args.indexOf("--")
  const [own, cli] = dash === -1 ? [args, []] : [args.slice(0, dash), args.slice(dash + 1)]
  return yield* Command.runWith(command(cli), { version: "1" })(own).pipe(
    Effect.provide(services),
    Effect.as(0),
    Effect.catchTag("LaunchError", (error) =>
      tell(error.notes).pipe(Effect.andThen(Console.error(`launch.sh: ${error.sentence}`)), Effect.as(USAGE))
    ),
    // effect/cli has said what was wrong with the command line.
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (!CliError.isCliError(error)) yield* Console.error(`launch.sh: ${error.message}`)
        return USAGE
      })
    )
  )
})

const main = (args: ReadonlyArray<string>) => {
  Effect.runPromise(program(args).pipe(Effect.provide(BunServices.layer))).then(
    (status) => process.exit(status),
    (error) => {
      process.stderr.write(`launch.sh: ${error}\n`)
      process.exit(USAGE)
    }
  )
}

if (import.meta.main) main(process.argv.slice(2))
