/**
 * Parks with a time (Release.ts) against a throwaway local Board: parked as the lead, released as the
 * watcher's profile.
 */

import { describe, expect, test } from "bun:test"
import * as Path from "node:path"
import { Launches, Lease } from "@orchestration/agents/Launches"
import { LeadBoard } from "@orchestration/agents/LeadBoard"
import { Board } from "@orchestration/core"
import { BoardId } from "@orchestration/core/Ids"
import { board as boardClient } from "@vercel/board"
import { Effect, Option } from "effect"
import { fileBoard } from "../../../packages/core/test/LocalBoard.ts"
import * as Release from "../src/Release.ts"
import * as LeadCli from "./LeadCli.ts"
import { migrate, onState } from "./WakeFiles.ts"

const local = await fileBoard()
const database = Path.join(local.dir, "state.db")
await migrate(database)

describe("a release on the Board, as the watcher's profile", () => {
  const channel = "proj"
  const lines: Array<string> = []
  const log = (...words: ReadonlyArray<unknown>) => lines.push(words.join(" "))
  // Parked an hour ahead, released by sweeps that read the clock as two hours ahead.
  const minuteIn = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString().slice(0, 16)
  const soon = minuteIn(60)
  const later = Date.now() + 120 * 60_000

  const park = async (id: string, when: string, until?: string) => {
    const input = { task: id, when, ...(until === undefined ? {} : { until }) }
    const parked = await LeadCli.park(input, { profile: "proj-lead", database })
    if (parked.code !== 0) throw new Error(parked.err)
  }
  const create = async (labels: ReadonlyArray<string> = []) =>
    String(
      (
        await local.exec(
          "proj-lead",
          "tasks",
          "create",
          channel,
          "Later: read the probe",
          "--label",
          "later=1",
          "--label",
          "wake=proj-lead",
          ...labels.flatMap((label) => ["--label", label])
        )
      ).task.id
    )

  // One sweep's release, from the open tasks as the watcher reads them, as the profile `monitor`.
  const sweep = (time: number, beforeRead: (id: string) => Promise<void> = async () => {}) =>
    Effect.gen(function* () {
      const board = yield* Board
      const open = yield* board.tasks({ channel, state: "open" })
      const writes = LeadBoard.make(() => boardClient().as("monitor"), "monitor")
      const reader: Pick<Board["Service"], "poll" | "thread"> = {
        poll: (...args) => board.poll(...args),
        thread: (id: string) => Effect.promise(() => beforeRead(id)).pipe(Effect.andThen(board.thread(id)))
      }
      const { startLock } = yield* Launches
      yield* Release.make(reader, writes, log, Option.some(startLock))(open, time)
    }).pipe(Effect.provide([Board.layerAs("monitor"), Launches.layer]), onState(database))

  const read = async (id: string) => (await local.exec(undefined, "read", id)).message.task
  const released = (id: string) => lines.filter((line) => line.startsWith(`RELEASE ${id} `))

  test("a passed time releases once; a later time, words alone and an ask for the director are left alone", async () => {
    const due = await create()
    await park(due, "oven check", `${soon}Z`)
    const waits = await create()
    await park(waits, "oven check", `${minuteIn(180)}Z`)
    const words = await create()
    await park(words, "the director says start")
    const asked = await create(["ask=owner"])
    await local.exec("proj-lead", "tasks", "block", asked, "oven check", "--kind", "park")

    await sweep(later)
    await sweep(later)

    expect((await read(due)).state).toBe("ready")
    expect(released(due)).toHaveLength(1)
    for (const id of [waits, words, asked]) expect((await read(id)).state).toBe("blocked")
    expect(lines.filter((line) => line.startsWith("RELEASE"))).toEqual([`RELEASE ${due} ${soon}:00Z`])
  })

  test("a due park skips a task in a lead step and tries again the next sweep", async () => {
    const id = await create()
    await park(id, "oven check", `${soon}Z`)
    await Effect.gen(function* () {
      const { startLock } = yield* Launches
      const lease = yield* startLock(BoardId.make(id))
      expect(Lease.guards.Taken(lease)).toBe(true)
      yield* Effect.promise(async () => {
        await sweep(later)
        expect((await read(id)).state).toBe("blocked")
      })
    }).pipe(Effect.scoped, Effect.provide(Launches.layer), onState(database))
    await sweep(later)
    expect(released(id)).toHaveLength(1)
  })

  test.each(["new words", "same words"])(
    "a hold changed between the due and unblock reads stays held (%s)",
    async (change) => {
      const id = await create()
      await park(id, "oven check", `${soon}Z`)
      const reason = change === "same words" ? (await read(id)).blocked.reason : "a different hold"
      let reads = 0
      await sweep(later, async (reading) => {
        if (reading !== id || ++reads !== 2) return
        await local.exec("proj-lead", "tasks", "unblock", id)
        await local.exec("proj-lead", "tasks", "block", id, reason, "--kind", "question")
      })
      expect(reads).toBe(2)
      expect((await read(id)).blocked).toEqual({ kind: "question", reason })
      expect(released(id)).toEqual([])
      expect(lines.some((line) => line.startsWith(`SKIP ${id} it changed`))).toBe(true)
    }
  )

  test("blocked again by hand after its release, it stays held; parked again on a new time, it is released", async () => {
    const id = await create()
    await park(id, "oven check", `${soon}Z`)
    await sweep(later)
    expect((await read(id)).state).toBe("ready")

    await local.exec("proj-lead", "tasks", "block", id, "oven check", "--kind", "park")
    await sweep(later)
    expect((await read(id)).state).toBe("blocked")

    await park(id, "oven check", `${minuteIn(90)}Z`)
    await sweep(later)
    expect((await read(id)).state).toBe("ready")
    expect(released(id)).toHaveLength(2)
  })

  test("far past their parks, a missed release is made, and a task held again by hand stays held", async () => {
    const [missed, again] = [await create(), await create()]
    for (const id of [missed, again]) await park(id, "oven check", `${soon}Z`)
    const { kind, reason } = (await read(again)).blocked
    // The Board looks for a page's events through 200 of its log: the first page after a park has its hold, and with
    // this many events of another thread next, the second comes back empty.
    const other = boardClient().as("proj-worker")
    const { id: elsewhere } = await other.post(channel, { text: "another thread" })
    for (let i = 0; i < 420; i += 20)
      await Promise.all(Array.from({ length: 20 }, (_, n) => other.reply(elsewhere, { text: `progress ${i + n}` })))
    await local.exec("proj-lead", "tasks", "unblock", again)
    await local.exec("proj-lead", "tasks", "block", again, reason, "--kind", kind)

    await sweep(later)
    expect((await read(missed)).state).toBe("ready")
    expect((await read(again)).state).toBe("blocked")
    expect(released(again)).toEqual([])
  }, 60_000)
})
