import { describe, expect, test } from "bun:test"
import { Array, Option, Schema } from "effect"
import { ProjectPage, TaskPage } from "../src/Pages.ts"
import * as Sample from "../src/Sample.ts"
import { askedIn, Today } from "../src/Today.ts"

const now = Date.parse("2026-12-02T12:00:00.000Z")
const words = (text: string) => text.trim().split(/\s+/).length
const sentences = (text: string) => text.split(/(?<=[.!?])\s+/).length

describe("sample", () => {
  for (const scenario of Sample.Scenario.literals) {
    test(`${scenario}: every page encodes with its schema`, () => {
      const sample = Sample.make(scenario, now)
      expect(() => Schema.encodeSync(Today)(sample.today)).not.toThrow()
      for (const page of sample.projects.values()) expect(() => Schema.encodeSync(ProjectPage)(page)).not.toThrow()
      for (const page of sample.tasks.values()) expect(() => Schema.encodeSync(TaskPage)(page)).not.toThrow()
    })
  }

  test("empty: nothing waits, and what got done is listed", () => {
    const { today } = Sample.make("empty", now)
    expect(today.asks).toEqual([])
    expect(today.completed).not.toEqual([])
  })

  test("trimmed: recipes' note and question fit the format's limits", () => {
    const sample = Sample.make("trimmed", now)
    const recipes = sample.projects.get("recipes")
    const note = recipes?.project.note
    if (note?._tag !== "Structured") throw new Error("expected a structured note")
    expect(words(note.direction)).toBeLessThanOrEqual(30)
    expect(note.stuck.length).toBeLessThanOrEqual(2)
    for (const line of note.stuck) expect(words(line)).toBeLessThanOrEqual(15)
    expect(words(note.next ?? "")).toBeLessThanOrEqual(20)
    expect(sentences(note.next ?? "")).toBe(1)

    const question = Array.findFirst(sample.today.asks, (ask) => askedIn(ask.body)).pipe(Option.getOrNull)?.questions[0]
    if (!question) throw new Error("expected the kitchen question")
    expect(words(question.question)).toBeLessThanOrEqual(12)
    expect(words(question.why ?? "")).toBeLessThanOrEqual(20)
    expect(question.options.length).toBeGreaterThanOrEqual(2)
    expect(question.options.length).toBeLessThanOrEqual(3)
    for (const option of question.options) {
      expect(words(option.name)).toBeLessThanOrEqual(5)
      expect(words(option.happens ?? "")).toBeLessThanOrEqual(20)
      expect(words(option.cost ?? "")).toBeLessThanOrEqual(15)
    }
    expect(words(question.recommendation?.reason ?? "")).toBeLessThanOrEqual(15)
    for (const line of [...question.know, ...question.dontKnow]) expect(words(line)).toBeLessThanOrEqual(15)
  })

  test("verbatim: recipes' words overflow the limits", () => {
    const sample = Sample.make("verbatim", now)
    const note = sample.projects.get("recipes")?.project.note
    if (note?._tag !== "Structured") throw new Error("expected a structured note")
    expect(words(note.stuck[0] ?? "")).toBeGreaterThan(15)
    const question = Array.findFirst(sample.today.asks, (ask) => askedIn(ask.body)).pipe(Option.getOrNull)?.questions[0]
    expect(words(question?.options[0]?.name ?? "")).toBeGreaterThan(5)
  })
})
