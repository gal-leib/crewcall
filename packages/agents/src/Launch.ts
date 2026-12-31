/**
 * Starts a Board lead or worker (Claude, Codex or Antigravity) in its own Rex tab, resumes or closes one: `scripts/launch.sh`,
 * which runs this through apps/cli's `launch.ts`, and the Board app's `launch_worker`, which calls `launchWorker`
 * directly. scripts/README.md, "launch.sh", says what each does for the director; here is how.
 *
 * Each agent runs from its program's files (`Program`): a launch writes the agent's files from it, and the
 * command line keeps only the session, model, CLI arguments and prompt. Each launch records its pane in the state
 * database (a `Launch` row), with the agent session: a Claude launch fixes it, a Codex agent's Stop hook binds it at
 * its first turn's end (`Registry.register`), and `resume` starts it again from the profile as it is now. A profile
 * has one open launch at a time: one whose pane no longer runs it is marked closed by the next, and one that runs
 * refuses it. Each launch and resume gives its agent a token for the Board app's MCP endpoint: its SHA-256 and who it
 * names (a `Token` row) before the pane opens, and the token itself in a file only this user reads. Claude's MCP
 * helper (`mcp-token.sh`) reads that file on every connect, so a pane Rex restores after a restart keeps its Board
 * tools; a Codex pane reads it into BOARD_MCP_TOKEN and removes it. It is never on Rex's command line, in a record or
 * in the database. A resume, a close and a launch whose pane did not open forget the token.
 *
 * Before a resume opens its pane it closes every other pane still running the agent at rest, and refuses one mid-turn
 * (`retire`): two copies of one session listen as one profile and answer one wake twice.
 */
import * as Crypto from "node:crypto"
import { userInfo } from "node:os"
import * as Path from "node:path"
import { type Board, Domain, Labels } from "@orchestration/core"
import { BoardId, Channel, Cursor, Profile, RexSessionId, SessionId, TokenHash } from "@orchestration/core/Ids"
import { Agent, agentOf, type LaunchEnv, Pane, Role, Runtime, tokenHash } from "@orchestration/core/LaunchRecord"
import * as Core from "@orchestration/core/Program"
import { State } from "@orchestration/core/State"
import { databaseFile } from "@orchestration/core/state/Database"
import { Launch } from "@orchestration/core/state/Launches"
import { listensIn } from "@orchestration/core/state/Listeners"
import * as StatePaths from "@orchestration/core/StatePaths"
import {
  Array,
  Config,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Record,
  Ref,
  Result,
  Schedule,
  Schema,
  SchemaIssue,
  SchemaTransformation
} from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { ChildProcessSpawner } from "effect/process"
import type { SchemaError } from "effect/Schema"
import type { SqlError } from "effect/sql"
import { atomicWriter } from "./AtomicWrite.ts"
import { live } from "./Checkout.ts"
import { ReleaseClaim } from "./Claims.ts"
import { Copy, processCopies } from "./Copies.ts"
import * as Args from "./LaunchArgs.ts"
import type { LeadBoard } from "./LeadBoard.ts"
import { LeadInputs } from "./LeadSteps.ts"
import { Begin, type Desk, type Facts, type Opening, type PaneEnv, type Places, VERSION } from "./Program.ts"
import { programs } from "./Programs.ts"
import { isBusy, isRoot, mayRun, processOf, Rex, statusRecordsOf } from "./Rex.ts"
import { type Ran, run } from "./Run.ts"
import { withCause, WorkerProfile } from "./StepInputs.ts"
import { WorkerInputs } from "./WorkerSteps.ts"

/** Why a launch stopped (the line launch.sh prints after `launch.sh: `), and what it said before. */
export class LaunchError extends Schema.TaggedError<LaunchError>()("LaunchError", {
  message: Schema.String,
  notes: Schema.Array(Schema.String),
  /** The failure underneath, when one caused it: the sentence ends with its message. */
  cause: Schema.optionalKey(Schema.Defect())
}) {
  /** The refusal's sentence: its message, then its cause's (`withCause`). */
  get sentence(): string {
    return withCause(this.message, this.cause)
  }
}

/** A launch stopped by `cause`, said as `what`. */
export const failedOn = (what: string) => (cause: unknown) => new LaunchError({ message: what, notes: [], cause })

export const refuse = (message: string) => Effect.fail(new LaunchError({ message, notes: [] }))
/** A refusal saying `message`, of the failure it is given: that failure is its cause. */
const refuseOn = (message: string) => (cause: unknown) => Effect.fail(failedOn(message)(cause))

/** A launch done, and what it said on the way. */
export interface Finished<A = Launched> {
  readonly launched: A
  readonly notes: ReadonlyArray<string>
}

const isNonEmpty = Schema.is(Schema.NonEmptyString)

