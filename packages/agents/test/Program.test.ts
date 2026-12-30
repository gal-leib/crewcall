import { describe, expect, test } from "bun:test"
import { BoardId, Channel, Profile, SessionId } from "@orchestration/core/Ids"
import { Agent } from "@orchestration/core/LaunchRecord"
import { Effect, Option } from "effect"
import { toolsOf } from "../src/Launch.ts"
import { refusedCliArg } from "../src/LaunchArgs.ts"
import { Begin, type Facts } from "../src/Program.ts"
import { antigravity, OUTSIDE, settingsFile as agySettings } from "../src/programs/antigravity.ts"
import { claudeCommand, type ClaudeFiles, claudeSettings, mcpFile, settingsFile } from "../src/programs/claude.ts"
import { codexCommand, codexProfile, tomlString } from "../src/programs/codex.ts"
import rules from "./fixtures/rex-config-check-resume-rules.json"

const trusted = new Set([
  ...rules.resume_rules.flatMap(({ name, rule }) => (name === "claude" ? Object.keys(rule.flags ?? {}) : [])),
  "--append-system-prompt-file"
])
/** A command line's own flags, before its `--`, named without their `=value`. */
const flagsOf = (argv: ReadonlyArray<string>) =>
  argv
    .slice(0, argv.indexOf("--"))
    .filter((word) => word.startsWith("-"))
    .map((word) => word.split("=", 1)[0] ?? word)

const places = { scripts: "/opt/board/scripts", home: "/home/sample" }
const lead = Agent.cases.lead.make({
  role: "lead",
  profile: Profile.make("sample-lead"),
  channel: Channel.make("sample")
})
const worker = Agent.cases.worker.make({
  role: "worker",
  profile: Profile.make("sample-fix"),
  channel: Channel.make("sample"),
  task: BoardId.make("42")
})
// Standing lines with what TOML and JSON must quote: quotes, a backslash, a newline, a tab and a non-ASCII letter.
const standing = 'You are "sample-lead".\nC:\\path\tand ünïcode\n'
const factsOf = (agent: Agent, mcp = true): Facts => ({
  agent,
  standing,
  tools: toolsOf(agent.role),
  env: {
    PATH: "/usr/bin:/bin",
    XDG_STATE_HOME: "/state",
    BOARD_URL: "http://127.0.0.1:4100/api/board",
    BOARD_PROFILE: agent.profile
  },
  mcp: mcp ? Option.some({ url: "http://127.0.0.1:4181/mcp", tokenFile: "/state/board-mcp/abc.token" }) : Option.none()
})
const session = SessionId.make("00000000-0000-4000-8000-000000000001")
const files: ClaudeFiles = {
  settings: "/s/settings.json",
  mcp: Option.some("/s/mcp.json"),
  plugin: Option.some("/opt/board/scripts/lead"),
  standing: "/s/standing.md"
}

