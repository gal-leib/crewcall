/**
 * Codex: an agent's file is its profile, `$CODEX_HOME/board-<profile>.config.toml`, which its command line names. Its
 * Stop hooks are the user's own `hooks.json`.
 */
import * as Path from "node:path"
import { type Profile, SessionId } from "@orchestration/core/Ids"
import { Agent } from "@orchestration/core/LaunchRecord"
import { Array, DateTime, Duration, Effect, FileSystem, Option, Result, Schema } from "effect"
import * as Toml from "effect/encoding/Toml"
import { ChildProcessSpawner } from "effect/process"
import { placesIn } from "../Checkout.ts"
import {
  Begin,
  type Desk,
  type Facts,
  flag,
  nameOf,
  ours,
  Own,
  Percent,
  type Program,
  type Run,
  skillsOf,
  VERSION,
  worktreesIn
} from "../Program.ts"
import { run } from "../Run.ts"
import { LeadProfile, WorkerProfile } from "../StepInputs.ts"

/**
 * Codex's approvals: an MCP tool's approval and a connector's elicitation reach the director; sandbox escalations, execpolicy
 * prompts, skill scripts and request_permissions are refused at once, as `-a never` refuses everything.
 */
const CODEX_APPROVALS =
  "{ granular = { sandbox_approval = false, rules = false, skill_approval = false, request_permissions = false, mcp_elicitations = true } }"

/** The name of a Codex agent's profile: `$CODEX_HOME/<name>.config.toml`, which `codex -p <name>` layers. */
const codexPrefix = "board-"
export const codexProfileName = (profile: Profile) => `${codexPrefix}${profile}`
const decodeCodexProfile = Schema.decodeUnknownOption(
  Schema.TemplateLiteralParser([codexPrefix, Schema.Union([WorkerProfile, LeadProfile])])
)

/**
 * A TOML basic string: JSON's quoting, with what TOML forbids there and JSON leaves alone made valid: DEL escaped, and
 * a lone surrogate (which JSON writes as an escape TOML refuses) replaced by U+FFFD.
 */
export const tomlString = (text: string) => {
  // By code point: a pair is one, two chars long; a lone surrogate is one char.
  let wellFormed = ""
  for (const point of text)
    wellFormed += point.length === 1 && point >= "\ud800" && point <= "\udfff" ? "\ufffd" : point
  return JSON.stringify(wellFormed).replaceAll("\u007f", "\\u007F")
}
const tomlStrings = (texts: ReadonlyArray<string>) => `[${texts.map(tomlString).join(", ")}]`

