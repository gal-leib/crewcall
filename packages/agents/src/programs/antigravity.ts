/**
 * Antigravity, for workers only. `agy` takes one message a run, so the pane runs our own program (`agy.sh`, `apps/cli`'s
 * `AgyRunner`), which waits for the Board and starts `agy` for each message. This is what both say to `agy`: its
 * files, in the launches' folder, and its command line. The user's own settings file is not read: a run names the
 * worker's instead.
 */
import * as Path from "node:path"
import { BoardId, Channel } from "@orchestration/core/Ids"
import { Agent } from "@orchestration/core/LaunchRecord"
import { Effort } from "@orchestration/core/Levels"
import { Array, type Duration, Effect, FileSystem, Option, Record, Schema } from "effect"
import { Begin, flag, hours, jsonText, Percent, type Program, skillsOf, week, worktreesIn } from "../Program.ts"

/** An agent's files, in its folder. */
export const filesIn = (dir: string) => {
  // What `agy` loads: the worker cannot write it. It works beside it.
  const project = Path.join(dir, "project")
  return {
    settings: Path.join(dir, "settings.json"),
    /** What the pane's program reads (`Pane`). */
    pane: Path.join(dir, "pane.json"),
    /** The message in hand on `task`, until its run has ended: a follow-up's task is another. */
    message: (task: BoardId) => Path.join(dir, `message-${task}.txt`),
    work: Path.join(dir, "work"),
    project,
    standing: Path.join(project, ".agents/AGENTS.md"),
    mcp: Path.join(project, ".agents/mcp_config.json")
  }
}

export const Pane = Schema.fromJsonString(
  Schema.Struct({
    task: BoardId,
    channel: Channel,
    url: Schema.String,
    tokenFile: Schema.String,
    tools: Schema.Array(Schema.String)
  })
)
const paneFile = Schema.encodeSync(Pane)

/** Its Board tools, listed whole: `agy` otherwise names a server and leaves the model to look for its tools. */
export const mcpFile = ({ url, tools }: typeof Pane.Type, token: string) =>
  jsonText({
    mcpServers: {
      orchestration: {
        serverUrl: url,
        headers: { Authorization: `Bearer ${token}` },
        tools: Object.fromEntries(tools.map((tool) => [tool, { eager: true }]))
      }
    }
  })

// A plain word, quoted or not: nothing in it is run or expanded, and it is no option, forced push or deletion.
const WORD = String.raw`(?:[\w./@=,#][\w./:@=,#+-]*|"(?:[^-:+"$\x60\\][^"$\x60\\]*)?"|'(?:[^-:+'][^']*)?')`
const BRANCH = String.raw`(?:\w[\w./@#+-]*|"\w[\w./@#+-]*"|'\w[\w./@#+-]*')`
const CREATE = String.raw`(?: --(?:title|body|base) ${WORD}| --draft)*`
/**
 * The only commands that leave the sandbox, each whole: `agy` refuses every other one that asks to.
 * - A push runs no hook of its repo.
 * - The text of a pull request is taken inline only, as a file option could post any file the user can read. It is
 *   opened and edited in the folder's own repo, and `gh` pushes nothing for it, as `--head` names its branch.
 */
export const OUTSIDE = [
  String.raw`git push --no-verify(?: (?:-u|--set-upstream|--dry-run))* origin(?: ${WORD})*`,
  String.raw`gh pr create${CREATE} --head ${BRANCH}${CREATE}`,
  String.raw`gh pr edit(?: \d+)?(?: --(?:title|body) ${WORD})+`,
  String.raw`gh pr (?:view|checks|diff|list)(?: --(?:base|head|repo|json|jq|state|limit) ${WORD}| ${WORD})*`
].map((form) => String.raw`^(?:cd [\w./-]+ && )?${form}$`)

/** What a worker may do unasked, given the checkouts there are: nobody can approve anything else in a run. */
export const settingsFile = (dir: string, home: string, worktrees: ReadonlyArray<string>) => {
  const { work, project } = filesIn(dir)
  const clones = worktrees.map((folder) => `${folder.slice(0, -"-worktrees".length)}/.git`)
  const under = (names: ReadonlyArray<string>) => clones.flatMap((git) => names.map((name) => `${git}/${name}`))
  // `agy` hides from the sandbox, and does not read, what is in none of these: the sign-ins of `gh` and ssh, for one.
  const reads = ["work", ".agents", ".local/bin", ".local/share/mise", ".gitconfig", ".config/git"]
  return jsonText({
    // Not "auto", in which a command may leave the sandbox with no rule for it.
    agentMode: "",
    enableTerminalSandbox: true,
    toolPermission: "proceed-in-sandbox",
    trustedWorkspaces: [work, project],
    permissions: {
      allow: [
        "mcp(orchestration/*)",
        ...OUTSIDE.map((command) => `command(regex:${command})`),
        ...reads.map((name) => `read_file(${Path.join(home, name)})`),
        ...[...worktrees, ...under(["objects", "refs", "logs", "worktrees"])].map((path) => `write_file(${path})`)
      ],
      deny: [project, ...under(["hooks", "config"])].map((path) => `write_file(${path})`),
      // Without it `agy` 1.6.5 takes the file for an old one and deletes the command rules.
      v2Migrated: true
    },
    showFeedbackSurvey: false
  })
}

