import { expect, test } from "bun:test"
import type { Allowance } from "@orchestration/core"
import type { Runtime } from "@orchestration/core/LaunchRecord"
import { DateTime, Effect, Option, Result } from "effect"
import * as Levels from "../src/Levels.ts"

const chosen = (
  file: unknown,
  level: Levels.Level,
  named: { byLead?: Runtime; byDirector?: Runtime; model?: string } = {},
  allowances: Partial<Record<Runtime, Allowance.Allowance>> = {}
) =>
  Levels.decode(JSON.stringify(file)).pipe(
    Effect.flatMap((levels) =>
      Levels.choose(
        levels,
        level,
        {
          byDirector: Option.fromUndefinedOr(named.byDirector),
          byLead: Option.fromUndefinedOr(named.byLead),
          model: Option.fromUndefinedOr(named.model)
        },
        {
          claude: Option.fromUndefinedOr(allowances.claude),
          codex: Option.fromUndefinedOr(allowances.codex),
          antigravity: Option.fromUndefinedOr(allowances.antigravity)
        }
      )
    ),
    Effect.map(({ runtime, model, effort }) => [runtime, Option.getOrElse(model, () => "default"), effort].join(" ")),
    Effect.result,
    Effect.map(Result.getOrElse(({ message }) => message)),
    Effect.runPromise
  )

test("without the file: every CLI on its own model, Claude first, hard at high effort, the others at medium", async () => {
  expect(await chosen({}, "hard")).toBe("claude default high")
  expect(await chosen({}, "normal")).toBe("claude default medium")
  expect(await chosen({}, "simple", { byLead: "codex" })).toBe("codex default medium")
  expect(await chosen({ hard: { effort: "xhigh" } }, "hard", { byLead: "codex" })).toBe("codex default xhigh")
})

test("a level's first entry, or its first of the CLI named, whose own effort beats the level's", async () => {
  const file = {
    hard: {
      models: [
        { runtime: "codex", model: "sample-a", effort: "xhigh" },
        { runtime: "claude", model: "sample-b" },
        { runtime: "claude", model: "sample-c" }
      ]
    }
  }
  expect(await chosen(file, "hard")).toBe("codex sample-a xhigh")
  expect(await chosen(file, "hard", { byLead: "claude" })).toBe("claude sample-b high")
  // A model the lead names runs as the list has it, or else at the level's own effort.
  expect(await chosen(file, "hard", { model: "sample-c" })).toBe("claude sample-c high")
  expect(await chosen(file, "hard", { model: "sample-a", byLead: "codex" })).toBe("codex sample-a xhigh")
  expect(await chosen(file, "hard", { model: "other", byLead: "codex" })).toBe("codex other high")
})

test("a CLI the level leaves out is refused to the lead, and is the director's to pick", async () => {
  const file = { normal: { models: [{ runtime: "claude", model: "sample-a" }] } }
  expect(await chosen(file, "normal", { byLead: "codex" })).toBe(
    "normal work runs on Claude only, as the director set it"
  )
  expect(await chosen(file, "normal", { byLead: "codex", model: "sample-b" })).toContain("runs on Claude only")
  expect(await chosen(file, "normal", { byDirector: "codex" })).toBe("codex default medium")
  expect(await chosen(file, "normal", { byDirector: "claude" })).toBe("claude sample-a medium")
})

test("nothing is on demand until the file says what", async () => {
  expect(await chosen({}, "on-demand")).toBe("nothing is on demand")
  expect(await chosen({ "on-demand": { models: [] } }, "on-demand")).toBe("nothing is on demand")
  const file = { "on-demand": { effort: "xhigh", models: [{ runtime: "claude", model: "sample-a" }] } }
  expect(await chosen(file, "on-demand")).toBe("claude sample-a xhigh")
})

test("a file that does not fit is refused: an empty list, an effort below medium, a name that is none of its own", async () => {
  for (const file of [
    { hard: { models: [] } },
    { hard: { effort: "low" } },
    { hard: { models: [{ runtime: "claude", effort: "low" }] } },
    { hard: { models: [{ runtime: "gpt" }] } },
    { hardest: {} }
  ])
    expect([file, Option.isNone(await Effect.runPromise(Effect.option(Levels.decode(JSON.stringify(file)))))]).toEqual([
      file,
      true
    ])
})