/** A Codex agent's profile file. Its token comes from the pane's BOARD_MCP_TOKEN, which the token's wrapper sets. */
export const codexProfile = (facts: Facts, roots: ReadonlyArray<string>): string => {
  const { tools } = facts
  const mcp = Option.match(facts.mcp, {
    onNone: () => [],
    onSome: ({ url }) => [
      "",
      "[mcp_servers.orchestration]",
      `url = ${tomlString(url)}`,
      'bearer_token_env_var = "BOARD_MCP_TOKEN"',
      "required = true",
      `enabled_tools = ${tomlStrings(tools)}`,
      ...tools.flatMap((tool) => ["", `[mcp_servers.orchestration.tools.${tool}]`, 'approval_mode = "approve"'])
    ]
  })
  return `${[
    `# The runtime profile codex/${facts.agent.role} v${VERSION} of ${facts.agent.profile}, written by launch.sh.`,
    // Below any effort its command line names, and over the config's, which may be lower.
    'model_reasoning_effort = "medium"',
    'sandbox_mode = "workspace-write"',
    `approval_policy = ${CODEX_APPROVALS}`,
    `developer_instructions = ${tomlString(facts.standing)}`,
    "",
    "[sandbox_workspace_write]",
    "network_access = true",
    `writable_roots = ${tomlStrings(roots)}`,
    ...mcp
  ].join("\n")}\n`
}

export const codexCommand = (run: Run, profile: Profile): ReadonlyArray<string> => [
  "codex",
  ...Begin.match(run.begin, { New: () => [], Resume: ({ session }) => ["resume", session] }),
  "-p",
  codexProfileName(profile),
  ...flag("-m", run.model),
  ...run.cli,
  // Codex would read a message that starts with `-`, such as `--yolo`, as an option: a space keeps it a message.
  ...Option.toArray(Option.map(run.prompt, (prompt) => (prompt.startsWith("-") ? ` ${prompt}` : prompt)))
]

// Codex's hooks.json: the commands its Stop hooks run.
const decodeHooks = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      hooks: Schema.Struct({
        Stop: Schema.Array(
          Schema.Struct({
            hooks: Schema.Array(
              Schema.Struct({
                command: Schema.OptionFromOptionalKey(Schema.String),
                async: Schema.NullOr(Schema.Boolean).pipe(
                  Schema.catchDecoding(() => Effect.succeedSome(null)),
                  Schema.withDecodingDefaultKey(Effect.succeed(false))
                )
              })
            ).pipe(Schema.optionalKey)
          })
        )
      })
    })
  )
)

/**
 * A Codex agent's writable roots: ~/.config/board (claims) and the existing ~/work/*-worktrees directories. A lead
 * also gets board-launch (its workers' profile files and the leads' rex, which its workers' launches write), the MCP
 * tokens' files (it gives its workers theirs) and the state database's folder, where its workers' launches and tokens
 * and wake.sh's registry are (lead.sh join; WAL writes beside the database, so the folder). A worker gets none of
 * these: its Stop hook's listener runs outside its sandbox, and from board-mcp or the database it could take a lead's
 * token. The Stop hook that wakes it is Codex's own config: said here when it is missing.
 */
const rootsOf = Effect.fnUntraced(function* (agent: Agent, { places, say }: Desk) {
  const { home, homes, leadRoots } = places
  const fs = yield* FileSystem.FileSystem
  const own = Agent.match(agent, { lead: () => leadRoots, worker: () => [] })
  const worktrees = yield* worktreesIn(home)
  const claims = Path.join(home, ".config/board")
  yield* fs.makeDirectory(claims, { recursive: true }).pipe(Effect.ignore)
  yield* Effect.forEach(own, (root) => fs.makeDirectory(root, { recursive: true, mode: 0o700 }).pipe(Effect.ignore))
  const hooksFile = Path.join(homes.codex, "hooks.json")
  const stops = yield* fs.readFileString(hooksFile).pipe(
    Effect.map((text) =>
      Option.match(decodeHooks(text), {
        onNone: () => [],
        onSome: ({ hooks }) => hooks.Stop.flatMap((stop) => stop.hooks ?? [])
      })
    ),
    Effect.orElseSucceed(() => [])
  )
  const { codexHook } = placesIn(home)
  const has = (suffix: "" | " --workers" | " --queue", async: boolean) =>
    stops.some(
      (hook) =>
        hook.async === async &&
        Option.exists(hook.command, (command) => {
          const entry = command.trim()
          const codexArgs = ` wake --hook${suffix}`
          return (
            entry.endsWith(`wake.sh --hook${suffix}`) ||
            entry === `${codexHook}${codexArgs}` ||
            entry === `"${codexHook}"${codexArgs}`
          )
        })
    )
  const legacy = has("", false)
  if (agent.role === "lead" && (legacy || !has(" --queue", true)))
    yield* say(
      `${hooksFile}: ${legacy ? "a synchronous Stop hook keeps this Codex lead busy" : "no async wake.sh --hook --queue for this Codex lead"}. ` +
        "Install the two Codex Stop hooks and trust both in /hooks (scripts/README.md, Install)"
    )
  if (agent.role === "worker" && !legacy && !has(" --workers", false))
    yield* say(
      `${hooksFile} has no Stop hook running wake.sh --hook: this Codex worker will not be woken: add it, then ` +
        "trust it in Codex /hooks (scripts/README.md, Install)"
    )
  return [claims, ...worktrees, ...own]
})

/**
 * Hands a lead's session its news, for `wake.sh --hook --queue`. Share the hook's CODEX_HOME. Adding --resume could run
 * the lead outside its pane.
 */
export const queue = Effect.fnUntraced(function* (thread: SessionId, lines: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  // Board posts may contain NUL, which cannot be part of an argv entry.
  const message = lines.join("\n").replaceAll("\0", "\uFFFD")
  const result = yield* run(spawner, "codex", ["queue", "--thread", thread, "--message", message], {
    // Keep command and kill grace together below SQLite's five-second busy timeout.
    limit: "3 seconds",
    forceKillAfter: "500 millis"
  })
  if (result.code !== 0)
    return yield* Effect.fail(`codex queue exited ${result.code}: ${result.err.trim().slice(-300)}`)
})

const isSession = Schema.is(SessionId)
const profileAt = (argv: ReadonlyArray<string>) => (argv[1] === "resume" ? 3 : 1)
/**
 * Only the two forms a launch writes, fresh and resumed, say whose line it is: a malformed resume or one with a second
 * profile may be another agent's.
 */
const launched: Program["launched"] = (argv) => {
  const resumed = argv[1] === "resume"
  const at = profileAt(argv)
  const session = Array.get(argv, 2).pipe(Option.filter(isSession))
  if (resumed && Option.isNone(session)) return Option.none()
  if (argv[at] !== "-p" || argv.slice(at + 2).some((word) => word.startsWith("-p") || word.startsWith("--profile")))
    return Option.none()
  return Option.map(decodeCodexProfile(argv[at + 1]), ([, profile]) => ({
    profile,
    session: resumed ? session : Option.none()
  }))
}

const CodexModels = Schema.fromJsonString(
  Schema.Struct({
    models: Schema.Array(
      Schema.Struct({
        slug: Schema.NonEmptyString,
        display_name: Schema.String,
        visibility: Schema.String,
        supported_reasoning_levels: Schema.Array(Schema.Struct({ effort: Schema.String }))
      })
    )
  })
)

const CodexWindow = Schema.OptionFromNullOr(
  Schema.Struct({ used_percent: Percent, window_minutes: Schema.Finite, resets_at: Schema.Finite })
)
const CodexLine = Schema.fromJsonString(
  Schema.Struct({
    payload: Schema.Struct({ rate_limits: Schema.Struct({ primary: CodexWindow, secondary: CodexWindow }) })
  })
)

export const codex: Program = {
  leads: true,
  takes: new Map([
    ["-c", { said: "-c model_reasoning_effort=<level>", value: Option.some(/^model_reasoning_effort=[a-z]+$/u) }]
  ]),
  // Claude's switch for a start without connectors.
  argsFrom: (cli) => cli.filter((arg) => arg !== "--strict-mcp-config"),
  // Launches recorded before `--add-dir` was refused may hold it. It can go once none that may be resumed does:
  // `SELECT * FROM launches WHERE runtime = 'codex' AND cli LIKE '%--add-dir%'`.
  resumable: (recorded) => {
    const cli = recorded.filter((arg, at) => nameOf(arg) !== "--add-dir" && recorded[at - 1] !== "--add-dir")
    const left = cli.length < recorded.length
    return { cli, left: left ? Option.some("left out its --add-dir, which codex resume does not take") : Option.none() }
  },
  effort: (effort) => ["-c", `model_reasoning_effort=${effort}`],
  skill: (name, home) => `${skillsOf(home)}/${name}/SKILL.md (read it)`,
  fixesSession: false,
  needsTools: true,
  waitsInTurn: ["worker"],
  // Its hooks do not say that a turn failed on one.
  limitIn: () => Option.none(),
  sessionFlags: [],
  launched,
  names: (argv, profile, closing) => {
    const name = codexProfileName(profile)
    if (closing) return argv[profileAt(argv)] === "-p" && argv[profileAt(argv) + 1] === name
    return argv.some(
      (word, i) =>
        ((word === "-p" || word === "--profile") && argv[i + 1] === name) ||
        [`--profile=${name}`, `-p=${name}`, `-p${name}`].includes(word)
    )
  },
  restarted: Option.some('Only your CLI restarted. Do nothing now: call no tool, answer "ok" and end your turn.'),
  conversation: (session, home) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rollouts = yield* fs.readDirectory(Path.join(home, "sessions"), { recursive: true })
      return rollouts.some((file) => file.endsWith(`-${session}.jsonl`))
    }).pipe(Effect.orElseSucceed(() => true)),
  folder: (_, { homes }) => homes.codex,
  open: Effect.fnUntraced(function* (facts, run, desk) {
    const { profile } = facts.agent
    const home = desk.places.homes.codex
    const roots = yield* rootsOf(facts.agent, desk)
    yield* desk.write(Path.join(home, `${codexProfileName(profile)}.config.toml`), codexProfile(facts, roots))
    // The pane's wrapper names the token's file, never the token, and removes the file once it has read it. Run again
    // (the pane's command restarted), it finds none and says so: the agent runs without its Board tools until a resume.
    const wrap = Option.match(facts.mcp, {
      onNone: () => [],
      onSome: ({ tokenFile }) => [
        "bash",
        "-c",
        'token=$(<"$0") || echo "no MCP token: it was read already. launch.sh resume $1 gives a new one" >&2; ' +
          'rm -f -- "$0"; shift; BOARD_MCP_TOKEN=$token exec "$@"',
        tokenFile,
        profile
      ]
    })
    // It reads its profile from the home it was written to, whatever the Rex server's environment says.
    return { argv: codexCommand(run, profile), wrap, env: { CODEX_HOME: home } }
  }),
  models: {
    args: ["debug", "models"],
    settings: ({ homes }) => Option.some(Path.join(homes.codex, "config.toml")),
    parse: (text) => Option.flatMap(Result.getSuccess(Toml.parse(text)), Schema.decodeUnknownOption(Own)),
    read: (out, standard) =>
      Effect.map(Schema.decodeEffect(CodexModels)(out), ({ models }) => ({
        models: Option.some(
          models
            .filter(({ visibility }) => visibility === "list")
            .map((one) => ({
              id: one.slug,
              name: one.display_name,
              efforts: ours(one.supported_reasoning_levels.map(({ effort }) => effort))
            }))
        ),
        standard
      }))
  },
  allowance: {
    folder: ({ homes }) => Path.join(homes.codex, "sessions"),
    file: /\.jsonl$/,
    parse: (text) =>
      Option.toArray(
        Array.findLast(text.split("\n"), (line) =>
          line.includes('"rate_limits"') ? Schema.decodeOption(CodexLine)(line) : Option.none()
        )
      ).flatMap(({ payload: { rate_limits: limits } }) =>
        Array.getSomes([limits.primary, limits.secondary]).flatMap((one) =>
          Option.toArray(DateTime.make(one.resets_at * 1000)).map((resets) => ({
            span: Duration.minutes(one.window_minutes),
            percent: one.used_percent,
            resets
          }))
        )
      )
  }
}
