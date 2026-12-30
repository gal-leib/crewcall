/**
 * What one run is, as a service: the tested checkout, the run's folder and state (the agents' XDG_STATE_HOME, its
 * database migrated by the checkout), the checkout's Board app on free ports with its tap,
 * the environment every tested command gets, and the Claude settings a tested agent runs with. Built on the run's
 * own Board and Rex; its scope closes the app. The folder is the run's (`Root`), made first and removed last, after
 * every process started with a state under it is ended.
 */
import * as Os from "node:os"
import * as Path from "node:path"
import { Array, Config, Context, Effect, FileSystem, Layer, Option, Record, Schema, type Scope } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { Board } from "./Board.ts"
import * as Env from "./Env.ts"
import { type E2eError, Mismatch, unavailable, undecodable } from "./Errors.ts"
import * as Proc from "./Proc.ts"
import { Rex } from "./Rex.ts"
import * as Run from "./Run.ts"
import * as ShadowApp from "./ShadowApp.ts"

/** What a run is pointed at: the tested checkout, and where to put its folder. */
export const Settings = Config.all({
  checkout: Config.String("E2E_CHECKOUT"),
  /** Where the live state is, which the migration cases copy (and never write). */
  liveState: Config.String("E2E_LIVE_STATE").pipe(Config.withDefault(Path.join(Os.homedir(), ".local", "state"))),
  /** Where the run's folder goes. */
  tmp: Config.String("E2E_TMPDIR").pipe(Config.withDefault(Os.tmpdir())),
  report: Config.option(Config.String("E2E_REPORT")),
  /** Which cases run, comma separated: launch, watcher, owner, migrate (all by default). */
  cases: Config.String("E2E_CASES").pipe(Config.withDefault("launch,watcher,owner,migrate,restart"))
})
export type Settings = Config.Success<typeof Settings>

/** The name of a run's Rex sessions (with the case after it), and of its folder. */
export const labelOf = (run: string) => `e2e-launch-${run}`

/** The run's folder. */
export const rootOf = (settings: Settings, run: string) => Path.join(Path.resolve(settings.tmp), labelOf(run))

/** A state folder for the tested code, as XDG_STATE_HOME, and its database. */
export interface StateHome {
  readonly home: string
  readonly db: string
}

export const stateHome = (dir: string): StateHome => ({
  home: dir,
  db: Path.join(dir, "orchestration", "state.db")
})

/** The environment of the tested checkout's commands on `state`, against `board`, the agents' endpoint at `mcpUrl`. */
const envFor = (base: Readonly<Record<string, string>>, board: string, state: StateHome, mcpUrl: string) => ({
  ...base,
  BOARD_URL: board,
  BOARD_MCP_URL: mcpUrl,
  XDG_STATE_HOME: state.home,
  ORCH_DB: state.db
})

/** A hook that runs a command: the only kind carried over. */
const CommandHook = Schema.Struct({
  type: Schema.Literal("command"),
  command: Schema.String,
  timeout: Schema.optionalKey(Schema.Finite),
  async: Schema.optionalKey(Schema.Boolean),
  asyncRewake: Schema.optionalKey(Schema.Boolean)
})
type CommandHook = typeof CommandHook.Type
/** An http, prompt or agent hook: read, and left out. */
const OtherHook = Schema.Struct({ type: Schema.String })
const isCommand = Schema.is(CommandHook)
const Group = Schema.Struct({
  matcher: Schema.optionalKey(Schema.String),
  hooks: Schema.Array(Schema.Union([CommandHook, OtherHook]))
})
const UserSettings = Schema.Struct({
  hooks: Schema.Record(Schema.String, Schema.Array(Group)).pipe(Schema.withDecodingDefaultKey(Effect.succeed({})))
})

/** A Rex hook: it runs `rex` or one of its `rex-*` helpers. */
const isRex = (hook: CommandHook) =>
  // Any word of the command: Rex's own hooks run through a shell (`/bin/sh -c 'rex __internal session-start ...'`,
  // `bash .../rex-status.sh`), and its session-start hook is what reports a pane's resume record to Rex.
  hook.command.split(" ").some((word) => {
    const name = Path.basename(word.replaceAll("'", "").replaceAll('"', ""))
    return name === "rex" || name.startsWith("rex-")
  })