const SHELL_SAFE = new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./=:,@%+")
/** `word` as a shell reads it back whole: single-quoted unless every character of it is plain. */
const shellWord = (word: string) =>
  word !== "" && word.split("").every((char) => SHELL_SAFE.has(char)) ? word : `'${word.replaceAll("'", `'\\''`)}'`

/** Who a resume or close is of: the agent a task's `pane=` label names, or the newest launch of a profile. */
export const Who = Schema.TaggedUnion({ Task: { id: BoardId }, Profile: { profile: Profile } })
export type Who = typeof Who.Type

/** The name `launch.sh resume` and `close` take a `Who` by: its task's ID or its profile. */
export const nameOf = Who.match({ Task: ({ id }) => id, Profile: ({ profile }) => profile })

/** What a launch did, for its caller to say. */
export const Launched = Schema.TaggedUnion({
  Lead: { profile: Profile, channel: Channel, pane: Pane },
  Worker: { profile: Profile, task: BoardId, pane: Pane },
  Resumed: { profile: Profile, pane: Pane },
  /** A close of a launch whose session is bound: `launch.sh resume <who>` starts the agent again. */
  Closed: { pane: Pane, who: Who },
  /** A close of a launch whose session never was (a Codex pane that ended no turn): a fresh `role` if one is needed. */
  ClosedForGood: { pane: Pane, role: Role }
})
export type Launched = typeof Launched.Type

/** `TASK|PROFILE` as launch.sh took it: a Board ID is a task, anything else a profile. */
const WhoFromText = Schema.Union([
  BoardId.pipe(
    Schema.decodeTo(
      Schema.toType(Who.cases.Task),
      SchemaTransformation.transform({ decode: (id) => Who.cases.Task.make({ id }), encode: ({ id }) => id })
    )
  ),
  Profile.pipe(
    Schema.decodeTo(
      Schema.toType(Who.cases.Profile),
      SchemaTransformation.transform({
        decode: (profile) => Who.cases.Profile.make({ profile }),
        encode: ({ profile }) => profile
      })
    )
  )
])

const Given = Schema.Option(Schema.String)

/** Arguments for the program, for this launch only. */
const Cli = Schema.Array(Schema.String)

/** How a new agent runs, as a lead's `start` gives it too. */
const Runs = {
  runtime: Runtime,
  model: Given,
  /** The tab's and pane's name for the director. */
  title: Given,
  cli: Cli
}

/** A new agent's options. */
const NewAgent = {
  ...Runs,
  /** The pane's folder: this process's when not given. */
  cwd: Given,
  /** The Rex session the tab opens in: the current one when not given. */
  session: Schema.Option(RexSessionId)
}

/** A worker on its task, as a lead's `start` launches it: a `Worker` request but where its pane opens. */
export const WorkerLaunch = Schema.Struct({ profile: WorkerProfile, task: BoardId, ...Runs })
export type WorkerLaunch = typeof WorkerLaunch.Type

/** What to do, each case's fields as given: start a lead on a channel or a worker on a task, or resume or close one. */
const Requested = Schema.TaggedUnion({
  // `newSession` labels a Rex session made for the lead, when `session` is none.
  Lead: {
    profile: Profile,
    channel: Channel,
    goal: Given,
    newSession: Schema.OptionFromOptionalKey(Schema.String),
    ...NewAgent
  },
  Worker: { ...WorkerLaunch.fields, ...NewAgent },
  Resume: {
    who: WhoFromText,
    /** It replaces the model the saved command names. */
    model: Given,
    /** The Rex session the tab opens in: the record's when not given. */
    session: Schema.Option(RexSessionId),
    /** The message the resumed agent gets. */
    prompt: Given,
    cli: Cli
  },
  Close: { who: WhoFromText }
})

/** Why a request is refused beyond its fields: a new agent's CLI argument that a launch does not take. */
const refusedOf = Requested.match({
  Lead: ({ runtime, cli }) =>
    programs[runtime].leads
      ? Args.refusedCliArg(runtime, cli)
      : Option.some(`${Core.programs[runtime].name} runs workers only`),
  Worker: ({ runtime, cli }) => Args.refusedCliArg(runtime, cli),
  Resume: () => Option.none<string>(),
  Close: () => Option.none<string>()
})

/** What to do, checked whole: start a lead on a channel or a worker on a task, or resume or close one. */
export const Request = Requested.check(Schema.makeFilter((request) => Option.getOrUndefined(refusedOf(request))))
export type Request = typeof Request.Type
export type LeadRequest = typeof Request.cases.Lead.Type
export type WorkerRequest = typeof Request.cases.Worker.Type
export type ResumeRequest = typeof Request.cases.Resume.Type
export type CloseRequest = typeof Request.cases.Close.Type
/** A request that starts a new agent. */
type NewAgentRequest = LeadRequest | WorkerRequest

const standardIssues = SchemaIssue.makeFormatterStandardSchemaV1()
/** What a value that did not decode lacks: a request's checks say it whole. */
const issuesOf = (error: Schema.SchemaError) =>
  standardIssues(error.issue)
    .issues.map(({ message }) => message)
    .join("; ")
/** A request refused: its message is the Schema issue said in full, so it carries no cause to say again. */
const refusalOf = (error: Schema.SchemaError) => new LaunchError({ message: issuesOf(error), notes: [] })

/** A request as its caller gives it, decoded once: a refusal says what is wrong with it, as launch.sh did. */
export const decodeRequest = (input: typeof Request.Encoded) =>
  Schema.decodeEffect(Request)(input).pipe(Effect.mapError(refusalOf))

/** Where a launch runs and what it gives its panes: the environment launch.sh read. */
export interface Settings {
  readonly home: string
  /** `$XDG_STATE_HOME`. */
  readonly stateHome: string
  /** Each program's own folder: its settings and sessions. */
  readonly homes: Readonly<Record<Runtime, string>>
  /** The state database's folder (core's state/Database.ts), a Codex lead's writable root. */
  readonly databaseDir: string
  /** The Board the panes work on (`BOARD_URL`). */
  readonly board: string
  /** The Board app's MCP endpoint (`BOARD_MCP_URL`). */
  readonly mcpUrl: string
  /** The new pane's PATH: `BOARD_PANE_PATH`, else this process's. */
  readonly panePath: string
  /** Who runs the launch (`BOARD_PROFILE`). */
  readonly profile: Option.Option<Profile>
  /** The pane the launch runs in (`REX_BLOCK`), which a resume never closes. */
  readonly pane: Option.Option<Pane>
  /** Who the director is on the local Board, as `board serve` names them (its `localHandle`): this machine's user, as a handle. */
  readonly user: string
  /** The folder a pane opens in when the launch names none. */
  readonly cwd: string
  /** The process table the live-copy check reads (`/proc`). */
  readonly proc: string
}

/** The live scripts/: lead.sh, the board CLI, the standing lines. */
export const SCRIPTS = Path.join(live, "scripts")

/** The settings from the environment, as launch.sh read it. */
export const settings = Config.all({
  home: Config.String("HOME"),
  stateHome: Config.option(Config.NonEmptyString("XDG_STATE_HOME")),
  homes: Config.all(
    Record.map(Core.programs, ({ home }: Core.Program) =>
      Option.match(Option.fromUndefinedOr(home.variable), {
        onNone: () => Config.succeed(Option.none<string>()),
        onSome: (variable) => Config.option(Config.NonEmptyString(variable))
      })
    )
  ),
  database: Config.option(Config.NonEmptyString("ORCH_DB")),
  board: Config.NonEmptyString("BOARD_URL").pipe(Config.withDefault("http://127.0.0.1:4100/api/board")),
  mcpUrl: Config.NonEmptyString("BOARD_MCP_URL").pipe(Config.withDefault("http://127.0.0.1:4181/mcp")),
  panePath: Config.option(Config.NonEmptyString("BOARD_PANE_PATH")),
  path: Config.String("PATH").pipe(Config.withDefault("")),
  profile: Config.option(Config.schema(Profile, "BOARD_PROFILE")),
  pane: Config.option(Config.schema(Pane, "REX_BLOCK")),
  proc: Config.NonEmptyString("LAUNCH_PROC").pipe(Config.withDefault("/proc"))
}).pipe(
  Config.map((env): Settings => {
    const stateHome = Option.getOrElse(env.stateHome, () => Path.join(env.home, ".local/state"))
    return {
      home: env.home,
      stateHome,
      homes: Record.map(env.homes, (own, runtime) =>
        Option.getOrElse(own, () => Path.join(env.home, Core.programs[runtime].home.folder))
      ),
      databaseDir: Path.dirname(
        Option.getOrElse(env.database, () => databaseFile({ XDG_STATE_HOME: stateHome, ORCH_DB: undefined }))
      ),
      board: env.board,
      mcpUrl: env.mcpUrl,
      panePath: Option.getOrElse(env.panePath, () => env.path),
      profile: env.profile,
      pane: env.pane,
      user: userInfo()
        .username.toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ""),
      cwd: process.cwd(),
      proc: env.proc
    }
  })
)

/** What a launch reads of a task. */
export interface TaskRead {
  readonly channel: Channel
  readonly text: string
  /** Waiting or held: it may be parked (Today.isParked). */
  readonly parked: boolean
  /** Its `pane=` label. */
  readonly pane: Option.Option<Pane>
  readonly claimant: Option.Option<string>
}

/** A task as a launch reads it: its channel decoded here, at the edge of the Board's string-typed thread. */
const taskReadOf = ({ message }: Domain.Thread) =>
  Schema.decodeEffect(Channel)(message.channel).pipe(
    Effect.mapError(failedOn(`#${message.id} names no channel a launch knows`)),
    Effect.map((channel): TaskRead => ({
      channel,
      text: message.text,
      parked: Option.exists(
        Option.fromNullishOr(message.task),
        (task) => Domain.isWaiting(task) || Domain.isBlocked(task)
      ),
      pane: Labels.paneOf(message.labels),
      claimant: Option.fromUndefinedOr(Domain.profileOf(message.task?.claim?.actor))
    }))
  )

/** The Board a launch works on, and who runs it there (`BOARD_PROFILE`; none: the environment's, or the director). */
export interface Where {
  readonly board: string
  readonly profile: Option.Option<Profile>
}

const decodeCursor = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ cursor: Schema.OptionFromOptionalKey(Cursor) }))
)
const cursorOf = Schema.decodeUnknownOption(Cursor)
const hashOf = Schema.decodeUnknownOption(TokenHash)
const decodeThread = Schema.decodeUnknownOption(Schema.fromJsonString(Domain.Thread))

