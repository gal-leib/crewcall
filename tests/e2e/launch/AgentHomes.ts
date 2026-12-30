/** CLI state for the real agents. A sandbox uses private homes with access tokens only. */
import { createHash } from "node:crypto"
import * as Os from "node:os"
import * as Path from "node:path"
import { Array, Clock, Config, Duration, Effect, FileSystem, Option, Schema } from "effect"
import { quoted } from "./Env.ts"
import { Unavailable, unavailable } from "./Errors.ts"

const Homes = Config.all({
  mode: Config.option(Config.Literals(["host", "private"], "E2E_HOMES")),
  sandbox: Config.option(Config.NonEmptyString("CODEX_SANDBOX")),
  networkDisabled: Config.option(Config.NonEmptyString("CODEX_SANDBOX_NETWORK_DISABLED")),
  codexToolCall: Config.option(Config.NonEmptyString("CODEX_TOOL_CALL_ID")),
  claude: Config.option(Config.NonEmptyString("CLAUDE_CONFIG_DIR")),
  codex: Config.option(Config.NonEmptyString("CODEX_HOME"))
}).pipe(unavailable("agent homes"))

const ClaudeAccess = Schema.Struct({
  claudeAiOauth: Schema.Struct({
    accessToken: Schema.NonEmptyString,
    expiresAt: Schema.Finite,
    scopes: Schema.Array(Schema.String),
    accountUuid: Schema.optionalKey(Schema.NullOr(Schema.String)),
    organizationUuid: Schema.optionalKey(Schema.NullOr(Schema.String)),
    subscriptionType: Schema.optionalKey(Schema.NullOr(Schema.String)),
    rateLimitTier: Schema.optionalKey(Schema.NullOr(Schema.String))
  })
})

const ClaudeOnboarding = Schema.Struct({
  hasCompletedOnboarding: Schema.optionalKey(Schema.Boolean),
  lastOnboardingVersion: Schema.optionalKey(Schema.String),
  managedSettingsNoticeSeenOrg: Schema.optionalKey(Schema.String),
  oauthAccount: Schema.optionalKey(
    Schema.Struct({
      accountUuid: Schema.optionalKey(Schema.String),
      organizationUuid: Schema.optionalKey(Schema.NullOr(Schema.String))
    })
  ),
  projects: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ hasTrustDialogAccepted: Schema.optionalKey(Schema.Boolean) }))
  )
})

const CodexAccess = Schema.Struct({
  last_refresh: Schema.String,
  tokens: Schema.Struct({
    access_token: Schema.NonEmptyString,
    account_id: Schema.NonEmptyString
  })
})

// Parse only the fields we can carry forward. Decode errors must never reveal the source contents.
const readJson = <S extends Schema.Decoder<unknown>>(path: string, schema: S) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(path).pipe(unavailable(path))
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError(() => new Unavailable({ what: path, cause: "no usable access-only fixture data" }))
    )
  })

/** Keep the declaration keys sorted for Codex's trust hash, with absent optional fields omitted. */
const codexStopHook = (checkout: string, home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const script = Path.join(checkout, "scripts", "wake.sh")
    const hooks = [{ async: false, command: `${quoted(script)} --hook`, timeout: 86400, type: "command" }]
    const hash = createHash("sha256")
      .update(JSON.stringify({ event_name: "stop", hooks }))
      .digest("hex")
    const path = Path.join(home, "hooks.json")
    yield* fs
      .writeFileString(path, JSON.stringify({ hooks: { Stop: [{ hooks }] } }), { mode: 0o400 })
      .pipe(unavailable(path))
    return [`[hooks.state.${JSON.stringify(`${path}:stop:0:0`)}]`, `trusted_hash = "sha256:${hash}"`]
  })

const homeMode = (settings: Effect.Success<typeof Homes>) =>
  Effect.gen(function* () {
    if (Option.isSome(settings.mode)) return settings.mode.value
    if (Option.isSome(settings.sandbox) || Option.contains(settings.networkDisabled, "1")) return "private"
    // Linux Codex command tools can run with network access and no sandbox env flag. Their private /proc has Codex as PID 1.
    if (process.platform !== "linux" || Option.isNone(settings.codexToolCall)) return "host"
    const fs = yield* FileSystem.FileSystem
    const init = yield* Effect.option(fs.readFileString("/proc/1/comm"))
    return Option.exists(init, (name) => name.trim() === "codex") ? "private" : "host"
  })

export const agentHomes = (dir: string, checkout: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const settings = yield* Homes
    const home = Os.homedir()
    const claudeSource = Option.getOrElse(settings.claude, () => Path.join(home, ".claude"))
    const codexSource = Option.getOrElse(settings.codex, () => Path.join(home, ".codex"))
    const mode = yield* homeMode(settings)
    if (mode === "host") {
      yield* Effect.forEach([claudeSource, codexSource], (path) =>
        fs
          .access(path, { writable: true })
          .pipe(
            Effect.mapError(() => new Unavailable({ what: path, cause: "E2E_HOMES=host requires writable CLI homes" }))
          )
      )
      const env = Object.fromEntries(
        Array.getSomes([
          Option.map(settings.claude, (path) => ["CLAUDE_CONFIG_DIR", path] as const),
          Option.map(settings.codex, (path) => ["CODEX_HOME", path] as const)
        ])
      )
      return { env, claudeSource, claudeHome: claudeSource, private: false }
    }

    const claudeHome = Path.join(dir, "claude")
    const codexHome = Path.join(dir, "codex")
    const claudeConfig = Path.join(
      Option.getOrElse(settings.claude, () => home),
      ".claude.json"
    )
    const claudeCredentials = Path.join(claudeSource, ".credentials.json")
    const claude = yield* readJson(claudeCredentials, ClaudeAccess)
    const now = yield* Clock.currentTimeMillis
    if (claude.claudeAiOauth.expiresAt - now < Duration.toMillis("20 minutes")) {
      return yield* new Unavailable({
        what: claudeCredentials,
        cause: "the Claude access token needs at least 20 minutes left. Sign in from the host before retrying"
      })
    }
    const onboarding = yield* readJson(claudeConfig, ClaudeOnboarding)
    const codex = yield* readJson(Path.join(codexSource, "auth.json"), CodexAccess)
    yield* Effect.forEach([claudeHome, codexHome, Path.join(claudeHome, "projects")], (path) =>
      fs.makeDirectory(path, { mode: 0o700 }).pipe(unavailable(path))
    )
    const write = (path: string, data: string) =>
      fs.writeFileString(path, data, { mode: 0o600 }).pipe(unavailable(path))
    yield* write(Path.join(claudeHome, ".claude.json"), JSON.stringify(onboarding))
    yield* write(Path.join(claudeHome, ".credentials.json"), JSON.stringify(claude))
    // External-token mode uses the access JWT for account claims and does not refresh it.
    const access = {
      auth_mode: "chatgptAuthTokens",
      last_refresh: codex.last_refresh,
      tokens: { ...codex.tokens, id_token: codex.tokens.access_token, refresh_token: "" }
    }
    yield* write(Path.join(codexHome, "auth.json"), JSON.stringify(access))
    const hookState = yield* codexStopHook(checkout, codexHome)
    yield* write(Path.join(codexHome, "config.toml"), ['cli_auth_credentials_store = "file"', ...hookState].join("\n"))
    return {
      env: { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome },
      claudeSource,
      claudeHome,
      private: true
    }
  })
