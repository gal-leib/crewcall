import { expect, test } from "bun:test"
import { BoardError } from "@orchestration/core/BoardError"
import { type Effort, Levels, type Program } from "@orchestration/core/Levels"
import { DateTime, Effect, Option, Schema } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { NoteWindow, Outbox, OutboxMessage, saveLevels } from "../src/client/outbox.ts"
import { ModelsPage } from "../src/client/pages/ModelsPage.ts"
import { SaveLevels } from "../src/client/queries.ts"

const levels = Schema.decodeSync(Levels)({
  hard: {
    effort: "xhigh",
    models: [
      { runtime: "claude", model: "a" },
      { runtime: "codex", model: "gone" }
    ]
  },
  normal: { models: [{ runtime: "claude" }] },
  simple: { models: [{ runtime: "claude", model: "b" }] }
})
const model = (id: string, efforts: ReadonlyArray<Effort>) => ({ id, name: `Sample ${id}`, efforts })

const programs: ReadonlyArray<Program> = [
  {
    runtime: "claude",
    models: Option.some([
      model("a", ["medium", "high"]),
      model("b", []),
      ...["c", "d", "e", "f"].map((id) => model(id, ["medium"]))
    ]),
    standard: Option.some("c"),
    allowance: Option.none(),
    installed: true
  },
  { runtime: "codex", models: Option.none(), standard: Option.none(), allowance: Option.none(), installed: false }
]

const scene = Effect.map(HtmlScene.make(ModelsPage, {}), (s) => s.given((model) => model, { levels, programs }))

const button = (name: string) => HtmlLocator.role("button", { name })
const select = (name: string) => HtmlLocator.role("combobox", { name })
const a = { runtime: "claude", model: "a" } as const
const b = { runtime: "claude", model: "b" } as const
const gone = { runtime: "codex", model: "gone" } as const
const d = { runtime: "claude", model: "d" } as const

test("the default goes by its model's name, one not listed by its saved name, and a level keeps its last model", () =>
  Effect.gen(function* () {
    const s = yield* scene
    s.expect(button("Claude Default (Sample c)")).toExist()
    s.expect(button("Codex gone")).toExist()
    s.expect(Locator.text("Codex did not list its models. What is saved for it stays.")).toExist()
    s.expect(select("On demand: effort")).toBeDisabled()
    s.expect(button("Remove Sample a from Hard")).toExist()
    s.expect(button("Remove Sample b from Simple")).toBeAbsent()
    s.click(button("Claude Sample b")).expect(button("Simple")).toBeDisabled()
    // Both rows of a model that a hand-edited file has twice would go at once.
    const twice = {
      ...levels,
      simple: { ...levels.simple, models: [...levels.simple.models, ...levels.simple.models] }
    }
    s.given((model) => model, { levels: twice, programs })
    s.expect(button("Remove Sample b from Simple")).toBeAbsent()
  }).pipe(Effect.scoped, Effect.runSync))

/** The page with the Outbox that saves for it: `pass` hands over what the page sent. */
const withOutbox = Effect.gen(function* () {
  const s = yield* scene
  const outbox = yield* Story.make(Outbox, {})
  const pass = () => {
    for (const { message } of s.current.sent) {
      if (!OutboxMessage.guards.ChangedLevels(message)) throw new Error("not of the levels")
      outbox.send(message)
      s.sent(Outbox, message)
    }
    return outbox
  }
  return { s, pass }
})

test("Add model, an effort, a tap, a drop and a removal each save the levels they leave, over the ones read", () =>
  Effect.gen(function* () {
    const { s, pass } = yield* withOutbox
    const saves = (some: Partial<typeof Levels.Encoded>) => {
      const next = Schema.decodeSync(Levels)({ ...Schema.encodeSync(Levels)(levels), ...some })
      const outbox = pass()
        .expectExact(saveLevels({ read: levels, levels: next }))
        .resolve(SaveLevels, levels)
      outbox.resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: outbox.model.note?.key ?? "" }))
    }

    s.change(select("Add a model to Simple"), "claude d")
    saves({ simple: { effort: "medium", models: [b, d] } })

    s.change(select("Effort of Sample a"), "high")
    saves({ hard: { effort: "xhigh", models: [{ ...a, effort: "high" }, gone] } })

    s.click(button("Claude Sample a")).click(button("↓ Move down"))
    saves({ hard: { effort: "xhigh", models: [gone, a] } })

    s.drop(button("Claude Default (Sample c)"), {
      data: { "application/x-model": JSON.stringify({ entry: a, where: "hard" }) }
    })
    saves({
      hard: { effort: "xhigh", models: [gone] },
      normal: { effort: "medium", models: [a, { runtime: "claude" }] }
    })

    s.click(button("Remove Sample a from Hard"))
    saves({ hard: { effort: "xhigh", models: [gone] } })
  }).pipe(Effect.scoped, Effect.runSync))

test("the bar says a save went through for a moment, and one that failed until it is dismissed", () =>
  Effect.gen(function* () {
    const { s, pass } = yield* withOutbox
    s.click(button("Remove Sample a from Hard"))
    const { note } = pass().resolve(SaveLevels, levels).keepPending(NoteWindow).model
    expect(note).toMatchObject({ ok: true })
    s.click(button("Remove Sample a from Hard"))
    pass()
      .fail(SaveLevels, new BoardError({ operation: "levels", message: "they changed" }))
      // The window of the first one ends.
      .resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: note?.key ?? "" }))
      .check(({ model }) => expect(model.failures).toMatchObject([{ text: "Models not saved: they changed" }]))
  }).pipe(Effect.scoped, Effect.runSync))

test("what is left: the week, or the window nearly used up, and a program with no number", () =>
  Effect.gen(function* () {
    const s = yield* scene
    const window = (left: number) => ({ left, ahead: 50, resets: DateTime.makeUnsafe("2026-01-08T09:00:00Z") })
    const withAllowance = (hours: number) =>
      programs.map((one) =>
        one.runtime === "claude"
          ? { ...one, allowance: Option.some({ week: window(41.6), hours: Option.some(window(hours)) }) }
          : one
      )
    s.given((model) => model, { levels, programs: withAllowance(60) })
    s.expect(Locator.text("42% of its week")).toExist()
    s.expect(Locator.text("Not installed")).toExist()
    s.given((model) => model, {
      levels,
      programs: withAllowance(4).map((one) => (one.runtime === "codex" ? { ...one, installed: true } : one))
    })
    s.expect(Locator.text("4% of its 5 hours")).toExist()
    s.expect(Locator.text("Not known")).toExist()
  }).pipe(Effect.scoped, Effect.runSync))
