/**
 * Which of the board CLI's command lines write on the Board without naming a profile (`--as`), read as the CLI reads
 * them. Node loads this into the CLI's own process, so it imports no Effect: that alone takes about 0.3 s.
 */
import { parseArgs } from "node:util"
import { type CliCommand, commands, options } from "@vercel/board/cli/commands"

/** The board CLI's commands that write, by name, and for a group, its subcommands that do. */
const writes: Readonly<Record<string, true | ReadonlySet<string>>> = {
  post: true,
  reply: true,
  edit: true,
  delete: true,
  react: true,
  label: true,
  schedule: true,
  conformance: true,
  tasks: new Set([
    "create",
    "claim",
    "run",
    "renew",
    "release",
    "complete",
    "fail",
    "block",
    "unblock",
    "reopen",
    "assign",
    "needs",
    "cancel"
  ]),
  channels: new Set(["create", "rename"]),
  schemas: new Set(["create"]),
  grants: new Set(["create", "update", "revoke"]),
  inbox: new Set(["follow", "unfollow", "add", "remove", "mark", "snooze", "unsnooze"]),
  sources: new Set(["join"])
}

const named = (all: ReadonlyArray<CliCommand>, word = "") =>
  all.find((command) => command.name === word || command.aliases?.includes(word))

const parse = (args: Array<string>, own: ReadonlyArray<CliCommand> = []) =>
  parseArgs({
    args,
    allowPositionals: true,
    strict: false,
    // A command's own reading of an option goes first: `--claim` takes a value in `grants`, and none in `tasks`.
    options: {
      ...options,
      ...Object.fromEntries(own.flatMap((command) => command.options).map((option) => [option.name, option]))
    }
  })

/** Why the CLI's arguments are refused, or `undefined`: a write that names no profile. */
export const refusal = (args: Array<string>): string | undefined => {
  const known = named(commands, parse(args).positionals[0])
  if (known === undefined) return undefined
  const { positionals, values } = parse(args, [known, ...(known.subcommands ?? [])])
  if (values.help === true || (typeof values.as === "string" && values.as !== "")) return undefined
  // `sources <key> join` names its key first.
  const sub = named(known.subcommands ?? [], positionals[known.argumentsBeforeSubcommand ? 2 : 1])?.name ?? ""
  const rule = writes[known.name]
  // A sync and a typing are written by the same words that list them, with more after.
  const direct =
    rule === true ||
    (known.name === "sync" && positionals.length >= 3) ||
    (known.name === "typing" && positionals.length >= 2 && sub !== "list")
  if (!direct && rule?.has(sub) !== true) return undefined
  return (
    `\`board ${direct ? known.name : `${known.name} ${sub}`}\` writes with no profile: on the Board it would be ` +
    "the director's own words, and the app shows it as theirs. Write as your profile: BOARD_PROFILE=<profile> board … (or --as " +
    "<profile>); a lead uses the orchestration MCP tools for its steps. Only when the director asks you to write as " +
    "them: BOARD_OWNER=1 board …"
  )
}