const LINES = `
On Antigravity: each message starts one run of yours, and nobody can approve anything in it. Your commands run in a sandbox with no network. Only these leave it (BypassSandbox): \`git push --no-verify origin <branch>\`, \`gh pr create --head <branch> --title … --body …\`, \`gh pr edit <number>\` with \`--title\` or \`--body\`, and \`gh pr view|checks|diff|list\`. One command at a time, after an optional \`cd <folder> &&\`, with long options, the text inline, and no $, backslash or backtick in double quotes. The push skips the repo's own \`pre-push\` hook: in a repo that has one, \`ask_lead\` before you push. A step that is refused ends your run: do not try it another way, \`ask_lead\`. \`board reply --attach\` does not work here: name the file's whole path in your reply, and the lead attaches it. End your run when you wait: the next message comes by itself.
`

const Usage = Schema.fromJsonString(
  Schema.Struct({
    command: Schema.Struct({
      data: Schema.Struct({
        groups: Schema.Array(
          Schema.Struct({
            buckets: Schema.Array(
              Schema.Struct({
                window: Schema.String,
                remaining_fraction: Schema.OptionFromOptionalKey(Schema.Finite),
                reset_time: Schema.OptionFromOptionalKey(Schema.DateTimeUtcFromString)
              })
            ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])))
          })
        )
      })
    })
  })
)
const spans: Readonly<Record<string, Duration.Duration>> = { weekly: week, "5h": hours }

// A line for each effort of a model, `sample-high<tab>Sample (High)`: a launch names the model and the effort apart.
const decodeModel = Schema.decodeUnknownOption(
  Schema.TemplateLiteralParser([Schema.NonEmptyString, "-", Effort, "\t", Schema.String, " (", Schema.String, ")"])
)

export const antigravity: Program = {
  leads: false,
  takes: new Map([["--effort", { said: "--effort <level>", value: Option.some(/^[a-z]+$/u) }]]),
  // Claude's switch for a start without connectors.
  argsFrom: (cli) => cli.filter((arg) => arg !== "--strict-mcp-config"),
  resumable: (cli) => ({ cli, left: Option.none() }),
  effort: (effort) => ["--effort", effort],
  skill: (name, home) => `${skillsOf(home)}/${name}/SKILL.md (read it)`,
  fixesSession: false,
  // The pane's program looks for the endpoint before each run, and tries again later.
  needsTools: false,
  waitsInTurn: [],
  // The pane's program asks `agy usage` and says it on the task.
  limitIn: () => Option.none(),
  // With no message it only listens.
  restarted: Option.none(),
  conversation: (session, home) =>
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.exists(Path.join(home, "antigravity-cli/conversations", `${session}.db`))
    ).pipe(Effect.orElseSucceed(() => true)),
  folder: (profile, { state }) => Path.join(state, "agents", profile),
  sessionFlags: ["--conversation"],
  // Its environment says whose it is.
  launched: Option.none,
  names: () => false,
  open: Effect.fnUntraced(function* (facts, { begin, model, cli, prompt }, desk) {
    const { places, write, refuse } = desk
    const { agent, standing, tools } = facts
    if (!Agent.guards.worker(agent)) return yield* refuse("Antigravity runs workers only")
    const mcp = yield* Option.match(facts.mcp, {
      onNone: () => refuse("an Antigravity worker works only through its Board tools, and it would have none"),
      onSome: Effect.succeed
    })
    const fs = yield* FileSystem.FileSystem
    const dir = antigravity.folder(agent.profile, places)
    const files = filesIn(dir)
    const worktrees = yield* worktreesIn(places.home)
    yield* Effect.forEach([files.work, Path.dirname(files.mcp)], (path) =>
      fs.makeDirectory(path, { recursive: true, mode: 0o700 }).pipe(Effect.ignore)
    )
    yield* write(files.settings, settingsFile(dir, places.home, worktrees))
    yield* write(files.standing, `${standing}${LINES}`)
    yield* write(files.pane, paneFile({ ...mcp, task: agent.task, channel: agent.channel, tools }))
    const session = Begin.match(begin, { New: () => Option.none(), Resume: ({ session }) => Option.some(session) })
    const argv = [
      `${places.scripts}/agy.sh`,
      dir,
      ...flag("--conversation", session),
      ...flag("--model", model),
      ...cli,
      ...flag("--", prompt)
    ]
    return { argv, wrap: [], env: {} }
  }),
  models: {
    args: ["models"],
    // A worker does not read the user's own settings.
    settings: Option.none,
    parse: Option.none,
    read: (out, standard) => {
      const lines = Array.getSomes(out.split("\n").map((line) => decodeModel(line)))
      const models = Object.values(Array.groupBy(lines, ([id]) => id)).map((all) => ({
        id: all[0][0],
        name: all[0][4],
        efforts: all.map(([, , effort]) => effort)
      }))
      return Effect.succeed({ models: Option.liftPredicate(models, Array.isReadonlyArrayNonEmpty), standard })
    }
  },
  allowance: {
    args: ["usage", "--json"],
    parse: (text) =>
      Array.getSomes(
        Option.toArray(Schema.decodeOption(Usage)(text))
          .flatMap(({ command }) => command.data.groups)
          .flatMap(({ buckets }) => buckets)
          .map((one) =>
            Option.all({
              span: Record.get(spans, one.window),
              percent: Option.flatMap(one.remaining_fraction, (left) => Schema.decodeOption(Percent)((1 - left) * 100)),
              resets: one.reset_time
            })
          )
      )
  }
}
