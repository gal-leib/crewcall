/**
 * Claude Code: an agent's files are its settings, tools and standing lines in the launches' folder. The settings carry
 * who it is (its environment) and its token's file: Rex restores a pane after a restart from its command line alone,
 * with none of the launch's environment.
 */
import * as Path from "node:path"
import type { Role } from "@orchestration/core/LaunchRecord"
import type { UsageLimit } from "@orchestration/core/state/Limits"
import { Array, DateTime, Duration, Effect, FileSystem, Option, Schema } from "effect"
import {
  Begin,
  type Facts,
  flag,
  hours,
  jsonText,
  type Mcp,
  ours,
  Own,
  Percent,
  type Places,
  type Program,
  type Run,
  skillsOf,
  week
} from "../Program.ts"

type Scripts = Pick<Places, "scripts" | "home">

/** What a Claude agent may run unasked: what the board skill makes it run; a lead also guarded landing and Rex reads. */
const claudePermissions = (role: Role, { scripts, home }: Scripts) => {
  const skills = skillsOf(home)
  const allow = [
    "Bash(board:*)",
    "Bash(vercel board:*)",
    "Bash(jq:*)",
    "Bash(printenv REX_BLOCK)",
    "Skill(board)",
    "Skill(orchestrator)",
    `Read(/${skills}/board/**)`,
    `Read(/${skills}/orchestrator/**)`,
    `Read(/${home}/.claude/skills/board/**)`,
    `Read(/${home}/.claude/skills/orchestrator/**)`,
    "mcp__orchestration"
  ]
  const own = { worker: { allow: [], deny: [] }, lead: leadPermissions(scripts) }[role]
  return { allow: [...allow, ...own.allow], deny: own.deny }
}

const leadPermissions = (scripts: string) => ({
  allow: [
    `Bash(${scripts}/lead.sh land:*)`,
    "Bash(rex window list:*)",
    "Bash(rex window ls:*)",
    "Bash(rex block ls:*)",
    "Bash(rex block list:*)",
    "Bash(rex capture:*)"
  ],
  // A lead never types into another pane: a worker's prompt is the director's.
  deny: [
    "Bash(rex send:*)",
    "Bash(rex send-key:*)",
    "Bash(rex block send:*)",
    "Bash(rex block send-key:*)",
    "Bash(rex block call:*)",
    "Bash(/usr/bin/rex:*)"
  ]
})

/** What a Claude agent's settings say: who it is, as its environment, and what it may run unasked. */
export interface ClaudeSettings {
  readonly env: Readonly<Record<string, string>>
  readonly permissions: { readonly allow: ReadonlyArray<string>; readonly deny: ReadonlyArray<string> }
}

export const claudeSettings = (facts: Facts, places: Scripts): ClaudeSettings => ({
  env: {
    ...facts.env,
    ...Option.match(facts.mcp, {
      onNone: () => ({}),
      onSome: ({ tokenFile }) => ({ BOARD_MCP_TOKEN_FILE: tokenFile })
    }),
    // A lead's command that runs longer goes on in the background, so that the lead can end its turn.
    ...(facts.agent.role === "lead" && { CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS: `${Duration.toMillis("20 seconds")}` })
  },
  permissions: claudePermissions(facts.agent.role, places)
})

// Claude's file formats are known only to the two functions below, which write them.
/**
 * A Claude agent's `--settings` file. Its hooks listen where the user's Stop hook does not run:
 * - A resumed session, before its first turn ends: a pane Rex restored after a restart runs no turn by itself.
 * - A turn that ended on an API error, such as a usage limit: the agent tries again after the limit's reset, or in 15 minutes with no news.
 */
export const settingsFile = (facts: Facts, places: Scripts) => {
  const listen = `${places.scripts}/wake.sh --hook`
  // The refresh comes before the timeout, at which Claude Code ends the listener without a word.
  const refresh = Duration.toSeconds(Duration.days(6))
  const hook = (command: string) => ({
    type: "command",
    command,
    asyncRewake: true,
    timeout: Duration.toSeconds(Duration.days(7))
  })
  return jsonText({
    ...claudeSettings(facts, places),
    hooks: {
      SessionStart: [{ matcher: "resume", hooks: [hook(`WAKE_REFRESH_SECONDS=${refresh} ${listen}`)] }],
      StopFailure: [{ hooks: [hook(listen)] }]
    }
  })
}

