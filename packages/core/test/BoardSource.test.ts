/**
 * The Board wrapper and the Today stream against fakes: the narrowed handles,
 * paging, and the feed's start and noise.
 */

import { describe, expect, test } from "bun:test"
import type { Board as BoardClient } from "@vercel/board"
import { Duration, Effect, Layer, Option, Stream } from "effect"
import * as Action from "../src/Action.ts"
import { Board, BoardError } from "../src/Board.ts"
import type { BoardEvent } from "../src/Domain.ts"
import { taskPage } from "../src/Pages.ts"
import { loadToday, PageSource, timesOf, watchToday } from "../src/TodaySource.ts"
import { message, stored, task, thread } from "./fixtures.ts"
import { launchDatabase } from "./LaunchRows.ts"

const owner = "local:user:dev"

const fakeClient = (
  calls: Array<unknown>,
  threadsPages: ReadonlyArray<{ threads: Array<unknown>; older?: string }> = []
) => {
  const handle = (can: unknown) => ({
    tasks: { list: async () => ({ tasks: [] }) },
    threads: async (query: { before?: string }) => {
      calls.push({ threads: query.before ?? null })
      const index = query.before === undefined ? 0 : Number(query.before)
      return threadsPages[index] ?? { threads: [] }
    },
    posted: async () => {
      throw Object.assign(new Error("no post"), { code: "post_not_found" })
    },
    reply: async (id: string, input: unknown) => {
      calls.push({ reply: id, can, input })
      return message({ id: "1", re: id })
    },
    post: async (channel: string, input: unknown) => {
      calls.push({ post: channel, can, input })
      return message({ id: "2", channel })
    }
  })
  return {
    as: (profile: null, options: { can: unknown }) => {
      calls.push({ as: profile, can: options.can })
      return handle(options.can)
    }
  } as unknown as BoardClient
}

describe("Board.make", () => {
  test("reads are narrowed to read; each write to read+post (and label) in its one channel", async () => {
    const calls: Array<unknown> = []
    const board = Board.make(fakeClient(calls))
    await Effect.runPromise(board.reply("app-test", "5", "hi", { id: "c1", after: "6" }))
    await Effect.runPromise(board.post("app-test", "hello", { wake: "app-test-lead" }, { id: "c2" }))
    expect(calls).toEqual([
      { as: null, can: ["read"] },
      { as: null, can: { "app-test": ["read", "post"] } },
      { reply: "5", can: { "app-test": ["read", "post"] }, input: { text: "hi", id: "c1", noSync: true, after: "6" } },
      { as: null, can: { "app-test": ["read", "post", "label"] } },
      {
        post: "app-test",
        can: { "app-test": ["read", "post", "label"] },
        input: { text: "hello", labels: { wake: "app-test-lead" }, id: "c2", noSync: true }
      }
    ])
  })

  test("threadsBy reads every page back to the cut-off, not only the first", async () => {
    const calls: Array<unknown> = []
    const at = (id: string, createdAt: string) => ({ message: message({ id, createdAt }), replies: 0, last: null })
    const pages = [
      { threads: [at("1", "2026-12-03T10:00:00.000Z")], older: "1" },
      { threads: [at("2", "2026-12-03T05:00:00.000Z")], older: "2" },
      { threads: [at("3", "2026-12-01T05:00:00.000Z")], older: "3" },
      { threads: [at("4", "2026-11-01T05:00:00.000Z")] }
    ]
    const board = Board.make(fakeClient(calls, pages))
    const found = await Effect.runPromise(board.threadsBy(owner, "@[", "2026-12-02T12:00:00.000Z"))
    expect(found.map((t) => t.message.id)).toEqual(["1", "2", "3"])
    expect(calls.filter((c) => Object.hasOwn(c as object, "threads"))).toHaveLength(3)
  })

  test("a restarted Board's refusal of the old token: a new handle, and the call once more", async () => {
    const tokens: Array<string> = []
    const refusing = (token: string) =>
      ({
        as: () => ({
          me: async () => {
            tokens.push(token)
            if (token === "old") {
              throw Object.assign(new Error("invalid token: signature verification failed"), { code: "unauthorized" })
            }
            return { actor: owner, principal: owner, profile: null }
          }
        })
      }) as unknown as BoardClient
    const board = Board.make(refusing("old"), () => refusing("new"))
    expect((await Effect.runPromise(board.me)).principal).toBe(owner)
    expect(await Effect.runPromise(board.me)).toMatchObject({ principal: owner })
    expect(tokens).toEqual(["old", "new", "new"])
    // Without a way to reconnect, the refusal is the answer.
    const once = Board.make(refusing("old"))
    expect((await Effect.runPromise(Effect.flip(once.me))).code).toBe("unauthorized")
  })

  test("a write refused after a restart is tried again through the new handle, not the refused one", async () => {
    const writes: Array<string> = []
    const refusing = (token: string) =>
      ({
        as: () => ({
          reply: async (id: string) => {
            writes.push(`${token} reply`)
            if (token === "old") throw Object.assign(new Error("invalid token"), { code: "unauthorized" })
            return message({ id: "9", re: id })
          },
          post: async (channel: string) => {
            writes.push(`${token} post`)
            if (token === "old") throw Object.assign(new Error("invalid token"), { code: "unauthorized" })
            return message({ id: "10", channel })
          }
        })
      }) as unknown as BoardClient
    const replied = Board.make(refusing("old"), () => refusing("new"))
    expect((await Effect.runPromise(replied.reply("c", "5", "BLOCKED"))).id).toBe("9")
    const posted = Board.make(refusing("old"), () => refusing("new"))
    expect((await Effect.runPromise(posted.post("c", "hello", {}))).id).toBe("10")
    expect(writes).toEqual(["old reply", "new reply", "old post", "new post"])
  })

  test("posted answers null when the app has no post with that ID", async () => {
    const board = Board.make(fakeClient([]))
    expect(await Effect.runPromise(board.posted("nope"))).toBeNull()
  })
})

