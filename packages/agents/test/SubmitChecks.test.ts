/**
 * The checks a repo lists and a worker's report of them (SubmitChecks.ts): what a report leaves out, the refusal and
 * the section the lead reads, and this repo's own list.
 */
import { describe, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { Array, Effect, Option, Schema } from "effect"
import { ChecksInput, decodeChecksFile, FILE, Gap, gaps, refusal, type RepoList, section } from "../src/SubmitChecks.ts"

const lint = { name: "lint", how: "bun run lint", when: Option.none() }
const list: RepoList = {
  repo: "acme/demo",
  branch: "main",
  checks: [
    lint,
    { name: "test", how: "bun test", when: Option.none() },
    { name: "e2e", how: "bun run e2e", when: Option.some("a change to the core path") }
  ]
}
const decodeReport = Schema.decodeUnknownSync(ChecksInput)
const report = (...checks: ReadonlyArray<Record<string, string>>) => decodeReport(checks)
const passed = (name: string) => ({ name, outcome: "passed" })
const notNeeded = (name: string) => ({ name, outcome: "not needed", note: "docs only" })

describe("gaps", () => {
  test("every listed check reported, a conditional one not needed: none", () => {
    expect(gaps(report(passed("lint"), passed("test"), notNeeded("e2e")), [list])).toEqual([])
  })

  test("listed checks left out: Missing, by repo and branch", () => {
    expect(gaps(report(passed("lint")), [list])).toEqual([
      Gap.cases.Missing.make({ repo: "acme/demo", branch: "main", names: ["test", "e2e"] })
    ])
  })

  test("not needed on a check for every change: Required", () => {
    expect(gaps(report(passed("lint"), notNeeded("test"), notNeeded("e2e")), [list])).toEqual([
      Gap.cases.Required.make({ repo: "acme/demo", branch: "main", names: ["test"] })
    ])
  })

  test("a name no list has: Unlisted; with no list at all, any report stands", () => {
    const typo = report(passed("lint"), passed("tests"), passed("test"), passed("e2e"))
    expect(gaps(typo, [list])).toEqual([Gap.cases.Unlisted.make({ names: ["tests"] })])
    expect(gaps(typo, [])).toEqual([])
    expect(gaps([], [])).toEqual([])
  })

  test("two repos: each one's list is checked", () => {
    const other: RepoList = {
      repo: "acme/web",
      branch: "trunk",
      checks: [lint, { name: "build", how: "make", when: Option.none() }]
    }
    expect(gaps(report(passed("lint"), passed("test"), notNeeded("e2e")), [list, other])).toEqual([
      Gap.cases.Missing.make({ repo: "acme/web", branch: "trunk", names: ["build"] })
    ])
  })
})

describe("words", () => {
  test("the refusal names each gap and that nothing was written", () => {
    expect(
      refusal([
        Gap.cases.Missing.make({ repo: "acme/demo", branch: "main", names: ["test", "e2e"] }),
        Gap.cases.Unlisted.make({ names: ["tests"] })
      ])
    ).toBe(
      "acme/demo lists checks on main you did not report: test, e2e. Run them and report each; no list has tests: " +
        "use the name the list gives. Nothing was written"
    )
  })

  test("the section the lead reads: each check by name, its outcome and its note", () => {
    expect(section(report({ ...passed("lint"), note: "2 fixed" }, notNeeded("e2e")))).toBe(
      "**Checks**\n- e2e: not needed (docs only)\n- lint: passed (2 fixed)"
    )
  })
})

describe("the report's input", () => {
  test("not needed without a note, or a check twice, is refused", () => {
    expect(() => report({ name: "e2e", outcome: "not needed" })).toThrow("a note on a check not needed")
    expect(() => report(passed("lint"), passed("lint"))).toThrow("each check once")
    expect(() => report({ name: "lint", outcome: "failed" })).toThrow()
    expect(() => report({ name: "Lint", outcome: "passed" })).toThrow("a check's name")
  })
})

describe("this repo's list", () => {
  const root = Path.join(import.meta.dir, "../../..")
  const read = (file: string) => Fs.readFileSync(Path.join(root, file), "utf8")

  test("decodes, and its e2e check is for the core path as AGENTS.md words it", async () => {
    const file = await Effect.runPromise(decodeChecksFile(read(FILE)))
    const when = Option.getOrThrow(
      Option.flatMap(
        Array.findFirst(file.checks, (check) => check.name === "e2e"),
        (check) => check.when
      )
    )
    const words = (text: string) => text.replace(/\s+/g, " ")
    expect(words(read("AGENTS.md"))).toContain(words(when))
    expect(file.checks.map((check) => check.name)).toEqual([
      "lint",
      "typecheck",
      "test",
      "test-integration",
      "code-review",
      "effect-bar",
      "simplify",
      "e2e"
    ])
  })
})