/** A Claude agent's `--mcp-config` file: the Board app's endpoint, its token from `mcp-token.sh`. */
export const mcpFile = ({ url }: Mcp, { scripts }: Scripts) =>
  jsonText({
    mcpServers: { orchestration: { type: "http", url, headersHelper: `${scripts}/mcp-token.sh`, alwaysLoad: true } }
  })

export interface ClaudeFiles {
  readonly settings: string
  readonly mcp: Option.Option<string>
  readonly standing: string
  /** The plugin folder with a lead's `check` agent. `--add-dir` would ask to trust it at each start. */
  readonly plugin: Option.Option<string>
}

/**
 * A Claude agent's command line: only flags Rex's resume rule for claude trusts, with `--append-system-prompt-file`
 * trusted in its init.lua. Its standing lines are a file: Rex keeps no resume record for a command line over about
 * 2 KB, or with a line break or tab in a word.
 */
export const claudeCommand = (run: Run, files: ClaudeFiles): ReadonlyArray<string> => [
  "claude",
  ...Begin.match(run.begin, {
    New: ({ session }) => flag("--session-id", session),
    Resume: ({ session }) => ["--resume", session]
  }),
  ...flag("--model", run.model),
  "--permission-mode",
  "auto",
  "--settings",
  files.settings,
  ...flag("--mcp-config", files.mcp),
  "--append-system-prompt-file",
  files.standing,
  ...flag("--plugin-dir", files.plugin),
  ...run.cli,
  ...flag("--", run.prompt)
]

const ClaudeModels = Schema.fromJsonString(
  Schema.Struct({
    response: Schema.Struct({
      response: Schema.Struct({
        models: Schema.Array(
          Schema.Struct({
            value: Schema.NonEmptyString,
            resolvedModel: Schema.NonEmptyString,
            displayName: Schema.String,
            supportedEffortLevels: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])))
          })
        )
      })
    })
  })
)

const StatusLineCache = Schema.fromJsonString(
  Schema.Struct({
    weeklyUsage: Percent,
    weeklyResetAt: Schema.DateTimeUtcFromString,
    sessionUsage: Schema.OptionFromOptionalKey(Percent),
    sessionResetAt: Schema.OptionFromOptionalKey(Schema.DateTimeUtcFromString)
  })
)

const hit = /^You(?:'ve hit your (?<limit>(?:[^·]+ )?limit)|'re out of (?<credits>usage credits))\b/
const resets =
  /· resets (?:(?<month>[A-Z][a-z]{2}) (?<day>\d+), (?:(?<year>\d{4}), )?)?(?<hour>\d+)(?::(?<minute>\d+))?(?<half>[ap])m \((?<zone>[^)]+)\)/
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const
const Reset = Schema.Struct({
  month: Schema.OptionFromUndefinedOr(Schema.Literals(months)),
  day: Schema.OptionFromUndefinedOr(Schema.FiniteFromString),
  year: Schema.OptionFromUndefinedOr(Schema.FiniteFromString),
  hour: Schema.FiniteFromString,
  minute: Schema.OptionFromUndefinedOr(Schema.FiniteFromString),
  half: Schema.Literals(["a", "p"]),
  zone: Schema.TimeZoneNamedFromString
})
const decodeReset = Schema.decodeUnknownOption(Reset)

/** When the limit resets. The day or year it leaves out is the next one, unless the time is just past: then it is past. */
const resetOf = (text: string, now: DateTime.Utc) =>
  Option.gen(function* () {
    const { month, day, year, hour, minute, half, zone } = yield* decodeReset(resets.exec(text)?.groups)
    const today = DateTime.toParts(DateTime.setZone(now, zone))
    const named = yield* DateTime.makeZoned(
      {
        year: Option.getOrElse(year, () => today.year),
        month: Option.match(month, { onNone: () => today.month, onSome: (name) => months.indexOf(name) + 1 }),
        day: Option.getOrElse(day, () => today.day),
        hour: (hour % 12) + (half === "p" ? 12 : 0),
        minute: Option.getOrElse(minute, () => 0)
      },
      { timeZone: zone, adjustForTimeZone: true }
    )
    const justPast = Option.isSome(month) ? Duration.days(30) : Duration.hours(1)
    const ahead = DateTime.isGreaterThan(named, DateTime.subtractDuration(now, justPast))
    if (ahead || Option.isSome(year)) return DateTime.toUtc(named)
    return DateTime.toUtc(DateTime.add(named, Option.isSome(month) ? { years: 1 } : { days: 1 }))
  })

/**
 * The usage limit a failed turn's last words name. The StopFailure hook has no field for the limit or its reset, so both
 * are read from the error's own words: `You've hit your weekly limit · resets Dec 15, 9am (UTC)`. "Server is temporarily
 * limiting requests" has the same `error`, and is none.
 */
