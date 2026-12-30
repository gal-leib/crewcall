/**
 * Parks with a time (Release.ts): which parked tasks a sweep releases, one the Board refuses, and one that changed
 * while it was due. Release.integration.ts releases on a throwaway Board.
 */

import { describe, expect, test } from "bun:test"
import { type Board, BoardError } from "@orchestration/core"
import { type Hold, holdOfBlocked, type Message, type Thread, type ThreadSummary } from "@orchestration/core/Domain"
import { Effect, Option } from "effect"
import * as Release from "../src/Release.ts"

const at = (minute: number) => `2026-12-04T14:${String(minute).padStart(2, "0")}:00.000Z`
const now = Date.parse(at(31))
const by = { actor: "owner+proj-lead", principal: "owner", profile: "proj-lead" }
const hold = { kind: "park", reason: "oven check, until 2026-12-04 14:30 UTC" }
const inReview = holdOfBlocked({ kind: "review", reason: "x" })

/** The sample task, held for `blocked` (the timed park's hold by default). */
const heldTask = (blocked: Hold = holdOfBlocked(hold)): NonNullable<Message["task"]> => ({
  state: "blocked",
  owner: null,
  by: null,
  for: null,
  blocked,
  result: null,
  reason: null,
  needs: []
})

const root = (overrides: Partial<Message> = {}): Message => ({
  id: "7",
  channel: "proj",
  text: "Later: read the probe",
  re: null,
  labels: { later: "1", wake: "proj-lead" },
  by,
  createdAt: at(0),
  editedAt: null,
  deleted: false,
  version: 9,
  task: heldTask(),
  ...overrides
})
const parkReply = (park: unknown, id = "8", minute = 1): Message => ({
  ...root(),
  id,
  re: "7",
  text: "Parked",
  labels: {},
  createdAt: at(minute),
  blocks: [{ schema: "park", version: 1, data: park }],
  task: null
})
const thread = (message: Message, replies: ReadonlyArray<Message> = []): Thread => ({ message, replies })
const summary = (message: Message): ThreadSummary => ({ message, replies: 1, last: null })
const readout = { when: "oven check", until: "2026-12-04T14:30:00Z" }
const parked = thread(root(), [parkReply(readout)])

describe("which parked tasks may be due", () => {
  test("the lead's newest park counts, when it has a time", () => {
    const time = (...replies: ReadonlyArray<Message>) =>
      Option.getOrNull(Option.map(Release.timedPark(thread(root(), replies)), ({ id, until }) => `${id} ${until}`))
    expect(time(parkReply(readout))).toBe("8 2026-12-04T14:30:00Z")
    expect(time(parkReply(readout), parkReply({ when: "x" }, "9", 5))).toBeNull()
    expect(time(parkReply({ ...readout, after: ["2"] }))).toBeNull()
    expect(
      time({ ...parkReply(readout), by: { ...by, actor: "owner+proj-worker", profile: "proj-worker" } })
    ).toBeNull()
    expect(time()).toBeNull()
  })

  test("only held parked tasks are candidates: not one waiting on the director, deleted, waiting on tasks, or in review", () => {
    const kept = Release.candidates([
      summary(root()),
      summary(root({ id: "2", labels: { later: "1", ask: "owner" } })),
      summary(root({ id: "3", deleted: true })),
      summary(root({ id: "4", task: { ...heldTask(), state: "waiting", blocked: null, needs: ["1"] } })),
      summary(root({ id: "5", task: heldTask(inReview) }))
    ])
    expect(kept.map((found) => found.message.id)).toEqual(["7"])
  })
})