describe("timesOf", () => {
  test("the last block and claim, and the completion, cleared by a reopen", () => {
    const event = (type: string, createdAt: string): BoardEvent => ({ cursor: "1", type, createdAt })
    expect(
      timesOf([
        event("task.created", "2026-12-01T00:00:00.000Z"),
        event("task.claimed", "2026-12-01T01:00:00.000Z"),
        event("task.claimed", "2026-12-01T02:00:00.000Z"),
        event("task.blocked", "2026-12-02T00:00:00.000Z"),
        event("task.completed", "2026-12-03T00:00:00.000Z")
      ])
    ).toEqual({
      waitingSince: "2026-12-02T00:00:00.000Z",
      completedAt: "2026-12-03T00:00:00.000Z",
      claimedAt: "2026-12-01T02:00:00.000Z"
    })
    expect(
      timesOf([event("task.completed", "2026-12-03T00:00:00.000Z"), event("task.reopened", "2026-12-03T01:00:00.000Z")])
        .completedAt
    ).toBeNull()
    // The claim is older than the events read: it was before the first of them.
    expect(timesOf([event("message.posted", "2026-12-04T00:00:00.000Z")]).claimedAt).toBe("2026-12-04T00:00:00.000Z")
  })
})

describe("watchToday", () => {
  const fakeBoard = (events: Stream.Stream<BoardEvent, BoardError>, log: Array<string>) =>
    Board.of({
      tasks: () => {
        log.push("tasks")
        return Effect.succeed([thread({ id: "1", task: task("ready") })])
      },
      hasThreads: () => Effect.succeed(false),
      relabel: () => Effect.void,
      stateNotes: () => Effect.succeed([]),
      prStatuses: () => Effect.succeed(new Map()),
      events: (query = {}) => {
        log.push(`events after ${query.after ?? "now"}`)
        return events
      },
      tail: () => Stream.empty,
      wait: () => Effect.undefined,
      poll: () => Effect.succeed({ events: [], cursor: "0" }),
      head: Effect.sync(() => {
        log.push("head")
        return "41"
      }),
      threadEvents: () => Effect.succeed([]),
      posted: () => Effect.succeed(null),
      download: () => Effect.succeed({ bytes: new Uint8Array(), type: "text/plain" }),
      me: Effect.succeed({ actor: owner, principal: owner, profile: null }),
      thread: () => Effect.fail(new BoardError({ operation: "thread", message: "none" })),
      threadsBy: () => Effect.succeed([]),
      reply: () => Effect.die("no writes"),
      post: () => Effect.die("no writes")
    })

  test("Ready shares prerequisites and rechecks an old Start when its launch is recorded", async () => {
    const at = "2026-12-02T12:00:00.000Z"
    const start = message({
      createdAt: at,
      by: { actor: owner, principal: owner, profile: null },
      re: "12",
      ...stored(
        Action.format({
          action: Action.Action.cases.Start.make({ runtime: null, note: null }),
          mention: "local:user:dev+recipes-lead"
        })
      )
    })
    const release = message({ re: "12", labels: { start: start.id }, createdAt: "2026-12-02T12:01:00.000Z" })
    const a = thread({ id: "11", task: task("ready", { needs: ["9"] }), replies: 1 })
    const b = thread({ id: "12", task: task("ready", { needs: ["9"] }), replies: 1 })
    const replies = [start]
    const reads: Array<string> = []
    const event = { type: "message.posted", createdAt: at, cursor: "2" }
    const events = Stream.concat(
      Stream.make(event),
      Stream.fromEffect(
        Effect.sync(() => {
          replies.push(release)
          return { ...event, cursor: "3", message: { id: release.id, re: "12" } }
        }).pipe(Effect.delay("100 millis"))
      )
    )
    const board = Board.of({
      ...fakeBoard(events, []),
      tasks: (query) =>
        Effect.succeed(
          query?.state === "open"
            ? [
                a,
                { ...b, replies: replies.length, last: replies.at(-1) ?? null },
                thread({ id: "13", channel: "hidden", task: task("ready"), replies: 1 })
              ]
            : []
        ),
      stateNotes: () =>
        Effect.succeed(["recipes", "hidden"].map((channel) => message({ channel, labels: { state: "current" } }))),
      thread: (id) =>
        Effect.sync(() => {
          reads.push(id)
          if (id === "9") return { message: message({ id, task: task("completed") }), replies: [] }
          return id === "11"
            ? { message: a.message, replies: [message({ re: id })] }
            : { message: b.message, replies: [...replies] }
        })
    })
    const detail = () =>
      taskPage(b, undefined, new Date().toISOString(), {
        thread: { message: b.message, replies },
        owner,
        launchedWorker: Option.none()
      })
    expect(detail().start).toBeNull()
    const snapshots = await Effect.runPromise(
      watchToday({ window: "5 millis", hidden: new Set(["hidden"]) }).pipe(
        Stream.map((today) => [
          today.projects.map((p) => p.channel),
          today.projects.flatMap((p) => p.ready.map((t) => t.id)),
          reads.slice().sort()
        ]),
        Stream.take(3),
        Stream.runCollect,
        Effect.provideService(Board, board)
      )
    )
    expect(snapshots).toEqual([
      [["recipes"], ["11"], ["11", "12", "9"]],
      [["recipes"], ["11"], ["11", "12", "9"]],
      [["recipes"], ["11", "12"], ["11", "12", "12", "9"]]
    ])
    expect(detail().start?.blockedBy).toEqual([])
  })

  test("Project shares Ready reads at the same cursor and rechecks reopened needs across a gap", async () => {
    const db = await launchDatabase()
    const candidates = ["11", "12"].map((id) => thread({ id, task: task("ready", { needs: ["9"] }), replies: 1 }))
    let cursor = "41"
    const reads: Array<string> = []
    const board = Board.of({
      ...fakeBoard(Stream.never, []),
      head: Effect.sync(() => cursor),
      tasks: (q) => Effect.succeed(q?.state === "open" ? candidates : []),
      stateNotes: () => Effect.succeed([message({ labels: { state: "current" } })]),
      thread: (id) =>
        Effect.sync(() => {
          reads.push(id)
          return {
            message: message({ id, task: task(id === "9" && cursor === "41" ? "completed" : "ready") }),
            replies: [message({ re: id })]
          }
        })
    })
    const pages = PageSource.live.pipe(Layer.provide(db.layer), Layer.provide(Layer.succeed(Board, board)))
    const counts = await Effect.runPromise(
      PageSource.use((p) =>
        Effect.gen(function* () {
          const check = Effect.map(p.project("recipes"), (page) => [page.project.ready.length, reads.splice(0).sort()])
          const cold = yield* check
          const warm = yield* check
          yield* Stream.runHead(p.watchToday)
          const feedReads = reads.splice(0).sort()
          const shared = yield* check
          cursor = "42"
          const reopened = yield* check
          return [cold, warm, feedReads, shared, reopened]
        })
      ).pipe(Effect.provide(pages))
    )
    expect(counts).toEqual([
      [2, ["11", "12", "9"]],
      [2, []],
      ["11", "12", "9"],
      [2, []],
      [0, ["11", "12", "9"]]
    ])
  })

  test("missing needs and unreadable Start history withhold just those shortcuts", async () => {
    const board = Board.of({
      ...fakeBoard(Stream.empty, []),
      tasks: (q) =>
        Effect.succeed(
          q?.state === "open"
            ? [
                thread({ id: "1", task: task("ready", { needs: ["99"] }) }),
                thread({ id: "2", task: task("ready"), replies: 1 }),
                thread({ id: "3", task: task("ready") })
              ]
            : []
        ),
      stateNotes: () => Effect.succeed([message({ labels: { state: "current" } })])
    })
    const today = await Effect.runPromise(loadToday().pipe(Effect.provideService(Board, board)))
    expect(today.projects[0]?.ready.map((t) => t.id)).toEqual(["3"])
  })

  test("a closed project leaves Today with its asks, counted; a current note keeps a channel open", async () => {
    const note = (channel: string, state: string) => message({ channel, labels: { state } })
    const alert = thread({
      id: "3",
      channel: "price-watch",
      labels: { ask: "owner", limit: "weekly, Sunday" },
      task: task("ready")
    })
    const board = Board.of({
      ...fakeBoard(Stream.empty, []),
      thread: () => Effect.succeed({ message: alert.message, replies: [] }),
      tasks: (q) =>
        Effect.succeed(
          q?.state === "open"
            ? [
                thread({ id: "1", channel: "price-watch", labels: { ask: "owner" }, task: task("ready") }),
                thread({ id: "2", task: task("ready") }),
                alert
              ]
            : []
        ),
      stateNotes: (_, state) =>
        Effect.succeed(
          state === "closed-project"
            ? [note("price-watch", "closed-project"), note("recipes", "closed-project")]
            : [note("recipes", "current")]
        )
    })
    const today = await Effect.runPromise(loadToday().pipe(Effect.provideService(Board, board)))
    expect(today.closed).toMatchObject([{ channel: "price-watch", questions: 1 }])
    expect(today.projects.map((p) => p.channel)).toEqual(["recipes"])
    // The usage-limit alert stays, and is no question of the closed project's.
    expect(today.asks.map((ask) => ask.id)).toEqual(["3"])
  })

  test("the feed starts from the head taken before the first read, so nothing in between is lost", async () => {
    const log: Array<string> = []
    const change: BoardEvent = { cursor: "42", type: "message.posted", createdAt: "2026-12-03T10:00:00.000Z" }
    const board = fakeBoard(Stream.make(change), log)
    const todays = await Effect.runPromise(
      watchToday({ window: Duration.millis(5) }).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.provideService(Board, board)
      )
    )
    expect(todays).toHaveLength(2)
    expect(log[0]).toBe("head")
    expect(log).toContain("events after 41")
    expect(log.indexOf("head")).toBeLessThan(log.indexOf("tasks"))
  })

  test("with no Board change, each tick remakes Today as of now without reading the Board again", async () => {
    const log: Array<string> = []
    const todays = await Effect.runPromise(
      watchToday({ window: Duration.millis(5), tick: Duration.millis(20) }).pipe(
        Stream.take(3),
        Stream.runCollect,
        Effect.provideService(Board, fakeBoard(Stream.never, log))
      )
    )
    expect(todays).toHaveLength(3)
    // One read: the open and the settled tasks.
    expect(log.filter((line) => line === "tasks")).toHaveLength(2)
    const at = [...todays].map((today) => today.generatedAt)
    expect([...at].sort()).toEqual(at)
  })

  test.each(["quiet", "unrelated event"])(
    "a foreground read invalidates reopened prerequisites on the next %s batch",
    async (batch) => {
      const log: Array<string> = []
      let reads = 0
      const quiet = batch === "quiet"
      const change: BoardEvent = { cursor: "42", type: "message.posted", createdAt: "2026-12-03T10:00:00.000Z" }
      const events = quiet ? Stream.never : Stream.concat(Stream.succeed(change), Stream.never)
      const board = Board.of({
        ...fakeBoard(events, log),
        stateNotes: () => Effect.succeed([message({ labels: { state: "current" } })]),
        tasks: (query) => {
          log.push(query?.label ? "parts" : "tasks")
          return Effect.succeed(
            query?.state === "open" ? [thread({ id: "11", task: task("ready", { needs: ["9"] }) })] : []
          )
        },
        thread: (id) =>
          Effect.sync(() => ({
            message: message({ id, task: task(reads === 0 ? "completed" : "ready") }),
            replies: []
          }))
      })
      const todays = await Effect.runPromise(
        watchToday({
          window: "5 millis",
          tick: quiet ? "20 millis" : "1 minute",
          revision: () => reads
        }).pipe(
          Stream.tap(() =>
            Effect.sync(() => {
              // Two tabs observe the prerequisite reopened before the event reaches the feed.
              reads = 2
            })
          ),
          Stream.take(quiet ? 3 : 2),
          Stream.runCollect,
          Effect.provideService(Board, board)
        )
      )
      expect(log.filter((line) => line === "tasks")).toHaveLength(4)
      expect(todays.map((today) => today.projects.flatMap((project) => project.ready.map((item) => item.id)))).toEqual(
        quiet ? [["11"], [], []] : [["11"], []]
      )
      if (quiet) expect(todays[2]?.readAt).toBe(todays[1]?.generatedAt)
    }
  )

  test("lease renewals and reactions do not read Today again", async () => {
    const log: Array<string> = []
    const noise: Array<BoardEvent> = ["task.renewed", "reaction.added", "message.synced"].map((type, i) => ({
      cursor: String(50 + i),
      type,
      createdAt: "2026-12-03T10:00:00.000Z"
    }))
    const board = fakeBoard(Stream.fromIterable(noise), log)
    const todays = await Effect.runPromise(
      watchToday({ window: Duration.millis(5) }).pipe(Stream.runCollect, Effect.provideService(Board, board))
    )
    expect(todays).toHaveLength(1)
  })
})