const usageLimitIn = (text: string, now: DateTime.Utc): Option.Option<UsageLimit> =>
  Option.gen(function* () {
    const { limit, credits } = yield* Option.fromNullishOr(hit.exec(text)?.groups)
    const name = yield* Option.fromUndefinedOr(limit ?? credits)
    return { name, until: resetOf(text, now) }
  })

export const claude: Program = {
  leads: true,
  takes: new Map([
    ["--effort", { said: "--effort <level>", value: Option.some(/^[a-z]+$/u) }],
    ["--strict-mcp-config", { said: "--strict-mcp-config", value: Option.none() }]
  ]),
  argsFrom: (cli) => cli,
  resumable: (cli) => ({ cli, left: Option.none() }),
  effort: (effort) => ["--effort", effort],
  skill: (name) => `/${name}`,
  fixesSession: true,
  needsTools: false,
  waitsInTurn: [],
  limitIn: usageLimitIn,
  sessionFlags: ["--resume", "--session-id"],
  // Its environment says whose it is.
  launched: Option.none,
  names: () => false,
  // Its SessionStart hook listens again.
  restarted: Option.none(),
  // A read that fails keeps the conversation: a resume then says what is wrong, rather than a new agent without it.
  conversation: (session, home) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const projects = Path.join(home, "projects")
      const slugs = yield* fs.readDirectory(projects)
      const found = yield* Effect.forEach(slugs, (slug) => fs.exists(Path.join(projects, slug, `${session}.jsonl`)))
      return found.includes(true)
    }).pipe(Effect.orElseSucceed(() => true)),
  folder: (profile, { state }) => Path.join(state, "agents", profile),
  open: Effect.fnUntraced(function* (facts, run, { places, write }) {
    const dir = claude.folder(facts.agent.profile, places)
    const settings = Path.join(dir, "settings.json")
    const standing = Path.join(dir, "standing.md")
    const mcp = Path.join(dir, "mcp.json")
    yield* write(settings, settingsFile(facts, places))
    yield* write(standing, facts.standing)
    yield* Option.match(facts.mcp, {
      onNone: () => Effect.void,
      onSome: (endpoint) => write(mcp, mcpFile(endpoint, places))
    })
    const plugin = facts.agent.role === "lead" ? Option.some(Path.join(places.scripts, "lead")) : Option.none()
    const argv = claudeCommand(run, { settings, mcp: Option.as(facts.mcp, mcp), standing, plugin })
    // Its MCP helper reads the token's file itself.
    return { argv, wrap: [], env: {} }
  }),
  // The first message of a session, which Claude answers with its models before any turn.
  models: {
    args: [
      ...["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
      ...["--setting-sources", "", "--strict-mcp-config", "--no-session-persistence"]
    ],
    input: `${JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } })}\n`,
    settings: ({ homes }) => Option.some(Path.join(homes.claude, "settings.json")),
    parse: Schema.decodeOption(Schema.fromJsonString(Own)),
    read: (out, set) =>
      Effect.map(Schema.decodeEffect(ClaudeModels)(out), ({ response }) => {
        const { models } = response.response
        const named = models.filter(({ value }) => value !== "default")
        // An alias, "default" too, stands for the model it resolves to.
        const own = Option.getOrElse(set, () => "default")
        const resolved = Option.match(
          Array.findFirst(models, ({ value }) => value === own),
          { onNone: () => own, onSome: (one) => one.resolvedModel }
        )
        return {
          models: Option.some(
            named.map((one) => ({ id: one.value, name: one.displayName, efforts: ours(one.supportedEffortLevels) }))
          ),
          standard: Array.findFirst(named, ({ resolvedModel }) => resolvedModel === resolved).pipe(
            Option.map(({ value }) => value),
            Option.orElse(() => set)
          )
        }
      })
  },
  // The status line tool's cache, one file per account. The format is that tool's own and may change.
  allowance: {
    folder: ({ home }) => Path.join(home, ".cache/ccstatusline"),
    file: /^usage-\w+\.json$/,
    parse: (text) =>
      Option.toArray(Schema.decodeOption(StatusLineCache)(text)).flatMap((cache) => [
        { span: week, percent: cache.weeklyUsage, resets: cache.weeklyResetAt },
        ...Option.toArray(
          Option.all({ span: Option.some(hours), percent: cache.sessionUsage, resets: cache.sessionResetAt })
        )
      ])
  }
}