/**
 * The settings a tested Claude agent runs with (the agents' folder's `.claude/settings.local.json`, with
 * `--setting-sources project,local`, which the run's `claude` adds, so the user's own are not loaded beside them;
 * not a second `--settings`, which would replace the profile's whole): the tested checkout's Stop hook (`wake.sh --hook`), and the user's
 * Rex hooks, which tell Rex the pane's status and session as in a real pane. The user's other hooks (the live
 * checkout's listener above all) stay out.
 */
const claudeSettings = (checkout: string, source: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = Path.join(source, "settings.json")
    const there = yield* fs.exists(file).pipe(unavailable(file))
    const user = there
      ? yield* fs.readFileString(file).pipe(
          unavailable(file),
          Effect.flatMap((text) =>
            Schema.decodeEffect(Schema.fromJsonString(UserSettings))(text).pipe(undecodable(file))
          )
        )
      : { hooks: {} }
    const rexOnly = Record.filter(
      Record.map(user.hooks, (groups) =>
        Array.filter(
          Array.map(groups, (group) => ({
            ...group,
            hooks: Array.filter(Array.filter(group.hooks, isCommand), isRex)
          })),
          (group) => group.hooks.length > 0
        )
      ),
      (groups) => groups.length > 0
    )
    const wake: CommandHook = {
      type: "command",
      command: `${Env.quoted(Path.join(checkout, "scripts/wake.sh"))} --hook`,
      asyncRewake: true,
      timeout: 86400
    }
    return {
      hooks: {
        ...rexOnly,
        Stop: [...Option.getOrElse(Record.get(rexOnly, "Stop"), Array.empty), { hooks: [wake] }]
      }
    }
  })

/** The run's folder, until the layer's scope closes: then every process started with a state under it ends, and it goes. */
export const Root = (root: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const parent = Path.dirname(root)
      yield* fs.makeDirectory(parent, { recursive: true }).pipe(unavailable(parent))
      yield* Effect.acquireRelease(fs.makeDirectory(root, { mode: 0o700 }).pipe(unavailable(root)), () =>
        Proc.sweep(root).pipe(
          Effect.orElseSucceed(() => 0),
          Effect.tap((ended) =>
            Effect.logWarning(`ended ${ended} processes left under ${root}`).pipe(
              Effect.when(Effect.succeed(ended > 0))
            )
          ),
          Effect.ensuring(Effect.ignore(fs.remove(root, { recursive: true, force: true })))
        )
      )
    })
  )

export interface WorldShape {
  readonly settings: Settings
  /** This run's ID: in its sessions' names, its profiles and its tasks. */
  readonly run: string
  readonly checkout: string
  readonly root: string
  readonly state: StateHome
  /** Where the agents run (`--cwd`). */
  readonly work: string
  /** The run's channel, `e2e<run>`: its tasks are posted there. */
  readonly channel: string
  /**
   * The channel's lead, `<channel>-lead`: the tasks name it (`wake=`), its profile launches the workers, and it is the
   * lead agent's profile. A lead's listener hears `wake=<channel>-lead` only, so the lead is named for its channel.
   */
  readonly lead: string
  /** The tested commands' environment: the run's Board and state, the shadow app's tap as the agents' endpoint. */
  readonly env: Readonly<Record<string, string>>
  readonly app: ShadowApp.ShadowApp
  /** What a tested Claude agent gets after launch.sh's `--`. */
  readonly claudeArgs: ReadonlyArray<"--strict-mcp-config">
  /** A Rex session of the run for `name` (a case), until the scope closes. */
  readonly session: (name: string) => Effect.Effect<string, E2eError, Scope.Scope>
  /** The checkout's launch.sh with `args`, run as `profile` (the lead by default). */
  readonly launch: (args: ReadonlyArray<string>, profile?: string) => Effect.Effect<Run.Ran, E2eError>
  /** The checkout's launch.sh with another environment (a Rex server's), as the lead. */
  readonly launchWith: (
    env: Readonly<Record<string, string>>,
    args: ReadonlyArray<string>
  ) => Effect.Effect<Run.Ran, E2eError>
  /** The checkout's `state` command on `on` (the run's state by default). */
  readonly stateCommand: (args: ReadonlyArray<string>, on: StateHome) => Effect.Effect<Run.Ran, E2eError>
}

