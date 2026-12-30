/**
 * The run's Rex sessions. From a Codex sandbox the run has a server of its own in its PID namespace, so /proc can see
 * the panes; that server is a daemon (`Proc.daemon`), so no pane descends from the agent running the suite. A host run
 * keeps the existing server, whose panes are independent of that agent already.
 */

import * as Path from "node:path"
import * as RexClient from "@orchestration/agents/Rex"
import { Array, Config, Context, Effect, FileSystem, Layer, Match, Option, Schedule, Schema, type Scope } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { agentHomes } from "./AgentHomes.ts"
import * as Env from "./Env.ts"
import type { E2eError } from "./Errors.ts"
import { Unavailable, unavailable, undecodable } from "./Errors.ts"
import * as Proc from "./Proc.ts"
import { printed, run, runOk } from "./Run.ts"

/** /usr/bin/rex, as launch.sh's default: a lead's PATH may hold a wrapper that refuses `block call`. */
const REX = "/usr/bin/rex"

const Created = Schema.Struct({ session_id: Schema.String })
const Sessions = Schema.Struct({
  sessions: Schema.Array(Schema.Struct({ session_id: Schema.String, label: Schema.String }))
})
const Blocks = Schema.Struct({ blocks: Schema.Array(Schema.Struct({ block_id: Schema.String })) })

const hostRuntime = Config.all({
  REX_SERVER: Config.option(Config.NonEmptyString("REX_SERVER")),
  XDG_RUNTIME_DIR: Config.option(Config.NonEmptyString("XDG_RUNTIME_DIR"))
}).pipe(
  Effect.map((settings) =>
    Object.fromEntries(
      Array.getSomes(
        Object.entries(settings).map(([name, value]) => Option.map(value, (path) => [name, path] as const))
      )
    )
  ),
  unavailable("the host's Rex settings")
)

/** `rex server run` for a server of the run's own: its socket, state and init.lua, and whether it restores its panes. */
export const serverArgs = (
  at: { readonly REX_SERVER: string; readonly REX_CONFIG: string },
  state: string,
  { restore, logLevel }: { readonly restore: boolean; readonly logLevel: "warn" | "info" }
) => [
  "server",
  "run",
  "--listen",
  at.REX_SERVER,
  "--state-dir",
  state,
  `--restore=${restore}`,
  "--no-fs",
  "--config",
  at.REX_CONFIG,
  "--log-level",
  logLevel
]

/** The shadow app forwards XDG_RUNTIME_DIR to launch_worker, so this server uses the default socket inside it. */
const privateRuntime = (dir: string, agentEnv: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const config = Path.join(dir, "init.lua")
    const location = {
      REX_SERVER: `unix://${Path.join(dir, "rex", "server.sock")}`,
      XDG_RUNTIME_DIR: dir,
      REX_CONFIG: config
    }
    const env = { ...Env.base(), ...agentEnv, ...location }
    const state = Path.join(dir, "state")
    const log = Path.join(dir, "server.log")
    yield* fs.writeFileString(config, "").pipe(unavailable(config))
    yield* Proc.daemon(REX, serverArgs(location, state, { restore: false, logLevel: "warn" }), {
      env: { ...env, XDG_STATE_HOME: state },
      log,
      grace: "5 seconds"
    }).pipe(Effect.mapError((error) => new Unavailable({ what: "the run's Rex server", cause: error.message })))
    yield* runOk(REX, ["--autostart=false", "ls", "--json"], { env, limit: "30 seconds" }).pipe(
      Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 30 }),
      Effect.catch((error) =>
        Effect.option(fs.readFileString(log)).pipe(
          Effect.map(Option.map((text) => text.trim())),
          Effect.map(Option.filter((text) => text !== "")),
          Effect.flatMap((text) =>
            Effect.fail(
              new Unavailable({ what: "the run's Rex server", cause: Option.getOrElse(text, () => error.message) })
            )
          )
        )
      )
    )
    return location
  })

export class Rex extends Context.Service<
  Rex,
  {
    /** The server address and the per-run homes the launch commands and panes use. */
    readonly env: Readonly<Record<string, string>>
    /** Whether the CLIs' homes are the run's own, with access tokens only. */
    readonly privateHomes: boolean
    readonly claudeSource: string
    readonly claudeHome: string
    /** A new session labelled `label`, its one pane at rest, until the scope closes: its ID. */
    readonly session: (label: string) => Effect.Effect<string, E2eError, Scope.Scope>
    /** Ends a session the run did not make through `session`, as the app's New project does. */
    readonly drop: (session: string) => Effect.Effect<void>
    /** The sessions' labels. */
    readonly labels: Effect.Effect<ReadonlyArray<string>, E2eError>
    /** The panes in `session`, by block ID. */
    readonly blocks: (session: string) => Effect.Effect<ReadonlyArray<string>, E2eError>
    /** The pid of the program `block` runs; none for a pane that is gone or whose program ended. */
    readonly program: (block: string) => Effect.Effect<Option.Option<number>, E2eError>
    readonly close: (block: string) => Effect.Effect<void, E2eError>
    /** The pane's screen as text, its last `lines` lines: for the evidence of a wait that ran out. */
    readonly screen: (block: string, lines: number) => Effect.Effect<string, E2eError>
  }