describe("Claude", () => {
  test("every flag of a new and a resumed command line, with a model and CLI arguments, is one Rex trusts", () => {
    for (const begin of [
      Begin.cases.New.make({ session: Option.some(session) }),
      Begin.cases.Resume.make({ session })
    ]) {
      const argv = claudeCommand(
        { begin, model: Option.some("opus"), cli: ["--effort", "high"], prompt: Option.some("-- go --") },
        files
      )
      for (const flag of flagsOf(argv)) expect(trusted).toContain(flag)
      expect(argv.at(-1)).toBe("-- go --")
      expect(argv.at(-2)).toBe("--")
    }
  })

  test("a new command line fixes its session; a resumed one resumes it", () => {
    const run = { model: Option.none(), cli: [], prompt: Option.some("go") }
    const fresh = claudeCommand({ ...run, begin: Begin.cases.New.make({ session: Option.some(session) }) }, files)
    const resumed = claudeCommand({ ...run, begin: Begin.cases.Resume.make({ session }) }, files)
    expect(fresh.slice(0, 3)).toEqual(["claude", "--session-id", session])
    expect(resumed.slice(0, 3)).toEqual(["claude", "--resume", session])
    expect(fresh).not.toContain("--model")
    expect(
      claudeCommand(
        { ...run, begin: Begin.cases.New.make({ session: Option.some(session) }) },
        { ...files, mcp: Option.none() }
      )
    ).not.toContain("--mcp-config")
  })

  test("the settings carry who the agent is and its token's file; a lead's deny typing into panes, a worker's nothing", () => {
    const settings = claudeSettings(factsOf(lead), places)
    expect(settings.env).toEqual({
      PATH: "/usr/bin:/bin",
      XDG_STATE_HOME: "/state",
      BOARD_URL: "http://127.0.0.1:4100/api/board",
      BOARD_PROFILE: "sample-lead",
      BOARD_MCP_TOKEN_FILE: "/state/board-mcp/abc.token",
      CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS: "20000"
    })
    expect(settings.permissions.allow.filter((rule) => rule.includes("lead.sh") || rule.includes("launch.sh"))).toEqual(
      ["Bash(/opt/board/scripts/lead.sh land:*)"]
    )
    expect(settings.permissions.deny).toContain("Bash(rex send:*)")
    const ofWorker = claudeSettings(factsOf(worker, false), places)
    expect(ofWorker.env).not.toHaveProperty("BOARD_MCP_TOKEN_FILE")
    expect(ofWorker.env).not.toHaveProperty("CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS")
    expect(ofWorker.permissions.deny).toEqual([])
    expect(ofWorker.permissions.allow.some((rule) => rule.includes("lead.sh") || rule.includes("launch.sh"))).toBe(
      false
    )
    expect(JSON.parse(settingsFile(factsOf(lead), places))).toMatchObject(settings)
  })

  test("a session listens where no Stop hook runs: at a resume, and after a failed turn, which it tries again", () => {
    const hook = (command: string) => ({
      type: "command",
      command,
      asyncRewake: true,
      timeout: 604800
    })
    for (const facts of [factsOf(lead), factsOf(worker, false)])
      expect(JSON.parse(settingsFile(facts, places)).hooks).toEqual({
        SessionStart: [
          { matcher: "resume", hooks: [hook("WAKE_REFRESH_SECONDS=518400 /opt/board/scripts/wake.sh --hook")] }
        ],
        StopFailure: [{ hooks: [hook("/opt/board/scripts/wake.sh --hook")] }]
      })
  })

  test("the MCP file names the endpoint and the helper that reads the token, never the token", () => {
    const mcp = mcpFile({ url: "http://127.0.0.1:4181/mcp", tokenFile: "/t" }, places)
    expect(JSON.parse(mcp)).toEqual({
      mcpServers: {
        orchestration: {
          type: "http",
          url: "http://127.0.0.1:4181/mcp",
          headersHelper: "/opt/board/scripts/mcp-token.sh",
          alwaysLoad: true
        }
      }
    })
  })
})