describe("a sweep's release", () => {
  /**
   * Sweeps over a Board whose task #7 reads as each of `threads` in turn (the last one again once they run out), with
   * `events` after its park; it refuses the first `refusals` unblocks. `calls` and `lines` hold the writes and the log.
   */
  const sweeper = (
    threads: ReadonlyArray<Thread>,
    options: { events?: ReadonlyArray<string>; refusals?: number } = {}
  ) => {
    const calls: Array<string> = []
    const lines: Array<string> = []
    const reads: Array<string> = []
    let refusals = options.refusals ?? 0
    let next = 0
    const events = (options.events ?? []).map((type, i) => ({ cursor: String(9 + i), createdAt: at(2), type }))
    const board: Pick<Board["Service"], "thread" | "poll"> = {
      thread: (id) =>
        Effect.suspend(() => {
          reads.push(id)
          const read = threads[Math.min(next++, threads.length - 1)]
          return id !== "7" || read === undefined ? Effect.die(new Error("no such thread")) : Effect.succeed(read)
        }),
      poll: (_, after) => {
        const page = events.filter((event) => Number(event.cursor) > Number(after)).slice(0, 2)
        return Effect.succeed({ events: page, cursor: page.at(-1)?.cursor ?? after })
      }
    }
    const writes: Release.Writes = {
      label: (id, change) =>
        Effect.sync(() => void calls.push(`unset ${change.unset?.join(",")} ${id} if ${JSON.stringify(change.if)}`)),
      unblock: (id) =>
        Effect.suspend(() => {
          calls.push(`unblock ${id}`)
          return refusals-- > 0
            ? Effect.fail(new BoardError({ operation: "unblock", message: "refused" }))
            : Effect.void
        })
    }
    const release = Release.make(board, writes, (...words) => lines.push(words.join(" ")))
    return {
      calls,
      lines,
      reads,
      sweep: (...open: ReadonlyArray<Message>) => Effect.runPromise(release(open.map(summary), now))
    }
  }

  test("a time that passed, however long ago, releases; a later one, or no real one, does not", async () => {
    for (const [until, expected] of [
      [readout.until, ["unblock 7"]],
      ["2026-11-20T08:00:00Z", ["unblock 7"]],
      ["2026-12-04T14:32:00Z", []],
      ["2026-02-30T10:00:00Z", []]
    ] as const) {
      const { calls, sweep } = sweeper([thread(root(), [parkReply({ ...readout, until })])])
      await sweep(root())
      expect(calls).toEqual([...expected])
    }
  })

  test("later goes only from worked tasks given back, conditional on the same pane and state", async () => {
    const { calls, sweep } = sweeper([parked])
    const cleared = 'unset later 7 if {"board.task":"ready","later":"1","pane":"block:sample"}'
    const labels = { ...root().labels, pane: "block:sample" }
    await sweep(root({ labels, task: { ...heldTask(), epoch: 1 } }))
    expect(calls).toEqual(["unblock 7", cleared])
    calls.length = 0
    const ready = { ...heldTask(), state: "ready", blocked: null } as const
    await sweep(root({ labels, task: { ...ready, epoch: 1 } }), root({ id: "9", task: ready }))
    expect(calls).toEqual([cleared])
  })

  test("a refused unblock is tried again on the next sweep, and a task that cannot be read leaves the others", async () => {
    const { calls, lines, sweep } = sweeper([parked], { refusals: 1 })
    await sweep(root({ id: "6" }), root())
    await sweep(root())
    expect(calls).toEqual(["unblock 7", "unblock 7"])
    expect(lines).toEqual([
      "ERROR release #6: unexpected: Error: no such thread",
      "ERROR release #7: refused",
      "RELEASE 7 2026-12-04T14:30:00Z"
    ])
  })

  test("a task that changed since it was found due is left alone: its root, or its park edited or replaced", async () => {
    const later = { ...readout, until: "2026-12-04T18:00:00Z" }
    for (const changed of [
      thread(root({ version: 12 }), parked.replies),
      thread(root(), [parkReply(later)]),
      thread(root(), [...parked.replies, parkReply(readout, "9", 5)])
    ]) {
      const { calls, lines, sweep } = sweeper([parked, changed])
      await sweep(root())
      expect(calls).toEqual([])
      expect(lines).toEqual(["SKIP 7 it changed since it was found due"])
    }
  })

  test("a task that moved on since its park, however busy its thread, is left alone and not read again", async () => {
    const events = [...Array.from({ length: 150 }, () => "message.posted"), "task.unblocked", "task.blocked"]
    const again = root({ version: 9 + events.length - 1 })
    const { calls, reads, sweep } = sweeper([thread(again, parked.replies)], { events })
    await sweep(again)
    await sweep(again)
    expect(calls).toEqual([])
    expect(reads).toEqual(["7"])
  })
})
