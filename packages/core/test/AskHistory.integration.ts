import { expect, test } from "bun:test"
import { board as makeBoardClient } from "@vercel/board"
import { Array, Effect, Layer, Option, Result } from "effect"
import { Action } from "../src/Action.ts"
import { Actions } from "../src/Actions.ts"
import { Board, threadEventLimit } from "../src/Board.ts"
import * as Owner from "../src/Owner.ts"
import { loadToday, PageSource } from "../src/TodaySource.ts"
import { askText } from "./fixtures.ts"
import { launchDatabase } from "./LaunchRows.ts"
import { fileBoard } from "./LocalBoard.ts"

await fileBoard()

test("a later event rolls the last ask removal out of the window without changing the ask", async () => {
  const lead = makeBoardClient().as("sample-time-lead")
  const channel = "sample-time"
  const db = await launchDatabase()
  const pages = PageSource.live.pipe(Layer.provide(db.layer), Layer.provide(Board.layer))
  const actions = Actions.live.pipe(Layer.provide(Board.layer))
  for (const reapply of [false, true]) {
    const {
      task: { id }
    } = await lead.tasks.create(channel, {
      text: "Schedule sample",
      labels: { ask: "owner", wake: "sample-time-lead" }
    })
    await lead.reply(id, askText("Which schedule?", ["Daytime", "Nighttime"]))
    await lead.tasks.block(id, "Which schedule?", { kind: "decision" })
    const reask = async () => {
      await lead.label(id, { unset: ["ask"] })
      await lead.label(id, { set: { ask: "owner" } })
    }
    await reask()
    for (let n = 0; n < threadEventLimit - 2; n++) await lead.label(id, { set: { sample: String(n) } })
    const readWindow = () => Effect.runPromise(Board.use((b) => b.threadEvents(id)).pipe(Effect.provide(Board.layer)))
    const before = await readWindow()
    expect(before).toHaveLength(threadEventLimit)
    expect(before[0]?.payload?.unset).toContain("ask")
    const displayed = async () => {
      const today = await Effect.runPromise(loadToday().pipe(Effect.provide(Board.layer)))
      const ask = Option.getOrThrow(Array.findFirst(today.asks, (a) => a.id === id))
      return Option.getOrThrow(ask.responseVersion)
    }
    const responseVersion = await displayed()
    expect(Option.getOrThrow(responseVersion.source.reasked)).toBe(Option.getOrThrow(Array.head(before)).createdAt)
    await lead.label(id, { set: { sample: "last" } })
    expect((await readWindow()).some((e) => e.payload?.unset?.includes("ask"))).toBe(false)
    const after = await displayed()
    const task = await Effect.runPromise(PageSource.use((p) => p.task(id)).pipe(Effect.provide(pages)))
    if (reapply) await reask()
    const result = await Effect.runPromise(
      Actions.use((a) =>
        a.send({
          id: "answer-" + id,
          task: id,
          channel,
          seen: before.at(-1)?.createdAt ?? null,
          responseVersion,
          action: Action.cases.DecisionInWords.make({ text: "Keep daytime." })
        })
      ).pipe(Effect.provide(actions), Effect.result)
    )
    const written = (await lead.thread(id)).replies.filter((r) => Option.isSome(Owner.actionOf(r)))
    expect({
      today: after,
      task: Option.getOrThrow(task.responseVersion),
      sent: Result.isSuccess(result),
      writes: written.length
    }).toEqual({ today: responseVersion, task: responseVersion, sent: !reapply, writes: reapply ? 0 : 1 })
    if (reapply) expect(result).toMatchObject({ failure: { _tag: "ActionStale" } })
  }
}, 30_000)