describe("Codex", () => {
  const roots = ["/home/sample/.config/board", '/home/sample/work/a "quoted" dir']

  test("its profile file reads back, as TOML, as what was rendered", () => {
    const text = codexProfile(factsOf(lead), roots)
    expect(text.split("\n")[0]).toBe("# The runtime profile codex/lead v8 of sample-lead, written by launch.sh.")
    expect(Bun.TOML.parse(text)).toEqual({
      model_reasoning_effort: "medium",
      sandbox_mode: "workspace-write",
      approval_policy: {
        granular: {
          sandbox_approval: false,
          rules: false,
          skill_approval: false,
          request_permissions: false,
          mcp_elicitations: true
        }
      },
      developer_instructions: standing,
      sandbox_workspace_write: { network_access: true, writable_roots: roots },
      mcp_servers: {
        orchestration: {
          url: "http://127.0.0.1:4181/mcp",
          bearer_token_env_var: "BOARD_MCP_TOKEN",
          required: true,
          enabled_tools: toolsOf("lead"),
          tools: Object.fromEntries(toolsOf("lead").map((tool) => [tool, { approval_mode: "approve" }]))
        }
      }
    })
  })

  test("without its Board tools, no endpoint", () => {
    expect(Bun.TOML.parse(codexProfile(factsOf(worker, false), roots))).not.toHaveProperty("mcp_servers")
  })

  test("a new command line names its profile; a resumed one its session first", () => {
    const run = { model: Option.some("gpt-x"), cli: ["-c", "model_reasoning_effort=high"], prompt: Option.some("go") }
    expect(codexCommand({ ...run, begin: Begin.cases.New.make({ session: Option.none() }) }, worker.profile)).toEqual([
      "codex",
      "-p",
      "board-sample-fix",
      "-m",
      "gpt-x",
      "-c",
      "model_reasoning_effort=high",
      "go"
    ])
    expect(codexCommand({ ...run, begin: Begin.cases.Resume.make({ session }) }, worker.profile).slice(0, 5)).toEqual([
      "codex",
      "resume",
      session,
      "-p",
      "board-sample-fix"
    ])
  })
})

describe("Antigravity", () => {
  const leaves = (command: string) => OUTSIDE.some((rule) => new RegExp(rule, "u").test(command))

  test("a push and gh's pull request commands leave the sandbox, each whole", () => {
    for (const command of [
      "git push --no-verify origin fix",
      "cd /work/teapots-worktrees/fix && git push --no-verify -u origin HEAD:refs/heads/fix",
      "gh pr create --draft --head fix --title 'Tea for two' --body \"Green tea, it's hot.\n\n- one (a); #2\"",
      "gh pr create --head 'fix#12' --title Tea",
      "gh pr edit 12 --title 'More tea' --body ''",
      "gh pr view 12 --json title --jq .title",
      "cd /work/teapots-worktrees/fix && gh pr checks 12"
    ])
      expect([command, leaves(command)]).toEqual([command, true])
  })

  test("no other command does, nor one with another in it, a forced push, or a file's text", () => {
    for (const command of [
      "touch /x",
      "git push origin fix",
      "git push --no-verify origin fix; touch /x",
      "git push --no-verify origin fix && touch /x",
      "git push --no-verify origin fix\ntouch /x",
      "git push --no-verify origin fix | tee /x",
      "git push --no-verify origin fix > /x",
      "git push --no-verify origin $(touch /x)",
      'git push --no-verify origin "`touch /x`"',
      "GIT_SSH_COMMAND=x git push --no-verify origin fix",
      "git -c core.sshCommand=x push --no-verify origin fix",
      "git push --no-verify --receive-pack=x origin fix",
      "git push --no-verify --force origin fix",
      "git push --no-verify origin fix -f",
      "git push --no-verify origin +fix",
      "git push --no-verify origin :fix",
      "git push --no-verify origin ':fix'",
      "git push --no-verify git@example.com:x/y.git fix",
      "gh auth token",
      "gh api user",
      "gh pr merge 12",
      "gh pr create --title Tea --body Green",
      "gh pr create --head '' --title Tea --body Green",
      'gh pr create --head "" --title Tea --body Green',
      "gh pr create --head ' ' --title Tea --body Green",
      "gh pr create --head fix --repo sample/elsewhere",
      "gh pr create --head fix --body-file /x",
      "gh pr create --head fix -F /x",
      "gh pr edit 12 --base main",
      "gh pr edit 12 --repo sample/elsewhere --title Tea",
      "gh pr edit https://github.com/sample/elsewhere/pull/1 --title Tea",
      "gh pr view 12 --web"
    ])
      expect([command, leaves(command)]).toEqual([command, false])
  })

  test("a worker writes the worktrees and what a commit needs of their clone, never its hooks and config", () => {
    const { agentMode, enableTerminalSandbox, permissions } = JSON.parse(
      agySettings("/state/agents/sample-fix", "/home/sample", ["/home/sample/work/teapots-worktrees"])
    )
    // Without it `agy` deletes the command rules.
    expect(permissions.v2Migrated).toBe(true)
    expect({ agentMode, enableTerminalSandbox }).toEqual({ agentMode: "", enableTerminalSandbox: true })
    expect(permissions.allow).toContain("write_file(/home/sample/work/teapots-worktrees)")
    expect(permissions.allow).toContain("write_file(/home/sample/work/teapots/.git/objects)")
    expect(permissions.deny).toEqual([
      "write_file(/state/agents/sample-fix/project)",
      "write_file(/home/sample/work/teapots/.git/hooks)",
      "write_file(/home/sample/work/teapots/.git/config)"
    ])
  })

  test("its models come a line for each effort", async () => {
    const out = "sol-1-high\tSol 1 (High)\nsol-1-low\tSol 1 (Low)\nsol-team\tTeam (Sol)\n"
    const { models } = await Effect.runPromise(antigravity.models.read(out, Option.none()))
    expect(models).toEqual(Option.some([{ id: "sol-1", name: "Sol 1", efforts: ["high"] }]))
  })
})