const resets = DateTime.makeUnsafe("2026-01-08T09:00:00Z")
/** A program with `left` percent of its week, `ahead` percent of the week to come, and perhaps `hours` percent of its 5 hours. */
const left = (week: number, ahead: number, hours?: number): Allowance.Allowance => ({
  week: { left: week, ahead, resets },
  hours: Option.map(Option.fromUndefinedOr(hours), (percent) => ({ left: percent, ahead: 50, resets }))
})

test("the program that would leave the most of its week unused comes first", async () => {
  const wasting = { claude: left(40, 28), codex: left(90, 33) }
  expect(await chosen({}, "hard", {}, wasting)).toBe("codex default high")
  // The other way round the list's first is it.
  expect(await chosen({}, "hard", {}, { claude: left(90, 33), codex: left(40, 28) })).toBe("claude default high")
  // Only among the level's own models, the first of that program, with its own effort.
  expect(await chosen({ hard: { models: [{ runtime: "claude" }] } }, "hard", {}, wasting)).toBe("claude default high")
  const two = ["sample-a", "sample-b"].map((model) => ({ runtime: "codex", model, effort: "xhigh" }))
  expect(await chosen({ hard: { models: [{ runtime: "claude" }, ...two] } }, "hard", {}, wasting)).toStartWith(
    "codex sample-a xhigh"
  )
})

test("a program with 10% or less left of its week or its 5 hours comes last; when all are, the list's order stands", async () => {
  expect(await chosen({}, "hard", {}, { claude: left(10, 1), codex: left(30, 90) })).toBe("codex default high")
  expect(await chosen({}, "hard", {}, { claude: left(90, 10, 4), codex: left(30, 90) })).toBe("codex default high")
  expect(await chosen({}, "hard", {}, { claude: left(11, 90), codex: left(9, 1) })).toBe("claude default high")
  expect(await chosen({}, "hard", {}, { claude: left(3, 90), codex: left(9, 1) })).toBe("claude default high")
})

test("within 5 points, or with a number missing, the list's order stands", async () => {
  expect(await chosen({}, "hard", {}, { claude: left(50, 50), codex: left(55, 50) })).toBe("claude default high")
  expect(await chosen({}, "hard", {}, { claude: left(50, 50), codex: left(56, 50) })).toStartWith("codex")
  expect(await chosen({}, "hard", {}, { codex: left(90, 10) })).toBe("claude default high")
  expect(await chosen({}, "hard", {}, { claude: left(8, 50) })).toBe("claude default high")
})

test("a program or model that is named wins, whatever is left of it", async () => {
  const wasting = { claude: left(5, 50), codex: left(90, 10) }
  expect(await chosen({}, "hard", { byLead: "claude" }, wasting)).toBe("claude default high")
  expect(await chosen({}, "hard", { byDirector: "claude" }, wasting)).toBe("claude default high")
  expect(await chosen({}, "hard", { model: "sample-a" }, wasting)).toBe("claude sample-a high")
})

test("Antigravity with no number, as when it is missing or signed out, comes after any other", async () => {
  const file = (...list: ReadonlyArray<Runtime>) => ({ hard: { models: list.map((runtime) => ({ runtime })) } })
  expect(await chosen(file("antigravity", "codex"), "hard")).toBe("codex default high")
  expect(await chosen(file("antigravity", "codex"), "hard", {}, { codex: left(4, 50) })).toBe("codex default high")
  expect(await chosen(file("antigravity"), "hard")).toBe("antigravity default high")
  expect(await chosen(file("antigravity", "codex"), "hard", {}, { antigravity: left(90, 50) })).toBe(
    "antigravity default high"
  )
  // Claude's and Codex's number may only be not written yet: their place stays.
  expect(await chosen(file("claude", "codex"), "hard", {}, { codex: left(90, 50) })).toBe("claude default high")
})