/** Runs the board CLI `board` as the launch's profile on its Board: what it printed, or why it could not run. */
const boardAs = (board: string) =>
  Effect.map(
    ChildProcessSpawner.ChildProcessSpawner,
    (spawner) => (args: ReadonlyArray<string>, at: Where) =>
      run(spawner, board, args, {
        limit: "1 minute",
        extendEnv: true,
        env: {
          BOARD_URL: at.board,
          // The director's own agent runs launch.sh with no profile: `scripts/board` lets a launch write as them only when it says so.
          ...Option.match(at.profile, {
            onNone: () => ({ BOARD_OWNER: "1" }),
            onSome: (BOARD_PROFILE) => ({ BOARD_PROFILE })
          })
        }
      }).pipe(Effect.mapError(failedOn(`${Path.basename(board)} ${args.join(" ")} could not be run`)))
  )

/** Fails a run that exited otherwise than 0, with what it said. */
const succeeded =
  (what: string) =>
  ({ code, err }: Ran) =>
    Effect.gen(function* () {
      if (code !== 0) return yield* refuse(`board ${what} failed (${code}): ${err.trim() || "no reason given"}`)
    })

/** The Board as each launch uses it: a worker's task, and the cursor before its pane opens. */
export class LaunchBoard extends Context.Service<
  LaunchBoard,
  {
    /** The Board's cursor on a channel now; none when it gives none. */
    cursor(at: Where, channel: Channel): Effect.Effect<Option.Option<Cursor>>
    task(at: Where, id: BoardId): Effect.Effect<TaskRead, LaunchError>
    /** Labels the task `pane=<pane>`, and takes the labels `unset` names off it (a start's `later`). */
    label(at: Where, id: BoardId, pane: Pane, unset: ReadonlyArray<string>): Effect.Effect<void, LaunchError>
  }
>()("@orchestration/agents/Launch/LaunchBoard") {
  /** The board CLI `board` as the launch's profile on its Board: what launch.sh ran. */
  static readonly cli = (board: string) =>
    Layer.effect(
      LaunchBoard,
      Effect.map(boardAs(board), (ran) =>
        LaunchBoard.of({
          cursor: (at, channel) =>
            ran(["--json", "read", channel], at).pipe(
              Effect.map(({ code, out }) =>
                code === 0 ? Option.flatMap(decodeCursor(out.trim()), ({ cursor }) => cursor) : Option.none()
              ),
              Effect.orElseSucceed(() => Option.none())
            ),
          task: (at, id) =>
            ran(["--json", "read", id], at).pipe(
              Effect.tap(succeeded("read")),
              Effect.flatMap(({ out }) =>
                Option.match(decodeThread(out.trim()), {
                  onNone: () => refuse(`board read ${id} answered something other than a message`),
                  onSome: taskReadOf
                })
              )
            ),
          label: (at, id, pane, unset) =>
            ran(["label", id, `pane=${pane}`, ...unset.flatMap((label) => ["--unset", label])], at).pipe(
              Effect.flatMap(succeeded("label"))
            )
        })
      )
    )

  /** For the app's resume of a lead, which has no task: its wakes' cursor is all it reads. */
  static readonly cursorOnly = (board: Board["Service"]) =>
    LaunchBoard.of({
      cursor: () => Effect.map(Effect.option(board.head), Option.flatMap(cursorOf)),
      task: () => Effect.die("a lead has no task"),
      label: () => Effect.die("a lead has no task")
    })

  /**
   * The Board through the caller's own clients, as the app holds them for a lead starting a worker: no process per
   * call, as the lead's profile on its Board.
   */
  static readonly clients = (board: Board["Service"], lead: LeadBoard["Service"], expected: Option.Option<Pane>) => {
    return LaunchBoard.of({
      ...LaunchBoard.cursorOnly(board),
      task: (_, id) =>
        board.thread(id).pipe(Effect.mapError(failedOn(`reading #${id} failed`)), Effect.flatMap(taskReadOf)),
      label: (_, id, pane, unset) =>
        lead
          .label(id, { set: { pane }, unset, if: { pane: Option.getOrNull(expected) } })
          .pipe(Effect.mapError(failedOn(`labelling #${id} failed`)))
    })
  }
}

/** What only a launch at the terminal does on the Board: a lead's channel. */
export class TerminalBoard extends Context.Service<
  TerminalBoard,
  {
    /** Makes sure the channel is there, made by `profile` when it is new. */
    createChannel(at: Where, channel: Channel, profile: Profile): Effect.Effect<void, LaunchError>
  }
>()("@orchestration/agents/Launch/TerminalBoard") {
  /** The board CLI `board` as the launch's profile on its Board. */
  static readonly cli = (board: string) =>
    Layer.effect(
      TerminalBoard,
      Effect.map(boardAs(board), (ran) =>
        TerminalBoard.of({
          createChannel: (at, channel, profile) =>
            ran(["channels", "create", channel, "--as", profile], at).pipe(Effect.flatMap(succeeded("channels create")))
        })
      )
    )
}

/** The Board app's MCP endpoint, as a launch asks whether it is up. */
export class Endpoint extends Context.Service<
  Endpoint,
  {
    /** Whether the endpoint answers within about 5 seconds, as it does a call with no token (401). */
    up(url: string): Effect.Effect<boolean>
  }
>()("@orchestration/agents/Launch/Endpoint") {
  /** A POST with no token, up to 5 tries a second apart on no answer within a second or a transient one (a 503). */
  static readonly probe = Layer.effect(
    Endpoint,
    Effect.map(HttpClient.HttpClient, (client) => {
      const probe = client.pipe(
        HttpClient.timeout("1 second"),
        HttpClient.retryTransient({ times: 4, schedule: Schedule.spaced("1 second") })
      )
      return Endpoint.of({
        up: (url) =>
          probe.post(url).pipe(
            Effect.map(({ status }) => status === 401),
            Effect.orElseSucceed(() => false)
          )
      })
    })
  ).pipe(Layer.provide(FetchHttpClient.layer))

  /** The app's own launches: the app is the endpoint, up while it launches. */
  static readonly self = Endpoint.of({ up: () => Effect.succeed(true) })
}

/**
 * A terminal launch's Rex and Board: `rex` (which may start the server), `board` as the board CLI, and the
 * endpoint's probe.
 */
export const services = ({ rex, board }: { readonly rex: string; readonly board: string }) =>
  Layer.mergeAll(
    Rex.layerWith({ command: rex, args: [], autostart: true }),
    LaunchBoard.cli(board),
    TerminalBoard.cli(board),
    Endpoint.probe
  )

/** The MCP endpoint's tools a role is shown and its program approves by name: Mcp.ts's toolkits. */
export const toolsOf = (role: Role): ReadonlyArray<string> =>
  Object.keys({ lead: LeadInputs, worker: WorkerInputs }[role])

// Leads run with a `rex` on PATH that refuses to type into panes (Codex has no per-command deny).
const LEAD_REX = `#!/bin/sh
for a in "$@"; do case $a in send|send-key|call|write) echo "rex $a is not for leads: a worker's prompt is the director's" >&2; exit 126;; esac; done
exec /usr/bin/rex "$@"
`

/**
 * Runs `request` as launch.sh did: what it did and what it said on the way, which a refusal carries too. A lead's
 * launch is the terminal's (`TerminalBoard`).
 */
export const launch = (request: Request, env: Settings) =>
  withNotes((tell) =>
    Effect.flatMap(stepsOf(env, tell), (steps) =>
      Request.match(request, {
        Lead: steps.lead,
        Worker: (worker) => steps.worker(worker, Option.none()),
        Resume: steps.resume,
        Close: steps.close
      })
    )
  )

/** Starts a lead as `launch.sh lead` does, for a caller that provides the Board's side itself. */
export const launchLead = (request: LeadRequest, env: Settings) =>
  withNotes((tell) => Effect.flatMap(stepsOf(env, tell), (steps) => steps.lead(request)))

/**
 * Launches a worker as launch_worker does in the app: no `TerminalBoard`. A follow-up resumes the session of `follows`,
 * a finished worker's closed launch.
 */
