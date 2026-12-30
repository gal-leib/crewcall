/**
 * What the checks watch an agent by: the pane launch.sh opened for a profile, the agent's process in it (its MCP
 * token is in its environment, launch.sh's settings in its arguments), its replies on the Board, the tool calls the
 * shadow app's tap saw, its listener in the state database and the wakes it logged, and its session's transcript.
 */
import * as Path from "node:path"
import { filesIn, Pane as AgyPane } from "@orchestration/agents/programs/antigravity"
import type { Message } from "@orchestration/core/Domain"
import { programs } from "@orchestration/core/Program"
import { Array, Duration, Effect, FileSystem, Option, Ref, Schedule, Schema } from "effect"
import { Board, repliesBy } from "./Board.ts"
import { type E2eError, Mismatch, NotYet, TimedOut, unavailable } from "./Errors.ts"
import * as Proc from "./Proc.ts"
import { Rex } from "./Rex.ts"
import { called, type ShadowApp } from "./ShadowApp.ts"
import * as StateDb from "./StateDb.ts"

const isNotYet = Schema.is(NotYet)

/**
 * Tries `attempt` each second while it gives none, for at most `limit`; past it, `TimedOut` with what the last
 * attempt said. Any other failure ends the wait at once.
 */
export const poll = <A, R>(
  what: string,
  limit: Duration.Input,
  attempt: Effect.Effect<Option.Option<A>, E2eError, R>
) =>
  Effect.flatMap(Ref.make("nothing yet"), (last) =>
    attempt.pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new NotYet({ message: what })),
          onSome: Effect.succeed
        })
      ),
      Effect.tapError((error) => Ref.set(last, error.message)),
      Effect.retry({ schedule: Schedule.spaced("1 second"), while: isNotYet }),
      Effect.timeoutOrElse({
        duration: limit,
        orElse: () =>
          Effect.flatMap(Ref.get(last), (said) =>
            Effect.fail(new TimedOut({ what, limit: Duration.format(Duration.fromInputUnsafe(limit)), last: said }))
          )
      })
    )
  )

/** A wait on the agent in `block` that ran out also says what its pane shows: a transcript has nothing of a stuck start. */
export const orScreen =
  (block: string) =>
  <A, R>(wait: Effect.Effect<A, E2eError, R>) =>
    Effect.catchTag(wait, "TimedOut", (error) =>
      Effect.flatMap(Rex, (rex) => rex.screen(block, 40)).pipe(
        Effect.catch((unread) => Effect.succeed(`(not read: ${unread.message})`)),
        Effect.flatMap((shown) =>
          Effect.fail(
            new TimedOut({ what: error.what, limit: error.limit, last: `${error.last}; its pane shows:\n${shown}` })
          )
        )
      )
    )

/** An agent launch.sh started: the pane, and the agent's process in it. */
export interface Pane {
  readonly block: string
  readonly pid: number
}

const AGENTS = new Set<string>(Object.values(programs).map(({ command }) => command))

/** Whether `pid` is an agent (claude, codex, or the program of an Antigravity worker's pane) with arguments. */
const isAgent = (pid: number) =>
  Effect.map(Effect.option(Proc.argvOf(pid)), (argv) =>
    Option.exists(
      argv,
      (args) => args.length > 1 && Option.exists(Array.head(args), (program) => AGENTS.has(Path.basename(program)))
    )
  )

/** The agent in the process tree under the pids of `level`, nearest first: launch.sh may start it by a wrapper. */
const agentUnder = (
  level: ReadonlyArray<number>
): Effect.Effect<Option.Option<number>, never, FileSystem.FileSystem> =>
  level.length === 0
    ? Effect.succeedNone
    : Effect.findFirst(level, isAgent).pipe(
        Effect.filterOrElse(Option.isSome, () =>
          Effect.flatMap(Effect.forEach(level, Proc.childrenOf), (children) => agentUnder(Array.flatten(children)))
        )
      )

/** The agent `block` runs, once it runs one. */
export const agentIn = (block: string) =>
  Effect.flatMap(Rex, (rex) =>
    Effect.flatMap(rex.program(block), (program) =>
      Option.match(program, { onNone: () => Effect.succeedNone, onSome: (pid) => agentUnder([pid]) })
    )
  )

/** Whether the agent `pid` runs as `profile`. */
const runsAs = (pid: number, profile: string) => Effect.map(Proc.envVar(pid, "BOARD_PROFILE"), Option.contains(profile))

