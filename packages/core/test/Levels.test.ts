import { expect, test } from "bun:test"
import { Schema } from "effect"
import * as Levels from "../src/Levels.ts"

const a = { runtime: "claude", model: "a" } as const
const b = { runtime: "claude", model: "b" } as const
const x = { runtime: "codex", model: "x", effort: "xhigh" } as const
const own = { runtime: "claude" } as const

const start = Schema.decodeSync(Levels.Levels)({
  "on-demand": { effort: "xhigh", models: [b] },
  hard: { models: [a, x, own] },
  simple: { models: [b] }
})
const entryOf = Schema.decodeSync(Levels.Entry)

/** What a level holds after a move. */
const modelsIn = (
  level: Levels.Level,
  entry: typeof Levels.Entry.Encoded,
  ...[from, to, before]: [from: Levels.Where, to: Levels.Where, before?: number]
) => Schema.encodeSync(Levels.Levels)(Levels.move(start, entryOf(entry), from, to, before))[level]?.models

test("a model goes above another or last, and once in a level", () => {
  expect(modelsIn("hard", b, "unused", "hard")).toEqual([a, x, own, b])
  expect(modelsIn("hard", b, "unused", "hard", 1)).toEqual([a, b, x, own])
  expect(modelsIn("hard", own, "hard", "hard", 0)).toEqual([own, a, x])
  expect(modelsIn("hard", a, "hard", "hard")).toEqual([x, own, a])
  // Dropped on itself.
  expect(modelsIn("hard", x, "hard", "hard", 1)).toEqual([a, x, own])
})

test("a move takes the model's effort along and leaves the first level; one that has it only loses it there", () => {
  expect(modelsIn("simple", x, "hard", "simple", 0)).toEqual([x, b])
  expect(modelsIn("hard", x, "hard", "simple", 0)).toEqual([a, own])
  expect(modelsIn("simple", b, "on-demand", "simple", 0)).toEqual([b])
  expect(modelsIn("on-demand", b, "on-demand", "simple", 0)).toEqual([])
})

test("an emptied On demand is as if the file never had it; no file empties another level", () => {
  expect(Levels.move(start, entryOf(b), "on-demand", "unused")["on-demand"]).toEqual(Levels.standingLevels["on-demand"])
  expect(() => Schema.decodeSync(Levels.Levels)({ simple: { models: [] } })).toThrow()
})

test("no level starts with Antigravity: the director adds it", () => {
  for (const level of Levels.Level.literals)
    expect(Levels.standingLevels[level].models.map(({ runtime }) => runtime)).not.toContain("antigravity")
})