export const launchWorker = (
  request: WorkerRequest,
  env: Settings,
  beforeOpen: Effect.Effect<void, LaunchError>,
  follows: Option.Option<RecordedWorker>
) => withNotes((tell) => Effect.flatMap(stepsOf(env, tell, beforeOpen), (steps) => steps.worker(request, follows)))

export type RecordedWorker = typeof Launch.cases.worker.Type

/** Resumes `record` itself, never one looked up again, and only when nothing runs in its pane or as its profile. */
const resumeRecorded = (
  record: Launch,
  env: Settings,
  who: Who,
  { session, prompt }: { readonly session: Option.Option<RexSessionId>; readonly prompt: Option.Option<string> }
) =>
  withNotes((tell) =>
    Effect.flatMap(stepsOf(env, tell), (steps) =>
      steps.resume(Request.cases.Resume.make({ who, model: Option.none(), session, prompt, cli: [] }), record)
    )
  )

export const resumeWorker = (record: RecordedWorker, env: Settings, session: Option.Option<RexSessionId>) =>
  resumeRecorded(record, env, Who.cases.Task.make({ id: record.task }), { session, prompt: Option.none() })

/** Restarts a running agent on the installed CLI; a `dryRun` stops after the first checks. */
export const restartAgent = (record: Launch, env: Settings, dryRun: boolean) =>
  withNotes((tell) => Effect.flatMap(stepsOf(env, tell), (steps) => steps.restart(record, dryRun)))

export type RecordedLead = typeof Launch.cases.lead.Type

/** Resumes a lead as `launch.sh resume` does, with `prompt` as its first message. */
export const resumeLead = (record: RecordedLead, env: Settings, prompt: string) =>
  resumeRecorded(record, env, Who.cases.Profile.make({ profile: record.profile }), {
    session: Option.none(),
    prompt: Option.some(prompt)
  })

/** Closes a launch's pane as `launch.sh close` does, mid-turn too. A worker's claim is left to lapse. */
export const closePaneOf = <R = never>(
  record: Launch,
  env: Settings,
  /** Asked right before the close, which is left out on false. */
  still: Effect.Effect<boolean, LaunchError, R> = Effect.succeed(true)
) =>
  withNotes((tell) =>
    Effect.flatMap(stepsOf(env, tell), (steps) =>
      Effect.flatMap(still, (yes) => (yes ? steps.closeRecorded(record) : Effect.void))
    )
  )

export const closeWorker = (record: RecordedWorker, env: Settings) =>
  withNotes((tell) => Effect.flatMap(stepsOf(env, tell), (steps) => steps.closeWorker(record)))

/** Runs a launch that says notes on the way: they go with what it did, or with its refusal. */
const withNotes = <A, R>(
  body: (tell: (note: string) => Effect.Effect<void>) => Effect.Effect<A, LaunchError, R>
): Effect.Effect<Finished<A>, LaunchError, R> =>
  Effect.gen(function* () {
    const notes = yield* Ref.make<ReadonlyArray<string>>([])
    const launched = yield* body((note) => Ref.update(notes, (told) => [...told, note])).pipe(
      Effect.catchTag("LaunchError", (error) =>
        Effect.flatMap(Ref.get(notes), (before) =>
          Effect.fail(
            new LaunchError({ message: error.message, notes: [...before, ...error.notes], cause: error.cause })
          )
        )
      )
    )
    const told = yield* Ref.get(notes)
    return { launched, notes: told }
  })

/** A pane a resume replaces, and how to find every other copy of its agent. */
interface Retiring {
  readonly own: Pane
  readonly profile: Profile
  /** The agent's session, which its copies' command lines name. */
  readonly session: SessionId
  readonly taskPane: Option.Option<Pane>
  /** Checked just before its own pane closes. */
  readonly ready: Effect.Effect<void, LaunchError>
}

