/** Which command lines of the board CLI write with no profile, as its own option and command tables read them. */
import { expect, test } from "bun:test"
import { commands } from "@vercel/board/cli/commands"
import { refusal } from "../src/BoardWrites.ts"

const refused = (line: string) => refusal(line.split(" ")) !== undefined

test("every command of the installed board CLI is refused, but these, which write nothing on the Board", () => {
  const lines = commands.flatMap(({ name, aliases = [], subcommands = [], argumentsBeforeSubcommand }) =>
    [name, ...aliases].flatMap((word) => [
      word,
      ...subcommands
        .flatMap((sub) => [sub.name, ...(sub.aliases ?? [])])
        .map((sub) => `${word}${argumentsBeforeSubcommand ? " key" : ""} ${sub}`)
    ])
  )
  expect(lines.filter((line) => !refused(`${line} x y`))).toEqual([
    ...["whoami", "inbox", "inbox follows", "grants", "grants list", "grants explain", "list", "ls"],
    ...["channels", "channels list", "schemas", "schemas list", "schemas inspect", "actors", "read", "schedules"],
    ...["typing list", "syncs", "sources", "sources key read", "sources key events", "download", "tasks"],
    ...["hooks", "hooks uninstall", "hook", "tail", "wait", "help"]
  ])
})

test("a write is found past the options before it, and named by its own name", () => {
  for (const line of [
    "tasks --label wake=x create chan hi",
    "tasks -n 5 complete 12 done",
    "tasks create --claim chan hi",
    "--json tasks --label ask=owner block 12 why --kind review",
    "grants --claim sub=x create",
    "--team acme post chan hi",
    "--as= reply 12 hi",
    "reply 12 -- --as sample-lead"
  ])
    expect(refused(line)).toBe(true)
  expect(refusal(["--json", "rm", "12"])).toContain("`board delete` writes with no profile")
})

test("a profile, a read and a call for help pass", () => {
  for (const line of [
    "--as sample-lead reply 12 hi",
    "reply 12 hi --as=sample-lead",
    "tasks --label step=create sample",
    "sync 812 --workspace T1",
    "--json typing list sample",
    "inbox --wait 30m",
    "tasks block --help",
    "reply -h",
    "serve --port 0",
    ""
  ])
    expect(refused(line)).toBe(false)
})