/** A pane of `session`, not among `before`, that runs an agent as `profile`: what a launch opened, within a minute. */
export const newPane = (profile: string, session: string, before: ReadonlyArray<string>) =>
  poll(
    `a pane running ${profile}`,
    "1 minute",
    Effect.gen(function* () {
      const rex = yield* Rex
      const fresh = Array.difference(yield* rex.blocks(session), before)
      const agents = yield* Effect.forEach(fresh, (block) =>
        Effect.map(
          agentIn(block),
          Option.map((pid): Pane => ({ block, pid }))
        )
      )
      return yield* Effect.findFirst(Array.getSomes(agents), (pane) => runsAs(pane.pid, profile))
    })
  )

/** What a Claude agent's `--settings` file says of its token: the file its MCP helper reads it from. */
const TokenFile = Schema.fromJsonString(Schema.Struct({ env: Schema.Struct({ BOARD_MCP_TOKEN_FILE: Schema.String }) }))

/** The folder of an Antigravity worker's files, the first argument of its pane's program. */
export const agyFolder = (argv: ReadonlyArray<string>) =>
  Option.flatMap(
    Array.findFirstIndex(argv, (arg) => Path.basename(arg) === "AgyRunner.ts"),
    (at) => Array.get(argv, at + 1)
  )

/**
 * The MCP token the agent was started with: in its environment where the pane's wrapper read it there (a Codex
 * agent's), else in the file its `--settings` (Claude) or its pane's file (Antigravity) name.
 */
export const tokenOf = (pane: Pane) =>
  Effect.gen(function* () {
    const fromEnv = yield* Proc.envVar(pane.pid, "BOARD_MCP_TOKEN")
    if (Option.isSome(fromEnv)) return fromEnv.value
    const fs = yield* FileSystem.FileSystem
    const argv = yield* Proc.argvOf(pane.pid)
    const folder = agyFolder(argv)
    if (Option.isSome(folder)) {
      const text = yield* fs.readFileString(filesIn(folder.value).pane)
      const { tokenFile } = yield* Schema.decodeEffect(AgyPane)(text)
      return (yield* fs.readFileString(tokenFile)).trim()
    }
    const settings = yield* Effect.fromOption(argOf(argv, "--settings"))
    const { env } = yield* Effect.flatMap(fs.readFileString(settings), Schema.decodeEffect(TokenFile))
    return (yield* fs.readFileString(env.BOARD_MCP_TOKEN_FILE)).trim()
  }).pipe(
    Effect.mapError(
      () =>
        new Mismatch({ message: `the agent ${pane.pid} has no BOARD_MCP_TOKEN, nor a token file its settings name` })
    )
  )

/** The reply of `profile` on `task` whose text holds `marker`, within `limit`. */
export const replyOf = (task: string, profile: string, marker: string, limit: Duration.Input) =>
  poll(
    `${profile}'s reply "${marker}" on #${task}`,
    limit,
    Effect.flatMap(Board, (board) =>
      Effect.map(board.read(task), (thread) =>
        Array.findFirst(repliesBy(thread, profile), (reply: Message) => reply.text.includes(marker))
      )
    )
  )

/** A reply to wait for: on `task`, by `profile`, holding `marker`, sent by the agent of `token` with `tool`. */
export interface Expected {
  readonly task: string
  readonly profile: string
  readonly marker: string
  readonly token: string
  readonly tool: string
  readonly limit: Duration.Input
}

/**
 * The reply `expected` names, which its agent sent through the MCP of `app`: the tap saw its token call the tool. One
 * sent another way (`board reply` in a shell) is a `Mismatch`.
 */
export const mcpReplyOf = (app: ShadowApp, expected: Expected) =>
  Effect.gen(function* () {
    const reply = yield* replyOf(expected.task, expected.profile, expected.marker, expected.limit)
    if (!called(yield* app.calls, expected.token, expected.tool))
      return yield* new Mismatch({
        message: `#${reply.id} landed, but its agent's token never called ${expected.tool} on the MCP`
      })
    return reply
  })

const Listener = Schema.Struct({ profile: Schema.String, pid: Schema.Finite })

/** The listener `profile`'s Stop hook registered in the database `db`, within `limit`: its pid. */
export const listenerOf = (db: string, profile: string, limit: Duration.Input = "90 seconds", previous?: number) =>
  poll(
    `a listener registered for ${profile}`,
    limit,
    Effect.map(StateDb.rows(db, Listener, "SELECT profile, pid FROM listeners WHERE profile = ?", profile), (found) =>
      Option.map(
        Array.findFirst(found, ({ pid }) => pid !== previous),
        ({ pid }) => pid
      )
    )
  )