/** Each kind of launch, on these settings: what it writes, opens and closes. */
const stepsOf = Effect.fnUntraced(function* (
  env: Settings,
  say: (text: string) => Effect.Effect<void>,
  beforeOpen: Effect.Effect<void, LaunchError> = Effect.void
) {
  const fs = yield* FileSystem.FileSystem
  const scan = processCopies(fs, env.proc, "launch")
  const copiesOf = (session: Option.Option<SessionId>, profile: Profile) =>
    scan(session, profile).pipe(Effect.orElseSucceed(() => []))
  const { launches, wake } = yield* State
  const rex = yield* Rex
  const board = yield* LaunchBoard
  const endpoint = yield* Endpoint
  const state = StatePaths.launchesDir(env.stateHome)
  const mcpDir = StatePaths.mcpDir(env.stateHome)
  const leadBin = Path.join(state, "lead-bin")
  const places: Places = {
    scripts: SCRIPTS,
    home: env.home,
    state,
    leadRoots: [state, mcpDir, env.databaseDir],
    homes: env.homes
  }
  const here: Where = { board: env.board, profile: env.profile }

  /** The model and CLI arguments a resumed agent runs with: the request's, else the record's. */
  const carried = Effect.fnUntraced(function* (
    request: { readonly model: Option.Option<string>; readonly cli: ReadonlyArray<string> },
    record: Launch
  ) {
    const model = Option.orElse(request.model, () => record.model)
    if (request.cli.length > 0) return { model, cli: request.cli }
    const { cli, left } = programs[record.runtime].resumable(record.cli)
    yield* Option.match(left, { onNone: () => Effect.void, onSome: say })
    return { model, cli }
  })

  const written = <A, E>(effect: Effect.Effect<A, E>, what: string) =>
    effect.pipe(Effect.catch(refuseOn(`could not write ${what}`)))
  /** A write or read of the state database, refused saying what it was. */
  const stored = <A>(effect: Effect.Effect<A, SqlError.SqlError | SchemaError>, what: string) =>
    effect.pipe(Effect.mapError(failedOn(`could not ${what} in the state database`)))
  /** The launch of a pane, when it has one. */
  const launchOf = (pane: Pane) => stored(launches.ofPane(pane), `read the launch of ${pane}`)
  /** When a file was last written, in ms; 0 when that cannot be told. */
  const mtimeOf = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() })),
      Effect.orElseSucceed(() => 0)
    )
  const writeAtomically = atomicWriter(fs)
  // Every launch writes the leads' rex afresh, as a lead may run it at that moment.
  yield* written(fs.makeDirectory(leadBin, { recursive: true }), state)
  yield* written(
    writeAtomically(Path.join(leadBin, "rex"), LEAD_REX, 0o755).pipe(
      Effect.andThen(fs.chmod(Path.join(leadBin, "rex"), 0o755))
    ),
    `the leads' rex in ${leadBin}`
  )

  /**
   * Forgets a launch's MCP token, by the hash its launch keeps: its agent's calls get 401. Its handoff file goes too
   * (a pane that never started leaves it).
   */
  const dropToken = (hash: Option.Option<TokenHash>) =>
    Option.match(hash, {
      onNone: () => Effect.void,
      onSome: (hash) =>
        Effect.all([
          launches
            .dropToken(hash)
            .pipe(Effect.catch((error) => say(`could not forget the old pane's MCP token ${hash}: ${error.message}`))),
          removeHandoff(hash)
        ]).pipe(Effect.asVoid)
    })
  const removeHandoff = (hash: TokenHash) =>
    fs.remove(Path.join(mcpDir, `${hash}.token`), { force: true }).pipe(
      // One this run cannot remove (a sandbox that does not let it write board-mcp) is said, not hidden.
      Effect.catch(() =>
        say(
          `could not remove a forgotten MCP token's file (${mcpDir}/${hash}.token): remove it from outside this sandbox`
        )
      )
    )
  /**
   * Forgets, with their handoffs, the tokens no open launch holds that were made over 5 minutes ago (a launch that
   * failed between its token and its record), and removes a handoff over 5 minutes old of a token the database does
   * not hold: run at each launch. A handoff of a token it holds stays: a pane older launch.sh opened reads it again
   * whenever its program starts (a Rex restore), and nothing could write it back.
   */
  const sweepTokens = Effect.gen(function* () {
    const now = yield* DateTime.now
    const before = DateTime.subtract(now, { minutes: 5 })
    const swept = yield* launches
      .sweepTokens(before)
      .pipe(
        Effect.catch((error) => Effect.as(say(`could not sweep the MCP tokens no launch holds: ${error.message}`), []))
      )
    yield* Effect.forEach(swept, removeHandoff, { discard: true })
    const names = yield* fs.readDirectory(mcpDir).pipe(Effect.orElseSucceed(() => []))
    const handoffs = names.filter((name) => Path.extname(name) === ".token")
    yield* Effect.forEach(
      handoffs,
      (name) => {
        const file = Path.join(mcpDir, name)
        // A name that is no hash, or a lookup that fails, keeps the file: removing a live pane's token is the worse
        // mistake.
        const held = Option.match(hashOf(Path.basename(name, ".token")), {
          onNone: () => Effect.succeed(true),
          onSome: (hash) =>
            launches.token(hash).pipe(
              Effect.map(Option.isSome),
              Effect.orElseSucceed(() => true)
            )
        })
        return Effect.gen(function* () {
          const [written, kept] = yield* Effect.all([mtimeOf(file), held])
          if (kept || written >= DateTime.toEpochMillis(before)) return
          yield* Effect.ignore(fs.remove(file, { force: true }))
        })
      },
      { discard: true }
    )
  })

  /**
   * Whether this run can write in `dir`: a pane's sandbox may not let it. One that cannot write board-mcp (a Codex lead
   * launched before board-mcp was one of its writable roots) launches its workers without a token.
   */
  const writable = (dir: string) =>
    fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fs.writeFileString(Path.join(dir, `.probe-${process.pid}`), "", { mode: 0o600 })),
      Effect.andThen(fs.remove(Path.join(dir, `.probe-${process.pid}`))),
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
  const mcpWritable = writable(mcpDir)

  /**
   * A new token for an agent's Board tools, as each launch and resume makes one, and the file its pane reads it from:
   * none, said, where this run cannot write tokens, or for a Codex agent while the endpoint does not answer.
   */
  const tokenFor = Effect.fnUntraced(function* (runtime: Runtime, role: Role) {
    const only = { lead: "the board CLI and lead.sh only", worker: "the board CLI only" }[role]
    const canWrite = yield* mcpWritable
    if (!canWrite) {
      yield* say(`cannot write ${mcpDir} (a Codex pane's sandbox?): this ${role} has ${only}`)
      return Option.none<NewToken>()
    }
    if (programs[runtime].needsTools) {
      const up = yield* endpoint.up(env.mcpUrl)
      if (!up) {
        const { name } = Core.programs[runtime]
        yield* say(`the Board app's endpoint (${env.mcpUrl}) does not answer: this ${name} ${role} has ${only}`)
        return Option.none<NewToken>()
      }
    }
    const token = Crypto.randomBytes(32).toString("base64url")
    const hash = tokenHash(token)
    return Option.some<NewToken>({ token, hash, file: Path.join(mcpDir, `${hash}.token`) })
  })

  const standingOf = (agent: Agent) =>
    fs.readFileString(Path.join(SCRIPTS, "standing", `${agent.role}.md`)).pipe(
      Effect.map((template) => Args.standingText(template, agent, env.user)),
      Effect.catch(refuseOn(`cannot read the ${agent.role}'s standing lines`))
    )

  /**
   * Refuses before anything is done when this run cannot write the agent's profile files: a Codex pane's sandbox leaves
   * `$CODEX_HOME` out of its writable roots. `elsewhere` says what does work.
   */
  const profileWritable = Effect.fnUntraced(function* (runtime: Runtime, profile: Profile, elsewhere: string) {
    const dir = programs[runtime].folder(profile, places)
    const canWrite = yield* writable(dir)
    if (!canWrite)
      return yield* refuse(`${profile}'s ${runtime} profile goes in ${dir}, which this run cannot write: ${elsewhere}`)
  })

  const desk: Desk = {
    places,
    say,
    refuse,
    write: (file, text) => written(writeAtomically(file, text, 0o600), file)
  }

  /** Makes `<clone>-worktrees` when `cwd` is a clone in `~/work`, so its first checkout is writable in that same run. */
  const prepareWorktrees = Effect.fnUntraced(function* (cwd: string) {
    const work = yield* fs.realPath(Path.join(env.home, "work")).pipe(Effect.option)
    const here = yield* fs.realPath(cwd).pipe(Effect.option)
    if (Option.isNone(work) || Option.isNone(here)) return
    if (Path.dirname(here.value) !== work.value || here.value.endsWith("-worktrees")) return
    const git = yield* fs.stat(Path.join(here.value, ".git")).pipe(Effect.option)
    if (Option.exists(git, ({ type }) => type === "Directory"))
      yield* fs.makeDirectory(`${here.value}-worktrees`, { recursive: true }).pipe(Effect.ignore)
  })

  /** Writes the agent's files as its program reads them; what its pane runs. */
  const openingOf = (
    { agent, cwd, env: paneEnv, token, model, cli, runtime }: Omit<Tab, "opening">,
    begin: Begin,
    prompt: Option.Option<string>,
    standing: string
  ) => {
    const mcp = Option.map(token, ({ file }) => ({ url: env.mcpUrl, tokenFile: file }))
    const facts: Facts = { agent, standing, tools: toolsOf(agent.role), env: paneEnv, mcp }
    return prepareWorktrees(cwd).pipe(
      Effect.andThen(programs[runtime].open(facts, { begin, model, cli, prompt }, desk))
    )
  }

  /**
   * Closes `agent`'s open launch before a new one, when its pane no longer runs it, and forgets its token: its agent no
   * longer runs. One that still runs refuses the new launch, as two copies of an agent answer each wake twice.
   */
  const closeStaleLaunch = Effect.fnUntraced(function* ({ profile }: Agent) {
    const open = yield* stored(launches.openOf(profile), `read ${profile}'s open launch`)
    if (Option.isNone(open)) return
    const { block, agent_session } = open.value
    const read = yield* processOf(rex, block).pipe(
      Effect.asSome,
      Effect.catchReason("RexError", "NotFound", () => Effect.succeedNone),
      Effect.mapError(failedOn(`Rex did not answer for pane ${block}, where ${profile} was launched; try again`))
    )
    // A pane still there whose program Rex says ended may run its agent all the same: its process says.
    const inPane = Copy.match({ InRex: ({ pane }) => pane === block, Outside: () => false })
    const running = yield* Option.match(read, {
      onNone: () => Effect.succeed(false),
      onSome: (read) =>
        Effect.gen(function* () {
          if (mayRun(read.state)) return true
          const copies = yield* copiesOf(agent_session, profile)
          return copies.some(inPane)
        })
    })
    if (running)
      return yield* refuse(`${profile} still runs in pane ${block}: close it first (launch.sh close ${profile})`)
    const forgotten = yield* stored(launches.close(block), `mark ${block}'s launch closed`)
    yield* Effect.forEach(forgotten, removeHandoff, { discard: true })
  })

  /**
   * A pane's environment. Its PATH starts with the leads' rex for a lead only: a worker a lead starts gets the lead's
   * PATH without it.
   */
  const paneEnvOf = (agent: Agent, board: string): PaneEnv => {
    const path = env.panePath
      .split(":")
      .filter((dir) => dir !== leadBin)
      .join(":")
    return {
      PATH: Agent.match(agent, { lead: () => `${leadBin}:${path}`, worker: () => path }),
      XDG_STATE_HOME: env.stateHome,
      BOARD_URL: board,
      BOARD_PROFILE: agent.profile
    }
  }

  /**
   * Before anything of the agent's is written: closes its stale launch, or refuses while it still runs, and meanwhile
   * takes the Board's cursor, before the pane opens.
   */
  const prepare = Effect.fnUntraced(function* (agent: Agent, at: string) {
    yield* sweepTokens
    const [, cursor] = yield* Effect.all(
      [closeStaleLaunch(agent), board.cursor({ board: at, profile: env.profile }, agent.channel)],
      { concurrency: 2 }
    )
    return cursor
  })

  /** Opens the tab, names it and records it; its pane. */
  const openTab = Effect.fnUntraced(function* (tab: Tab) {
    const { agent, token, cursor } = tab
    const { profile } = agent
    const hash = Option.map(token, ({ hash }) => hash)
    // Each failure after the token is written takes it away again.
    /** Forgets the token and refuses saying `message`: what failed is its cause. */
    const undo = (message: string) => (cause: unknown) => dropToken(hash).pipe(Effect.andThen(refuseOn(message)(cause)))
    const { argv, wrap } = tab.opening
    const paneEnv: typeof LaunchEnv.Type = { ...tab.env, ...tab.opening.env }
    yield* Option.match(token, {
      onNone: () => Effect.void,
      onSome: (token) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(token.file, token.token, { mode: 0o600 })
          const created_at = yield* DateTime.now
          yield* launches.putToken({
            ...agent,
            hash: token.hash,
            cwd: tab.cwd,
            path: tab.env.PATH,
            board: tab.env.BOARD_URL,
            rex_session: Option.none(),
            created_at
          })
        }).pipe(Effect.catch(undo(`could not write the launch's token in ${mcpDir} and the state database`)))
    })
    yield* beforeOpen.pipe(Effect.tapError(() => dropToken(hash)))
    const { pane, session } = yield* rex
      .open({
        session: tab.session,
        newSession: tab.newSession,
        title: tab.title,
        cwd: tab.cwd,
        argv: ["env", ...Object.entries(paneEnv).map(([name, value]) => `${name}=${value}`), ...wrap, ...argv]
      })
      .pipe(Effect.catch(undo("Rex did not start the pane")))
    // From here a failure closes the pane too: one the database does not name would run an agent nothing wakes.
    const undoOpen = (message: string) => (cause: unknown) =>
      rex.close(pane).pipe(Effect.ignore, Effect.andThen(undo(message)(cause)))
    // The lead's Rex session, where launch_worker opens its workers' panes.
    yield* Option.match(hash, {
      onNone: () => Effect.void,
      onSome: (hash) =>
        launches.tokenSession(hash, session).pipe(Effect.catch(undoOpen("could not write the launch's Rex session")))
    })
    const opened_at = yield* DateTime.now
    const opened = {
      block: pane,
      runtime: tab.runtime,
      rex_session: Option.some(session),
      agent_session: tab.agentSession,
      title: tab.title,
      cwd: tab.cwd,
      argv,
      env: paneEnv,
      cursor,
      token_hash: hash,
      resume: Option.none(),
      opened_at,
      model: tab.model,
      cli: tab.cli,
      profile_version: Option.some(VERSION),
      closing_at: Option.none(),
      closed_at: Option.none()
    }
    const launch = Agent.match(agent, {
      lead: (lead) => Launch.cases.lead.make({ ...lead, ...opened }),
      worker: (worker) => Launch.cases.worker.make({ ...worker, ...opened })
    })
    yield* launches.open(launch).pipe(
      Effect.catchTag("ProfileOpen", (open) =>
        undoOpen(`${profile} was launched in pane ${open.block} meanwhile: pane ${pane} is closed again`)(open)
      ),
      Effect.catch(undoOpen("could not record the launch in the state database"))
    )
    return pane
  })

  /** A new agent's pane: its files and command line from its runtime's profile, opened. */
  const start = Effect.fnUntraced(function* (
    request: NewAgentRequest,
    agent: Agent,
    first: { readonly prompt: string; readonly title: () => string },
    follows: Option.Option<RecordedWorker> = Option.none()
  ) {
    const { runtime } = request
    yield* profileWritable(
      runtime,
      agent.profile,
      "start it with launch_worker, which the Board app runs outside this sandbox"
    )
    const standing = yield* standingOf(agent)
    const cursor = yield* prepare(agent, env.board)
    const token = yield* tokenFor(runtime, agent.role)
    // A follow-up goes on in its earlier launch's session and folder. All else is this launch's, as for a new agent.
    const runs = Option.match(
      Option.flatMap(follows, (prior) => Option.map(prior.agent_session, (session) => ({ prior, session }))),
      {
        onSome: ({ prior, session }) => ({
          agentSession: Option.some(session),
          begin: Begin.cases.Resume.make({ session }),
          cwd: prior.cwd
        }),
        onNone: () => {
          const agentSession = programs[runtime].fixesSession
            ? Option.some(SessionId.make(Crypto.randomUUID()))
            : Option.none<SessionId>()
          return {
            agentSession,
            begin: Begin.cases.New.make({ session: agentSession }),
            cwd: Option.getOrElse(request.cwd, () => env.cwd)
          }
        }
      }
    )
    const tab = {
      agent,
      title: Option.getOrElse(request.title, first.title),
      runtime,
      cwd: runs.cwd,
      session: request.session,
      newSession: "newSession" in request ? request.newSession : Option.none(),
      env: paneEnvOf(agent, env.board),
      token,
      cursor,
      agentSession: runs.agentSession,
      model: request.model,
      cli: request.cli
    }
    const opening = yield* openingOf(tab, runs.begin, Option.some(first.prompt), standing)
    return yield* openTab({ ...tab, opening })
  })

  /** The launch a resume or close is of: the pane `who`'s task is labelled with, or the newest of the profile `who`. */
  const findLaunch = Effect.fnUntraced(function* (who: Who) {
    const name = nameOf(who)
    const { taskPane, launch } = yield* Who.match(who, {
      Task: ({ id }) =>
        Effect.flatMap(board.task(here, id), ({ pane }) =>
          Effect.map(Option.match(pane, { onNone: () => Effect.succeedNone, onSome: launchOf }), (launch) => ({
            taskPane: pane,
            launch
          }))
        ),
      Profile: ({ profile }) =>
        Effect.map(stored(launches.newestOf(profile), `read ${profile}'s launches`), (launch) => ({
          taskPane: Option.none<Pane>(),
          launch
        }))
    })
    return yield* Option.match(launch, {
      onNone: () => refuse(`no launch record for ${name}`),
      onSome: (launch) => Effect.succeed({ who: name, launch, taskPane })
    })
  })

  /**
   * Closes a pane on purpose: its launch says so, and the watcher alerts nothing on its task until a resume. A pane
   * Rex does not find is closed already; one Rex could not close stops the close, its token kept.
   */
  const closePane = Effect.fnUntraced(function* (pane: Pane) {
    const closeInRex = (mark: Option.Option<DateTime.Utc>) =>
      rex.close(pane).pipe(
        Effect.catchReason("RexError", "NotFound", () => Effect.void),
        Effect.tapError(() =>
          Option.match(mark, {
            onNone: () => Effect.void,
            onSome: (at) =>
              launches
                .cancelClose(pane, at)
                .pipe(Effect.catch((error) => say(`could not clear the close mark for ${pane}: ${error.message}`)))
          })
        ),
        Effect.mapError(failedOn(`could not close pane ${pane}, which stays open`))
      )
    yield* launches.beginClose(pane).pipe(
      Effect.flatMap(closeInRex),
      Effect.catchTag("CloseInProgress", (cause) =>
        rex.sessionOf(pane).pipe(
          Effect.flatMap(() => refuse(cause.message)),
          Effect.catchReason("RexError", "NotFound", () => Effect.void),
          Effect.catchTag("RexError", refuseOn(`could not check whether ${pane} closed`))
        )
      ),
      Effect.catchTag(["SqlError", "SchemaError"], refuseOn(`could not mark ${pane} as closing`))
    )
    yield* stored(launches.close(pane), `record the close of ${pane}`)
  })

  /** Only the closed worker's claim on its task. A retry can find the claim has already ended. */
  const release = Effect.fnUntraced(function* ({ block, env: saved, profile, task }: typeof Launch.cases.worker.Type) {
    const claims = yield* ReleaseClaim
    const url = Option.getOrElse(Option.fromUndefinedOr(saved.BOARD_URL), () => env.board)
    const at: Where = { board: url, profile: Option.some(profile) }
    const failed = refuseOn(`pane ${block} closed, but could not release ${profile}'s claim on #${task}`)
    const stillClaimed = board
      .task(at, task)
      .pipe(
        Effect.map(
          ({ claimant, pane }) =>
            Option.exists(claimant, (holder) => holder === profile.toLowerCase()) &&
            !Option.exists(pane, (current) => current !== block)
        )
      )
    const held = yield* stillClaimed.pipe(Effect.catch(failed))
    if (!held) return
    const released = yield* Effect.result(claims.release({ board: url, task, profile }))
    if (Result.isSuccess(released)) return
    const remains = yield* stillClaimed.pipe(Effect.orElseSucceed(() => true))
    if (remains) return yield* failed(released.failure)
  })

  /**
   * Closes each pane still running the agent, every one at rest, or refuses naming one that is not: the record's
   * pane, the task's pane when it is this profile's, and every pane whose claude or codex process names the session
   * or runs as the profile (a pane rexurrect restored after a Rex restart is named by no launch). The launch keeps
   * its bound session, so a new pane that fails to open can be resumed again.
   */
  const retire = Effect.fnUntraced(function* (agent: Retiring, crashedOnly: boolean) {
    const copies = yield* copiesOf(Option.some(agent.session), agent.profile)
    if (crashedOnly && copies.length > 0) return yield* refuse(`${agent.profile} still has a running process`)
    const inRex = copies.flatMap(Copy.match({ InRex: ({ pane }) => [pane], Outside: () => [] }))
    const outside = copies.flatMap(Copy.match({ InRex: () => [], Outside: ({ pid }) => [pid] })).sort()
    const panes = [...new Set([agent.own, ...Option.toArray(agent.taskPane), ...inRex])].sort()
    // Every pane first, so a refusal closes none.
    const open: Array<Pane> = []
    for (const pane of panes) {
      const state = yield* processOf(rex, pane).pipe(
        Effect.map((read) => read.state),
        Effect.catchReason("RexError", "NotFound", () => Effect.succeed("absent" as const)),
        Effect.mapError(failedOn(`Rex did not answer for pane ${pane}; resume again once it does`))
      )
      if (!mayRun(state)) continue
      if (crashedOnly)
        return yield* refuse(
          state === "shell"
            ? `${pane} is at a shell. Check its tab. Close it once you confirm that no agent or other work runs in it, then resume`
            : `${pane} is still running. Check its tab: only a crashed agent is resumed`
        )
      if (Option.exists(env.pane, (own) => own === pane))
        return yield* refuse(
          `pane ${pane}, where this launch.sh runs, runs ${agent.profile}: resume it from another pane`
        )
      yield* atRest(pane, agent.profile)
      open.push(pane)
    }
    const [pid] = outside
    if (pid !== undefined)
      return yield* refuse(`process ${pid} runs ${agent.profile} outside Rex: stop it, then resume`)
    for (const pane of open) {
      yield* atRest(pane, agent.profile) // again: a wake may have started a turn since
      if (pane === agent.own) yield* agent.ready
      yield* rex
        .close(pane)
        .pipe(Effect.catch(refuseOn(`could not close pane ${pane}, which still runs ${agent.profile}`)))
      // Another launch's pane: its token goes too (the record's once the new pane is open).
      if (pane !== agent.own) {
        const launch = yield* launchOf(pane)
        yield* dropToken(Option.flatMap(launch, ({ token_hash }) => token_hash))
      }
      yield* say(`closed pane ${pane}, which still ran ${agent.profile}`)
    }
  })

  /** Whether the launch's Stop hook listens for its wakes in `pane` now, in the launch's conversation. */
  const isListening = Effect.fnUntraced(function* (pane: Pane, { profile, agent_session }: Launch) {
    const listener = yield* stored(wake.listener(profile), `read ${profile}'s listener`)
    return Option.exists(Option.product(listener, agent_session), ([row, session]) => listensIn(row, pane, session))
  })
  /** Refuses an agent not listening: its wake may have just come, and restarted with no message it would miss it. */
  const waits = Effect.fnUntraced(function* (pane: Pane, launch: Launch) {
    const listening = yield* isListening(pane, launch)
    if (!listening) return yield* refuse(`not listening for wakes: launch.sh resume ${launch.profile} restarts it`)
  })
  /** Whether it shows `working` while it waits for a wake: its Stop hook blocks. */
  const waitsWorking = ({ runtime, role }: Launch) => programs[runtime].waitsInTurn.includes(role)

  /** Refuses unless the pane's root status says its turn is over, or it waits for a wake. */
  const atRest = (pane: Pane, profile: Profile) => {
    const busy = (status: string) =>
      refuse(`pane ${pane} still runs ${profile} and is ${status}: let its turn end, or close it, then resume`)
    return statusRecordsOf(rex, pane).pipe(
      Effect.matchEffect({
        onFailure: () => busy("unanswered by Rex"),
        onSuccess: (records) =>
          Option.match(Array.findFirst(records, isRoot), {
            onNone: () => busy("reporting no status"),
            onSome: ({ state }) =>
              Effect.gen(function* () {
                if (!isBusy(state)) return
                const launch = yield* launchOf(pane)
                if (state === "working" && Option.isSome(launch) && waitsWorking(launch.value)) {
                  const listening = yield* isListening(pane, launch.value)
                  if (listening) return
                }
                return yield* busy(state)
              })
          })
      })
    )
  }

  const lead = Effect.fnUntraced(function* (request: LeadRequest) {
    const terminal = yield* TerminalBoard
    yield* terminal.createChannel(here, request.channel, request.profile)
    const pane = yield* start(
      request,
      Agent.cases.lead.make({ role: "lead", profile: request.profile, channel: request.channel }),
      {
        prompt: Args.leadPrompt(request.runtime, env.home, request.goal),
        title: () => `${Args.projectOf(request.channel)} · Lead`
      }
    )
    return Launched.cases.Lead.make({ profile: request.profile, channel: request.channel, pane })
  })

  const worker = Effect.fnUntraced(function* (request: WorkerRequest, follows: Option.Option<RecordedWorker>) {
    // launch_worker's request is made, not decoded: its CLI arguments are checked here, as a decode checks them.
    yield* Option.match(refusedOf(request), { onNone: () => Effect.void, onSome: refuse })
    const task = yield* board.task(here, request.task)
    const pane = yield* start(
      request,
      Agent.cases.worker.make({
        role: "worker",
        profile: request.profile,
        channel: task.channel,
        task: request.task
      }),
      {
        prompt: Option.match(follows, {
          onNone: () => Args.workerPrompt(request.task),
          onSome: (prior) => Args.followUpPrompt(prior.task, request.task)
        }),
        title: () => Args.workerTitle(task.channel, task.text)
      },
      follows
    )
    // A ready task it starts is no longer later work, as after launch_worker; one that may be parked stays later
    // until launch_worker releases it, so the director's Start it still clears its needs.
    yield* board.label(here, request.task, pane, task.parked ? [] : ["later"])
    return Launched.cases.Worker.make({ profile: request.profile, task: request.task, pane })
  })

  const resume = Effect.fnUntraced(function* (request: ResumeRequest, checked?: Launch, restarting = false) {
    // The caller already verified this launch.
    const pinned = Option.fromUndefinedOr(checked)
    const { launch: record, taskPane } = yield* Option.match(pinned, {
      onNone: () => findLaunch(request.who),
      onSome: (launch) => Effect.succeed({ launch, taskPane: Option.some(launch.block) })
    })
    const { block: old, profile, runtime } = record
    const agent = agentOf(record)
    yield* Option.match(Args.refusedCliArg(runtime, request.cli), { onNone: () => Effect.void, onSome: refuse })
    // None for a Codex pane that ended no turn, or one closed before sessions were bound (its close saved the
    // command older code resumed it with).
    if (Option.isNone(record.agent_session))
      return yield* refuse(
        `pane ${old} has no bound session: start ${agent.profile} again with launch.sh ${agent.role}` +
          Option.match(record.resume, {
            onNone: () => "",
            onSome: (saved) => `, or run its saved ${saved.map(shellWord).join(" ")}`
          })
      )
    const session = record.agent_session.value
    const { model, cli } = yield* carried(request, record)
    // What can fail is tried before the running agent is retired: a resume that cannot start it again leaves it be.
    yield* profileWritable(
      runtime,
      profile,
      `resume it with launch.sh resume ${nameOf(request.who)} from the director's terminal or a Claude lead`
    )
    const standing = yield* standingOf(agent)
    const at: Where = { board: record.env.BOARD_URL ?? env.board, profile: env.profile }

    // The task's pane: the one `who` named, else a worker's task's now. Another profile's pane on it is not this agent.
    const paneOfTask = yield* Option.match(taskPane, {
      onSome: Effect.succeedSome,
      onNone: () =>
        Launch.match(record, {
          lead: () => Effect.succeedNone,
          worker: ({ task }) =>
            board.task(at, task).pipe(
              Effect.map(({ pane }) => pane),
              Effect.orElseSucceed(() => Option.none<Pane>())
            )
        })
    })
    const ofAgent = yield* Option.match(paneOfTask, {
      onNone: () => Effect.succeedNone,
      onSome: (pane) =>
        Effect.gen(function* () {
          if (pane === old) return Option.some(pane)
          const other = yield* launchOf(pane)
          return Option.as(
            Option.filter(other, (other) => other.profile === profile),
            pane
          )
        })
    })
    if (restarting && Launch.guards.worker(record) && Option.isNone(ofAgent))
      return yield* refuse("its task names another pane, or the Board did not answer")
    const ready = restarting ? waits(old, record) : Effect.void
    yield* retire({ own: old, profile, session, taskPane: ofAgent, ready }, Option.isSome(pinned))

    // Claude sends a conversation's first system prompt again on resume, until it compacts: new standing lines reach a
    // resumed Claude agent from then on.
    const cursor = yield* prepare(agent, at.board)
    const token = yield* tokenFor(runtime, agent.role)
    const tab = {
      agent,
      // A launch given an empty title names its tab after the agent.
      title: isNonEmpty(record.title) ? record.title : agent.profile,
      runtime,
      cwd: record.cwd,
      session: Option.orElse(request.session, () => record.rex_session),
      newSession: Option.none(),
      env: paneEnvOf(agent, at.board),
      token,
      cursor,
      agentSession: Option.some(session),
      model,
      cli
    }
    const message = restarting
      ? programs[runtime].restarted
      : Option.orElseSome(request.prompt, () => Args.resumedPrompt(agent.role))
    const opening = yield* openingOf(tab, Begin.cases.Resume.make({ session }), message, standing)
    const pane = yield* openTab({ ...tab, opening })
    yield* dropToken(record.token_hash) // the old pane's token, once its replacement is open: a resume makes its own
    yield* Launch.match(record, {
      lead: () => Effect.void,
      worker: ({ task }) => board.label(at, task, pane, [])
    })
    return Launched.cases.Resumed.make({ profile, pane })
  })

  /** Resumes an agent that waits for a wake, with no work for it, and waits until it listens again. */
  const restart = Effect.fnUntraced(function* (record: Launch, dryRun: boolean) {
    const { block, cwd, profile } = record
    const rexSilent = failedOn(`Rex did not answer for ${block}`)
    yield* atRest(block, profile)
    const records = yield* statusRecordsOf(rex, block).pipe(Effect.mapError(rexSilent))
    if (records.some((each) => !isRoot(each) && isBusy(each.state))) return yield* refuse("its subagents still work")
    yield* waits(block, record)
    const there = yield* fs.exists(cwd).pipe(Effect.orElseSucceed(() => false))
    if (!there) return yield* refuse(`its folder ${cwd} is gone`)
    if (dryRun) return
    // Where its tab is now: the director may have moved it since the launch.
    const session = yield* rex.sessionOf(block).pipe(Effect.mapError(rexSilent), Effect.asSome)
    const who = Who.cases.Profile.make({ profile })
    const request = Request.cases.Resume.make({ who, model: Option.none(), session, prompt: Option.none(), cli: [] })
    const resumed = yield* resume(request, undefined, true)
    const late = refuse(`it does not listen 2 minutes after it reopened: see what ${resumed.pane} shows`)
    yield* isListening(resumed.pane, record).pipe(
      Effect.repeat({ until: (listening) => listening, schedule: Schedule.spaced("500 millis") }),
      Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => late })
    )
  })

  /** Closes a recorded pane and forgets its token. */
  const closeRecorded = Effect.fnUntraced(function* ({ block, token_hash }: Launch) {
    yield* closePane(block)
    yield* dropToken(token_hash)
  })

  const close = Effect.fnUntraced(function* (request: CloseRequest) {
    const { launch: record } = yield* findLaunch(request.who)
    const pane = record.block
    yield* closeRecorded(record)
    if (Launch.guards.worker(record)) yield* release(record)
    return Option.match(record.agent_session, {
      onNone: () => Launched.cases.ClosedForGood.make({ pane, role: record.role }),
      onSome: () => Launched.cases.Closed.make({ pane, who: request.who })
    })
  })

  const closeWorker = Effect.fnUntraced(function* (record: RecordedWorker) {
    const pane = record.block
    const who = Who.cases.Task.make({ id: record.task })
    if (Option.isSome(record.closed_at)) return Launched.cases.Closed.make({ pane, who })
    yield* processOf(rex, pane).pipe(
      Effect.flatMap(({ state }) => {
        if (mayRun(state)) return atRest(pane, record.profile)
        return Effect.void
      }),
      Effect.catchReason("RexError", "NotFound", () => Effect.void),
      Effect.mapError(failedOn(`cannot verify that ${pane} is at rest`))
    )
    yield* closeRecorded(record)
    return Launched.cases.Closed.make({ pane, who })
  })

  return { lead, worker, resume, restart, close, closeRecorded, closeWorker }
})

/** What a new pane is: its tab, its agent and where it works. */
interface Tab {
  readonly agent: Agent
  readonly title: string
  readonly runtime: Runtime
  readonly cwd: string
  /** The Rex session to open it in; Rex's current one when none. */
  readonly session: Option.Option<RexSessionId>
  readonly newSession: Option.Option<string>
  readonly env: PaneEnv
  readonly opening: Opening
  /** The agent's token for its Board tools; none: it has the board CLI only. */
  readonly token: Option.Option<NewToken>
  /** The Board's cursor before the pane opens. */
  readonly cursor: Option.Option<Cursor>
  /** None for a new Codex agent: its Stop hook binds its session. */
  readonly agentSession: Option.Option<SessionId>
  readonly model: Option.Option<string>
  /** The launch's own CLI arguments. */
  readonly cli: ReadonlyArray<string>
}

interface NewToken {
  readonly token: string
  readonly hash: TokenHash
  readonly file: string
}
