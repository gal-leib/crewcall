import { expect, test } from "bun:test"
import { board as client } from "@vercel/board"
import { Effect, Layer } from "effect"
import { Action } from "../src/Action.ts"
import { Actions } from "../src/Actions.ts"
import { Board } from "../src/Board.ts"
import { loadToday, PageSource } from "../src/TodaySource.ts"
import { launchDatabase } from "./LaunchRows.ts"
import { fileBoard } from "./LocalBoard.ts"

await fileBoard()

test("Ready follows release, claims and pending starts on Today, Project and Task", async () => {
  const channel = "sample-ready"
  const lead = client().as(channel + "-lead")
  const db = await launchDatabase()
  const pages = PageSource.live.pipe(Layer.provide(db.layer), Layer.provide(Board.layer))
  const actions = Actions.live.pipe(Layer.provide(Board.layer))
  await lead.post(channel, { text: "Release the sample", labels: { state: "current" } })
  const need = (await lead.tasks.create(channel, "Prepare")).task.id
  const first = await lead.tasks.claim(need)
  const id = (await lead.tasks.create(channel, { text: "Publish", needs: [need], labels: { later: "1" } })).task.id
  const check = async (ids: Array<string>, parked: number, starting = false) => {
    const today = await Effect.runPromise(loadToday().pipe(Effect.provide(Board.layer)))
    const project = await Effect.runPromise(PageSource.use((p) => p.project(channel)).pipe(Effect.provide(pages)))
    expect(today.projects).toEqual([project.project])
    expect(project.project.ready.map((t) => t.id)).toEqual(ids)
    expect(project.project.parked).toBe(parked)
    expect(project.work.flatMap((g) => g.items.filter((item) => item.starting).map((item) => item.id))).toEqual(
      starting ? [id] : []
    )
    return Effect.runPromise(PageSource.use((p) => p.task(id)).pipe(Effect.provide(pages)))
  }
  expect((await check([], 1)).standing._tag).toBe("Later")
  await first.complete("Ready")
  expect((await check([id], 0)).start?.blockedBy).toEqual([])
  const task = await check([id], 0)
  const send = (key: string, seen = task.lastActivityAt) =>
    Effect.runPromise(
      Actions.use((a) =>
        a.send({
          id: key,
          task: id,
          channel,
          seen,
          action: Action.cases.Start.make({ runtime: "codex", note: null })
        })
      ).pipe(Effect.provide(actions), Effect.result)
    )
  expect((await send("released-start"))._tag).toBe("Success")
  expect((await check([], 0, true)).standing._tag).toBe("Starting")
  await lead.reply(id, "Tools are down. Launching soon.")
  expect((await check([], 0, true)).standing._tag).toBe("Starting")
  const [start] = (await lead.thread(id)).replies
  await lead.reply(id, { text: "Started: sample-worker on Codex.", labels: { start: String(start?.id) } })
  await check([id], 0)
  const claim = await client().as("sample-worker").tasks.claim(id)
  expect((await check([], 0)).start).toBeNull()
  await lead.label(id, { set: { pane: "block:sample" } })
  await claim.release()
  expect((await check([], 0)).start).toBeNull()
  await lead.label(id, { unset: ["pane", "later"] })
  const fresh = await check([id], 0)
  expect((await send("sample-start", fresh.lastActivityAt))._tag).toBe("Success")
  expect((await check([], 0, true)).standing._tag).toBe("Starting")
  expect((await send("duplicate-start", fresh.lastActivityAt))._tag).toBe("Failure")
}, 30_000)