test("after --, no spelling that switches a sandbox or the permissions off is taken", () => {
  const refused = {
    codex: [
      ["--yolo"],
      ["--dangerously-bypass-approvals-and-sandbox"],
      ["--approve-for-me"],
      ["--full-auto"],
      ["-s", "danger-full-access"],
      ["-sdanger-full-access"],
      ["--sandbox=danger-full-access"],
      ["-c", "sandbox_mode=danger-full-access"],
      ["--config", "sandbox_mode=danger-full-access"],
      ["--config=sandbox_mode=danger-full-access"],
      ["-csandbox_mode=danger-full-access"],
      ["-c", "sandbox_workspace_write={writable_roots=['/']}"],
      ["-c", "sandbox_workspace_write.writable_roots=['/']"],
      ["-c", "default_permissions=':danger-full-access'"],
      ["-c", " sandbox_mode=danger-full-access"],
      ["-c", "model_reasoning_effort=high", "--yolo"],
      ["-c"],
      ["--enable", "x"],
      ["--remote", "ws://127.0.0.1:1"],
      ["-C", "/"],
      ["--add-dir=/"],
      ["--dangerously-bypass-hook-trust"]
    ],
    claude: [
      ["--dangerously-skip-permissions"],
      ["--allow-dangerously-skip-permissions"],
      ["--permission-mode=bypassPermissions"],
      ["--settings={}"],
      ["--effort", "--dangerously-skip-permissions"],
      ["--effort=high"],
      ["--effort"],
      ["--add-dir", "/"],
      ["--setting-sources", "project,local"]
    ]
  } as const
  for (const runtime of ["codex", "claude"] as const)
    for (const args of refused[runtime])
      expect([args, Option.isSome(refusedCliArg(runtime, args))]).toEqual([args, true])
})

test("after --, the arguments in use are taken", () => {
  for (const [runtime, args] of [
    ["codex", ["-c", "model_reasoning_effort=low", "-c", "model_reasoning_effort=high"]],
    ["claude", ["--strict-mcp-config", "--effort", "xhigh"]]
  ] as const)
    expect([args, refusedCliArg(runtime, args)]).toEqual([args, Option.none()])
})

test("a TOML string escapes what TOML forbids in a basic string and JSON leaves alone", () => {
  expect(tomlString('a "b"\n')).toBe('"a \\"b\\"\\n"')
  expect(tomlString("del\u007f")).toBe('"del\\u007F"')
  expect(tomlString("lone \ud800 surrogate")).toBe('"lone � surrogate"')
  expect(tomlString("pair 😀")).toBe('"pair 😀"')
  expect(Bun.TOML.parse(`x = ${tomlString("del\u007f \ud800")}`)).toEqual({ x: "del\u007f �" })
})