const WakeRow = Schema.Struct({ id: Schema.Finite, at: Schema.String, line: Schema.String })
type WakeRow = typeof WakeRow.Type

/** `profile`'s wake log in the database `db`, oldest first: what each of its listeners did. */
export const wakeLog = (db: string, profile: string) =>
  StateDb.rows(db, WakeRow, "SELECT id, at, line FROM wake_log WHERE profile = ? ORDER BY id", profile)

/** The ID of `profile`'s newest wake log row, 0 when it has none: where a wait for a later wake starts. */
export const lastWake = (db: string, profile: string) =>
  Effect.map(wakeLog(db, profile), (log) =>
    Option.getOrElse(
      Option.map(Array.last(log), ({ id }) => id),
      () => 0
    )
  )

/**
 * The first wake `profile`'s listener logged after the row `after` (`woke: WAKE ...`), within `limit`: it heard an
 * event and ended to wake its agent. The log names only the wake's first event: one wake lists every event heard up
 * to the Board's head (Listener.ts), so which ones it carried is read from what the agent was given. Its log so far is
 * the evidence when none comes. `by` counts only wakes whose first event is that profile's.
 */
export const wokeAfter = (
  db: string,
  profile: string,
  after: number,
  limit: Duration.Input = "2 minutes",
  by: Option.Option<string> = Option.none()
) =>
  poll(
    `a wake logged by ${profile}'s listener`,
    limit,
    Effect.flatMap(wakeLog(db, profile), (log) => {
      const since = Array.filter(log, ({ id }) => id > after)
      return Option.match(
        Array.findFirst(
          since,
          ({ line }) =>
            line.startsWith("woke: ") &&
            Option.match(by, { onNone: () => true, onSome: (name) => line.split(" ").includes(`by=${name}`) })
        ),
        {
          onSome: (row: WakeRow) => Effect.succeedSome(row),
          onNone: () =>
            Effect.fail(
              new NotYet({
                message: `its wake log since: ${Array.map(Array.takeRight(since, 6), ({ at, line }) => `${at} ${line}`).join(" | ") || "nothing"}`
              })
            )
        }
      )
    })
  )

/** The post in the agent transcript, distinct from the listener diagnostic. */
export const heardPost = (text: string, task: string, post: string, by: string) =>
  text.includes(`Board update · #${task}`) &&
  ["Post", "Mention"].some((kind) => text.includes(`${kind} #${post}${by ? ` from ${by}` : ""}`))

/**
 * The diagnostic a wake logs for a post by `by` (none, empty, for the director) on `task`, up to its cursor: a
 * lead's names its `lead`, a worker's does not (core's Wake.ts, `leadWakeLines` and `workerWakeLines`, kept word for
 * word).
 */
export const wakeWords = (task: string, by: string, lead: Option.Option<string>, why = "message.posted") =>
  Option.match(lead, {
    onNone: () => `WAKE ${why} thread=#${task} by=${by} cursor=`,
    onSome: (name) => `WAKE ${why} thread=#${task} lead=${name} by=${by} cursor=`
  })

/** The Claude session transcript of the agent in `pane` (its `--session-id`), once Claude Code has written it. */
export const transcriptOf = (pane: Pane) =>
  poll(
    `the transcript of ${pane.block}'s agent`,
    "30 seconds",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const session = yield* Effect.fromOption(argOf(yield* Proc.argvOf(pane.pid), "--session-id")).pipe(
        Effect.mapError(() => new Mismatch({ message: `the agent ${pane.pid} has no --session-id` }))
      )
      const rex = yield* Rex
      const projects = Path.join(rex.claudeHome, "projects")
      const dirs = yield* fs.readDirectory(projects).pipe(unavailable(projects))
      return yield* Effect.findFirst(
        Array.map(dirs, (dir) => Path.join(projects, dir, `${session}.jsonl`)),
        (file) => Effect.orElseSucceed(fs.exists(file), () => false)
      )
    })
  )

/** Whether `block` no longer runs a program (closed, or its program ended), within half a minute. */
export const closed = (block: string) =>
  poll(
    `pane ${block} closed`,
    "30 seconds",
    Effect.flatMap(Rex, (rex) =>
      Effect.map(rex.program(block), (program) => (Option.isNone(program) ? Option.some(block) : Option.none()))
    )
  )

/** The value after `flag` in an agent's arguments. */
export const argOf = (argv: ReadonlyArray<string>, flag: string) =>
  Option.flatMap(
    Array.findFirstIndex(argv, (arg) => arg === flag),
    (at) => Array.get(argv, at + 1)
  )