const NEEDS = [
  "scripts/launch.sh",
  "scripts/board",
  "apps/app/src/server/main.ts",
  "apps/cli/src/state.ts",
  "node_modules"
]

export class World extends Context.Service<World, WorldShape>()("e2e/World") {
  static readonly layer = (settings: Settings, run: string) =>
    Layer.effect(
      World,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const checkout = Path.resolve(settings.checkout)
        const missing = yield* Effect.filter(NEEDS, (need) =>
          Effect.map(
            Effect.orElseSucceed(fs.exists(Path.join(checkout, need)), () => false),
            (there) => !there
          )
        )
        if (missing.length > 0)
          return yield* new Mismatch({
            message: `${checkout} has no ${missing.join(", ")}: name an installed orchestration checkout (bun install)`
          })
        const rex = yield* Rex
        const base = { ...Env.forCheckout(checkout), ...rex.env }
        const board = yield* Board
        const root = rootOf(settings, run)
        const state = stateHome(Path.join(root, "state"))
        const work = Path.join(root, "work")
        yield* Effect.forEach([Path.dirname(state.db), work], (dir) =>
          fs.makeDirectory(dir, { recursive: true }).pipe(unavailable(dir))
        )
        const stateCommand = (args: ReadonlyArray<string>, on: StateHome) =>
          Run.run(process.execPath, [Path.join(checkout, "apps", "cli", "src", "state.ts"), ...args], {
            env: envFor(base, board.url, on, ""),
            limit: "2 minutes"
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
        yield* Run.runOk(process.execPath, [Path.join(checkout, "apps", "cli", "src", "state.ts"), "migrate"], {
          env: envFor(base, board.url, state, ""),
          limit: "2 minutes"
        })
        const app = yield* ShadowApp.start(checkout, envFor(base, board.url, state, ""), Path.join(root, "app.log"))
        // Its `claude` leaves the user's own settings out, which launch.sh takes no argument for.
        const claude = yield* Effect.fromNullishOr(Bun.which("claude", { PATH: base.PATH ?? "" })).pipe(
          unavailable("claude")
        )
        const wrapper = Path.join(root, "claude")
        const quoted = `'${claude.replaceAll("'", `'\\''`)}'`
        yield* fs
          .writeFileString(wrapper, `#!/bin/sh\nexec ${quoted} --setting-sources project,local "$@"\n`, { mode: 0o755 })
          .pipe(unavailable(wrapper))
        const path = `${root}:${base.PATH}`
        const env = { ...envFor(base, board.url, state, app.url), PATH: path, BOARD_PANE_PATH: path }
        const settingsDir = Path.join(work, ".claude")
        const settingsFile = Path.join(settingsDir, "settings.local.json")
        const settingsJson = yield* claudeSettings(checkout, rex.claudeSource)
        yield* fs.makeDirectory(settingsDir).pipe(unavailable(settingsDir))
        yield* fs.writeFileString(settingsFile, JSON.stringify(settingsJson, null, 2)).pipe(unavailable(settingsFile))
        const channel = `e2e${run}`
        const lead = `${channel}-lead`
        const launchWith = (launchEnv: Readonly<Record<string, string>>, args: ReadonlyArray<string>) =>
          Run.run(Path.join(checkout, "scripts", "launch.sh"), args, {
            env: launchEnv,
            limit: "2 minutes",
            detached: false
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
        return World.of({
          settings,
          run,
          checkout,
          root,
          state,
          work,
          channel,
          lead,
          env,
          app,
          claudeArgs: ["--strict-mcp-config"],
          session: (name) => rex.session(`${labelOf(run)}-${name}`),
          launch: (args, profile = lead) => launchWith({ ...env, BOARD_PROFILE: profile }, args),
          launchWith: (other, args) => launchWith({ ...other, BOARD_PROFILE: lead }, args),
          stateCommand
        })
      })
    )
}
