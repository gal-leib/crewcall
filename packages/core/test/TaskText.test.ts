import { expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { taskFormat } from "../src/Labels.ts"
import { encode, resultOf, TaskText, taskText } from "../src/TaskText.ts"
import { task } from "./fixtures.ts"

test("literal titles and briefs survive the Board text format", () => {
  const read = (text: string) => taskText({ id: "42", labels: taskFormat, text })
  for (const title of ["#123 iOS", "Review: fix", "x".repeat(158) + "🚀a"]) {
    for (const brief of ["", "  first\r\n\nlast\n"]) {
      const input = TaskText.make({ title, brief })
      expect(read(encode(input))).toEqual(input)
    }
  }
  expect(read("  \r\nBody")).toEqual({ title: "#42", brief: "Body" })
  for (const title of ["", "  ", "a\nb", "a\rb"]) {
    expect(Schema.is(TaskText)({ title, brief: "" })).toBe(false)
  }
})

test("unmarked and unknown formats keep legacy display", () => {
  for (const labels of [{}, { "task-format": "unknown" }]) {
    expect(taskText({ id: "42", labels, text: "\r\n# Task: Review: fix\r\n  Body\n" })).toEqual({
      title: "Fix",
      brief: "Body"
    })
  }
})

test("a result in land's old words reads as one it writes now", () => {
  const read = (result: string) => resultOf(task("completed", { result }))
  expect(read("Landed: #12 merged as 0a1b2c3; #13 merged as 4d5e6f7; deployed and healthy")).toEqual(
    Option.some("Merged and live: #12, #13")
  )
  expect(read("#12 merged as 0a1b2c3: the export is typed.")).toEqual(
    Option.some("#12 merged as 0a1b2c3: the export is typed.")
  )
})
