/**
 * The watcher holds a worker's lease while its pane lives, and reports worker pane exits: against
 * a temporary local Board, with Rex and launch records in memory. One case renews through the real board CLI.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { NotFound } from "@orchestration/agents/Rex"
import { Board, BoardError } from "@orchestration/core"
import { DateTime, Effect, Layer, Option } from "effect"

import { fileBoard } from "../../../packages/core/test/LocalBoard.ts"
import { Leases } from "../src/Leases.ts"
import { channel, lead, min, pane, paneWatcher, rexEvent, worker, workerRow } from "./WatcherScenario.ts"

const board = await fileBoard()
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const task = async () => {
  const id = String(
    (
      await board.exec(
        lead,
        "tasks",
        "create",
        channel,
        "Do the job",
        "--label",
        `wake=${lead}`,
        "--label",
        `pane=${pane}`
      )
    ).task.id
  )
  // The real renewal process reads the claim the worker CLI saved on disk.
  await board.claim(worker, id, "--lease", "2m")
  return id
}
const byMonitor = async (id: string) => {
  const replies: Array<{ text: string; by: { profile: string | null } }> = (await board.exec(undefined, "read", id))
    .replies
  return replies.filter((reply) => reply.by.profile === "monitor")
}

const watcherFor = (realLeases = false) =>
  paneWatcher(
    Board.layerAs("monitor"),
    cleanups,
    realLeases ? { leases: Leases.layer.pipe(Layer.provide(BunServices.layer)) } : {}
  )

test("a deliberate close is quiet while an open launch's exit still raises CRASHED", async () => {
  const id = await task()
  const launch = workerRow(id, board.url)
  const marked = DateTime.subtractDuration(DateTime.nowUnsafe(), "2 minutes")
  const received = DateTime.addDuration(marked, "1 second")
  for (const [record, type, crashes] of [
    [{ ...launch, closing_at: Option.some(marked) }, "child_exited", 0],
    [{ ...launch, closed_at: Option.some(DateTime.nowUnsafe()) }, "block_closed", 0],
    [launch, "block_closed", 1]
  ] as const) {
    const w = await paneWatcher(Board.layerAs("monitor"), cleanups, {
      launch: record,
      boardUrl: Option.some(board.url)
    })
    w.state.fails = new NotFound({ message: "pane closed" })
    await w.start()
    const event = rexEvent({ type: "session_event", payload: { event: { type, payload: { block_id: pane } } } })
    await w.run(w.watcher.onRex(event, Option.some(received)))
    const alerts = (await byMonitor(id)).filter((reply) => reply.text.includes("CRASHED:"))
    expect(alerts).toHaveLength(crashes)
    if (crashes) expect(alerts[0]?.text).toContain("CRASHED")
  }
}, 30_000)

describe("the watcher holds a worker's lease while its pane lives", () => {
  test("through the board CLI: a 2-minute claim is held for 15 minutes from now", async () => {
    const w = await watcherFor(true)
    const id = await task()
    await w.start()
    await w.tend(Date.now())
    expect(w.logs.filter((line) => line.startsWith("ERROR"))).toEqual([])
    const { claim } = (await board.exec(undefined, "read", id)).message.task
    const until = Date.parse(claim.until)
    expect(until - Date.now()).toBeGreaterThan(14 * min)
    expect(claim.actor).toEndWith(`+${worker}`)
  }, 30000)
})

test("a committed crash reply whose response was lost is posted once across restart", async () => {
  const id = await task()
  const options = { launch: workerRow(id, board.url), boardUrl: Option.some(board.url) }
  const real = Board.layerAs("monitor")
  const lost = Layer.effect(
    Board,
    Effect.gen(function* () {
      const service = yield* Board
      return Board.of({
        ...service,
        reply: (...args) =>
          service
            .reply(...args)
            .pipe(Effect.andThen(Effect.fail(new BoardError({ operation: "reply", message: "lost response" }))))
      })
    })
  ).pipe(Layer.provide(real))
  const first = await paneWatcher(lost, cleanups, options)
  await first.start()
  first.state.answers = { process: { last_exit: { exit_code: 1 } } }
  await first.tend()
  expect(first.logs.join(" ")).toContain("lost response")
  expect(await byMonitor(id)).toHaveLength(1)
  const retry = await paneWatcher(real, cleanups, options)
  retry.state.fails = new NotFound({ message: "gone" })
  await retry.start()
  await retry.tend()
  expect(retry.logs.filter((x) => x.startsWith("ERROR"))).toEqual([])
  expect(await byMonitor(id)).toHaveLength(1)
}, 30000)

test("the watcher posts as monitor before and after a Board token rotation", async () => {
  const w = await watcherFor()
  const id = await task()
  const post = (text: string) =>
    w.run(
      Effect.gen(function* () {
        return yield* (yield* Board).reply(channel, id, text)
      })
    )
  await post("before")
  await board.restart()
  await post("after")
  expect((await byMonitor(id)).map((reply) => reply.text)).toEqual(["before", "after"])
}, 60_000)