>()("e2e/Rex") {
  static readonly layer = (root: string, checkout: string) => {
    const service = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const dir = Path.join(root, "rex")
      yield* fs.makeDirectory(dir, { mode: 0o700 }).pipe(unavailable(dir))
      const homes = yield* agentHomes(dir, checkout)
      yield* Effect.logInfo(
        `Agent credentials: ${homes.private ? "private CLI homes with access tokens only" : "existing CLI homes"}`
      )
      const location = yield* Match.value(homes.private).pipe(
        Match.when(true, () => privateRuntime(dir, homes.env)),
        Match.orElse(() => hostRuntime)
      )
      const fixtureEnv = { ...location, ...homes.env }
      const env = { ...Env.base(), ...fixtureEnv }
      const rex = (args: ReadonlyArray<string>) =>
        runOk(REX, ["--autostart=false", ...args], { env, limit: "30 seconds" }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
        )
      yield* rex(["ls", "--json"]).pipe(Effect.when(Effect.succeed(!homes.private)))
      // The watcher's Rex, for its reads of a pane (`RexClient.processOf`), on /usr/bin/rex with the run's environment:
      // exit 3 is a pane Rex does not find.
      const panes: RexClient.PaneReader = {
        call: (block, method) =>
          run(REX, ["--autostart=false", "block", "call", "-s", block, "-b", block, method], {
            env,
            limit: "30 seconds"
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.mapError(
              (error) => new RexClient.RexError({ reason: new RexClient.Unavailable({ message: error.message }) })
            ),
            Effect.flatMap((ran) =>
              ran.code === 0
                ? Effect.succeed(ran.out.trim() || "{}")
                : Effect.fail(
                    new RexClient.RexError({
                      reason:
                        ran.code === 3
                          ? new RexClient.NotFound({ message: printed(ran) })
                          : new RexClient.Unavailable({ message: printed(ran) })
                    })
                  )
            )
          )
      }
      const decoded =
        <S extends Schema.Decoder<unknown>>(schema: S, what: string) =>
        (text: string) =>
          Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(undecodable(`rex ${what}`))
      const kill = (id: string) =>
        rex(["kill", id]).pipe(
          Effect.catch((error) => Effect.logWarning(`could not kill Rex session ${id}: ${error.message}`))
        )
      return Rex.of({
        env: fixtureEnv,
        privateHomes: homes.private,
        claudeSource: homes.claudeSource,
        claudeHome: homes.claudeHome,
        session: (label) =>
          Effect.acquireRelease(
            rex(["new", label, "--json", "--keep-open", "--", "sleep", "infinity"]).pipe(
              Effect.flatMap(decoded(Created, "new")),
              Effect.map(({ session_id }) => session_id)
            ),
            kill
          ),
        drop: kill,
        labels: rex(["ls", "--json"]).pipe(
          Effect.flatMap(decoded(Sessions, "ls")),
          Effect.map(({ sessions }) => Array.map(sessions, ({ label }) => label))
        ),
        blocks: (session) =>
          rex(["block", "ls", "-s", session, "--json", "--short=false"]).pipe(
            Effect.flatMap(decoded(Blocks, "block ls")),
            Effect.map(({ blocks }) => Array.map(blocks, ({ block_id }) => block_id))
          ),
        program: (block) =>
          RexClient.processOf(panes, block).pipe(
            Effect.map(({ state, pid }) => Option.filter(Option.fromUndefinedOr(pid), () => state === "alive")),
            Effect.catchReason("RexError", "NotFound", () => Effect.succeedNone),
            Effect.mapError((error) => new Unavailable({ what: `rex process ${block}`, cause: error.message }))
          ),
        close: (block) => Effect.asVoid(rex(["block", "close", "-s", block, block])),
        screen: (block, lines) =>
          Effect.map(rex(["capture", "-s", block, "-b", block, "--trim"]), (text) =>
            Array.takeRight(text.trimEnd().split("\n"), lines).join("\n")
          )
      })
    })
    return Layer.effect(Rex, service)
  }
}
