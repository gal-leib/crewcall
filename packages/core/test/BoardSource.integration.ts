/**
 * The Board wrapper and the Today stream against fakes: the narrowed handles,
 * paging, and the feed's start and noise.
 */

import { beforeAll, describe, expect, test } from "bun:test"
import { Clock, ConfigProvider, Effect, Layer, Option, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Action } from "../src/Action.ts"
import { Actions } from "../src/Actions.ts"
import * as AskHistory from "../src/AskHistory.ts"
import { Board, BoardError, threadEventLimit } from "../src/Board.ts"
import type { BoardEvent, ThreadSummary } from "../src/Domain.ts"
import { BoardId, Profile } from "../src/Ids.ts"
import { filesWith, NotFound } from "../src/Pages.ts"
import * as Today from "../src/Today.ts"
import { PageSource } from "../src/TodaySource.ts"
import { message, openAsk, ownersReply, task, thread } from "./fixtures.ts"
import { launchDatabase, launchRow } from "./LaunchRows.ts"

const owner = "local:user:dev"

describe("PageSource.live", () => {
  // The state database the pages read launches from: none in these tests but the one that makes its own.
  let launches: Awaited<ReturnType<typeof launchDatabase>>
  beforeAll(async () => {
    launches = await launchDatabase()
  })
  const live = () => PageSource.live.pipe(Layer.provide(launches.layer))

  // A Board with one ready task that takes no writes; each test gives its own feed and head.
  const liveBoard = (
    feed: Pick<Parameters<typeof Board.of>[0], "events" | "head"> &
      Partial<Pick<Parameters<typeof Board.of>[0], "tasks">>
  ) =>
    Board.of({
      tasks: () => Effect.succeed([thread({ id: "1", task: task("ready") })]),
      hasThreads: () => Effect.succeed(false),
      relabel: () => Effect.void,
      stateNotes: () => Effect.succeed([]),
      prStatuses: () => Effect.succeed(new Map()),
      tail: () => Stream.empty,
      wait: () => Effect.undefined,
      poll: () => Effect.succeed({ events: [], cursor: "0" }),
      threadEvents: () => Effect.succeed([]),
      posted: () => Effect.succeed(null),
      download: () => Effect.succeed({ bytes: new Uint8Array(), type: "text/plain" }),
      me: Effect.succeed({ actor: owner, principal: owner, profile: null }),
      thread: () => Effect.fail(new BoardError({ operation: "thread", message: "none" })),
      threadsBy: () => Effect.succeed([]),
      reply: () => Effect.die("no writes"),
      post: () => Effect.die("no writes"),
      ...feed
    })

  test("only a full owner window missing its removal reads history, and only through its original boundary", async () => {
    const root = openAsk("40", "Which?").message
    const first = { cursor: "50", type: "message.posted", createdAt: "2026-12-03T10:00:00.000Z" }
    const removal = { ...first, type: "labels.changed", cursor: "45", payload: { unset: ["ask"] } }
    const window = Array.from({ length: threadEventLimit }, (_, i) => ({ ...first, cursor: String(i + 50) }))
    const calls: Array<string> = []
    const board = Board.of({
      ...liveBoard({ events: () => Stream.empty, head: Effect.succeed("149") }),
      poll: ({ re }, after) => {
        expect(re).toBe(root.id)
        calls.push(after)
        return Effect.succeed(
          after === "40"
            ? { events: [], cursor: "42" }
            : { events: [removal, first, { ...removal, cursor: "150", createdAt: "later" }], cursor: "150" }
        )
      }
    })
    const times = (events: typeof window) => Effect.runPromise(AskHistory.times(board, root, events))
    expect((await times(window.slice(1))).reasked).toBeNull()
    expect((await times([removal, ...window.slice(1)])).reasked).toBe(removal.createdAt)
    expect(calls).toEqual([])
    expect((await times(window)).reasked).toBe(removal.createdAt)
    expect(calls).toEqual(["40", "42"])
  })

  test("a failed or incomplete prefix cannot become a first ask in Today or Task's cache", async () => {
    const summary = openAsk("40", "Which?")
    const root = { ...summary.message, version: 49 }
    const first = { cursor: "50", type: "message.posted", createdAt: "2026-12-03T10:00:00.000Z" }
    const removal = { ...first, type: "labels.changed", cursor: "45", payload: { unset: ["ask"] } }
    const window = Array.from({ length: threadEventLimit }, (_, i) => ({ ...first, cursor: String(i + 50) }))
    let polls = 0
    const board = Board.of({
      ...liveBoard({ events: () => Stream.empty, head: Effect.succeed("149") }),
      tasks: ({ state }) => Effect.succeed(state === "open" ? [{ ...summary, message: root }] : []),
      thread: () => Effect.succeed({ message: root, replies: [] }),
      threadEvents: () => Effect.succeed(window),
      poll: () =>
        Effect.suspend(() => {
          polls++
          if (polls % 3 === 1) return Effect.fail(new BoardError({ operation: "poll", message: "offline" }))
          return Effect.succeed({ events: polls % 3 === 2 ? [removal] : [removal, first], cursor: "50" })
        })
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const pages = yield* PageSource
        const today = pages.today.pipe(Effect.map((t) => t.asks[0]?.responseVersion))
        const task = pages.task("40").pipe(Effect.map((t) => t.responseVersion))
        for (const read of [today, task]) {
          const failed = yield* Effect.flip(read)
          expect(failed).toBeInstanceOf(BoardError)
          const incomplete = yield* Effect.flip(read)
          expect(incomplete).toBeInstanceOf(BoardError)
          const version = yield* read
          expect(version).toMatchObject(Option.some({ source: { reasked: Option.some(removal.createdAt) } }))
          const cached = yield* read
          expect(cached).toEqual(version)
        }
        expect(polls).toBe(6)
        // A client claiming a first ask must not get past a failed read, even on retry.
        const send = Actions.use((a) =>
          a.send({
            id: "retry",
            task: root.id,
            channel: root.channel,
            seen: first.createdAt,
            responseVersion: Today.responseVersion({ message: root, replies: [] }, null),
            action: Action.cases.DecisionInWords.make({ text: "Yes" })
          })
        ).pipe(Effect.provide(Actions.live))
        const failed = yield* Effect.flip(send)
        expect(failed).toBeInstanceOf(BoardError)
        const incomplete = yield* Effect.flip(send)
        expect(incomplete).toBeInstanceOf(BoardError)
        const stale = yield* Effect.flip(send)
        expect(stale).toMatchObject({ _tag: "ActionStale" })
        expect(polls).toBe(9)
      }).pipe(Effect.provide(live()), Effect.provideService(Board, board), Effect.scoped)
    )
  })

  test("a task the Board does not have is not found; a Board that fails is a failed read", async () => {
    const read = (code: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const pages = yield* PageSource
          return yield* Effect.flip(pages.task("9"))
        }).pipe(
          Effect.provide(live()),
          Effect.provideService(
            Board,
            Board.of({
              ...liveBoard({ events: () => Stream.empty, head: Effect.succeed("1") }),
              thread: () => Effect.fail(new BoardError({ operation: "thread", message: "no", code }))
            })
          ),
          Effect.scoped
        )
      )
    expect(await read("message_not_found")).toBeInstanceOf(NotFound)
    expect(await read("http_error")).toBeInstanceOf(BoardError)
  })

  test("a reply's ID gives the page of the task it is in; one in a thread that is no task is not found", async () => {
    const root = message({ id: "40", task: task("ready") })
    const reply = message({ id: "42", re: "40", text: "The report is ready." })
    const loose = message({ id: "50", text: "An agent's note" })
    const board = Board.of({
      ...liveBoard({ events: () => Stream.empty, head: Effect.succeed("51") }),
      thread: (id) => Effect.succeed({ message: Number(id) < 50 ? root : loose, replies: [reply] })
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const pages = yield* PageSource
        const page = yield* pages.task("42")
        expect(page).toMatchObject({ id: "40", thread: [{ id: "42", text: "The report is ready." }] })
        expect(yield* Effect.flip(pages.task("51"))).toBeInstanceOf(NotFound)
      }).pipe(Effect.provide(live()), Effect.provideService(Board, board), Effect.scoped)
    )
  })

  test("a Task page finds the worker's claim beyond its timeline window, read once", async () => {
    // The lead's accept claimed it and its complete has not gone through: the claim is the lead's.
    const claim = { actor: "local:user:dev+coordinator", until: "2026-12-03T11:00:00.000Z" }
    const root = message({ id: "40", labels: { wake: "coordinator" }, task: task("claimed", { claim }) })
    const report = message({
      id: "42",
      re: "40",
      by: { actor: "local:user:dev+research", principal: owner, profile: "research" },
      text: "The report is ready."
    })
    const note = message({
      id: "149",
      re: "40",
      by: { actor: "local:user:dev+guest", principal: owner, profile: "guest" },
      text: "Thanks for the report."
    })
    const boundary = { cursor: "50", type: "message.posted", createdAt: "2026-12-03T10:00:00.000Z" }
    const window = Array.from({ length: threadEventLimit }, (_, index) => ({ ...boundary, cursor: String(50 + index) }))
    const older = {
      cursor: "41",
      type: "task.claimed",
      createdAt: "2026-12-03T09:00:00.000Z",
      payload: { by: { profile: "research" } }
    }
    const polls: Array<string | undefined> = []
    const board = Board.of({
      ...liveBoard({ events: () => Stream.empty, head: Effect.succeed("149") }),
      thread: () => Effect.succeed({ message: root, replies: [report, note] }),
      threadEvents: () => Effect.succeed(window),
      poll: (filters, after) => {
        expect(filters.re).toBe("40")
        polls.push(after)
        return Effect.succeed(after === "40" ? { events: [older], cursor: "41" } : { events: [boundary], cursor: "50" })
      }
    })
    const [first, again] = await Effect.runPromise(
      Effect.gen(function* () {
        const pages = yield* PageSource
        return [yield* pages.task("40"), yield* pages.task("40")] as const
      }).pipe(Effect.provide(live()), Effect.provideService(Board, board), Effect.scoped)
    )
    expect(first.submission).toMatchObject({ by: "research", text: "The report is ready." })
    expect(again.submission).toMatchObject({ by: "research" })
    // The second page found the window where the first left it: no read of the history again.
    expect(polls).toEqual(["40", "41"])
  })

  test("a Task page names the worker launched in its pane, on this Board", async () => {
    const url = "http://127.0.0.1:4100/api/board"
    const pane = "block:01a2-worker"
    const root = message({ id: "40", labels: { wake: "coordinator", pane }, task: task("blocked") })
    const report = message({
      id: "42",
      re: "40",
      by: { actor: "local:user:dev+research", principal: owner, profile: "research" },
      text: "The report is ready."
    })
    const board = Board.of({
      ...liveBoard({ events: () => Stream.empty, head: Effect.succeed("42") }),
      thread: () => Effect.succeed({ message: root, replies: [report] })
    })
    // The Board is in the pane's environment.
    const page = async (on: string) => {
      const { layer, run } = await launchDatabase()
      await run((launches) =>
        launches.open(
          launchRow({
            block: pane,
            profile: Profile.make("research"),
            task: BoardId.make("40"),
            env: { BOARD_URL: on, BOARD_PROFILE: "research" }
          })
        )
      )
      return Effect.runPromise(
        Effect.gen(function* () {
          const pages = yield* PageSource
          return yield* pages.task("40")
        }).pipe(
          Effect.provide(PageSource.live.pipe(Layer.provide(layer))),
          Effect.provideService(Board, board),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { BOARD_URL: url } }))),
          Effect.scoped
        )
      )
    }
    expect((await page(url)).submission).toMatchObject({ by: "research", text: "The report is ready." })
    expect((await page("http://127.0.0.1:4200/api/board")).submission).toBeNull()
  })

  test("a request's own task, which others serve, is not one to start", async () => {
    const wake = { wake: "recipes-lead" }
    // Started more than a day ago, and split into parts instead of launched.
    const start = ownersReply(Action.cases.Start.make({ runtime: null, note: null }), "2026-12-03T08:00:00.000Z")
    const holds = thread({ id: "40", labels: wake, task: task("ready") })
    const started = { ...holds, replies: 1, last: start }
    const part = thread({ id: "41", labels: { ...wake, part: "40" }, task: task("claimed") })
    const notes = [message({ id: "9", labels: { state: "current", ...wake }, text: "# Note" })]
    const shown = (
      own: ThreadSummary,
      parts: ReadonlyArray<ThreadSummary>,
      acted: ReadonlyArray<ThreadSummary> = []
    ) => {
      const board = Board.of({
        ...liveBoard({
          events: () => Stream.empty,
          head: Effect.succeed("42"),
          tasks: (query) => Effect.succeed(query.state === "open" ? [own, ...parts] : [])
        }),
        threadsBy: () => Effect.succeed(acted),
        thread: (id) =>
          Effect.succeed(
            id === part.message.id ? { message: part.message, replies: [] } : { message: own.message, replies: [start] }
          ),
        stateNotes: () => Effect.succeed(notes)
      })
      return Effect.runPromise(
        Effect.gen(function* () {
          const pages = yield* PageSource
          const { pending, projects } = yield* pages.today
          return [...pending, ...projects.flatMap(({ ready }) => ready)].map(({ id }) => id)
        }).pipe(Effect.provide(live()), Effect.provideService(Board, board), Effect.scoped)
      )
    }
    expect(await shown(holds, [])).toEqual(["40"])
    expect(await shown(started, [])).toEqual(["40"])
    for (const own of [holds, started]) expect(await shown(own, [part])).toEqual([])
    // Started today: in the threads Today reads whole.
    expect(await shown(started, [], [started])).toEqual(["40"])
    expect(await shown(started, [part], [started])).toEqual([])
  })

  test("a request's page is read from the tasks labelled with it; a part and its card name the request", async () => {
    const words = Action.cases.NoteFromOwner.make({ text: "Plan the sale. Keep it small." })
    const attachments = [{ id: "att_plan", name: "plan.md", type: "text/markdown", size: 10 }]
    const root = { ...ownersReply(words, "2026-12-03T08:00:00.000Z"), id: "40", attachments }
    const part = openAsk("41", "Which weekend?", { ask: "owner", part: "40" })
    const claimed = thread({ id: "43", labels: { part: "40", pane: "block:1" }, task: task("claimed") })
    const lone = message({ id: "42", text: "An agent's note" })
    const queries: Array<unknown> = []
    const board = Board.of({
      ...liveBoard({ events: () => Stream.empty, head: Effect.succeed("42") }),
      stateNotes: () => Effect.succeed([message({ id: "9", labels: { state: "current" }, text: "# Note" })]),
      tasks: (query) => {
        queries.push(query.label)
        const found = query.label === undefined ? query.state === "open" : query.label.part === "40"
        return Effect.succeed(found ? [part, claimed] : [])
      },
      thread: (id) =>
        Effect.succeed({ message: { "40": root, "41": part.message, "43": claimed.message }[id] ?? lone, replies: [] })
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const pages = yield* PageSource
        const page = yield* pages.task("40")
        expect(page).toMatchObject({ title: "Plan the sale.", brief: "Keep it small.", state: null })
        expect(Option.map(page.request, ({ asks }) => asks.map(({ id }) => id))).toEqual(Option.some(["41"]))
        expect(queries).toEqual([{ part: "40" }])
        // A file on the opening post is one the page lists and opens.
        expect(filesWith(page, "att_plan").map(({ name }) => name)).toEqual(["plan.md"])
        const named = Option.some({ id: "40", title: "Plan the sale." })
        const own = yield* pages.task("41")
        expect(own.partOf).toEqual(named)
        expect(own.request).toEqual(Option.none())
        const today = yield* pages.today
        expect(today.asks).toMatchObject([{ request: named }])
        const line = { id: "40", title: "Plan the sale.", parts: { asks: 1, states: ["working"] } }
        expect(today.assigned).toMatchObject([line])
        const { work } = yield* pages.project("recipes")
        expect(work.map(({ items, kind }) => [kind, items])).toMatchObject([["working", [line]]])
        expect(yield* Effect.flip(pages.task("42"))).toBeInstanceOf(NotFound)
      }).pipe(Effect.provide(live()), Effect.provideService(Board, board), Effect.scoped)
    )
  })

  test("a task labelled with a reply of a request's thread stands alone, and an ask still names the request", async () => {
    const words = Action.cases.NoteFromOwner.make({ text: "Plan the sale." })
    const root = { ...ownersReply(words, "2026-12-03T08:00:00.000Z"), id: "40" }
    const ask = openAsk("41", "Which weekend?", { ask: "owner", part: "45" })
    const claimed = thread({ id: "43", labels: { part: "45", pane: "block:1" }, task: task("claimed") })
    const board = Board.of({
      ...liveBoard({ events: () => Stream.empty, head: Effect.succeed("42") }),
      tasks: ({ label, state }) => Effect.succeed(label?.part === "45" || state === "open" ? [ask, claimed] : []),
      thread: (id) => Effect.succeed({ message: { "41": ask.message, "43": claimed.message }[id] ?? root, replies: [] })
    })
    const today = await Effect.runPromise(
      Effect.flatMap(PageSource, (pages) => pages.today).pipe(
        Effect.provide(live()),
        Effect.provideService(Board, board),
        Effect.scoped
      )
    )
    expect(today.assigned).toMatchObject([{ id: "43" }])
    expect(today.asks).toMatchObject([{ request: Option.some({ id: "40", title: "Plan the sale." }) }])
  })

  test("Today reads what a worker does since its latest claim, and does without a thread it cannot read", async () => {
    const working = (id: string, epoch: number) =>
      thread({ id, task: task("claimed", { epoch, claim: { actor: "local:user:dev+sample-worker" } }) })
    const [first, again, gone] = [working("43", 1), working("44", 2), working("45", 1)]
    const says = (hour: number, text: string) =>
      message({
        text,
        by: { ...first.message.by, profile: "sample-worker" },
        createdAt: `2026-12-03T0${hour}:00:00.000Z`
      })
    const claimed = { cursor: "9", type: "task.claimed", createdAt: "2026-12-03T02:00:00.000Z" }
    const events: Array<string> = []
    const board = Board.of({
      ...liveBoard({ events: () => Stream.empty, head: Effect.succeed("42") }),
      tasks: ({ state }) => Effect.succeed(state === "open" ? [first, again, gone] : []),
      threadEvents: (id) => Effect.sync(() => (events.push(id), [claimed])),
      thread: (id) =>
        id === "45"
          ? Effect.fail(new BoardError({ operation: "thread", message: "not found" }))
          : Effect.succeed({ message: id === "43" ? first.message : again.message, replies: [says(1, "- [ ] Write")] })
    })
    const today = await Effect.runPromise(
      Effect.flatMap(PageSource, (pages) => pages.today).pipe(
        Effect.provide(live()),
        Effect.provideService(Board, board),
        Effect.scoped
      )
    )
    expect(today.assigned.map(({ id, steps }) => [id, Option.isSome(steps)])).toEqual([
      ["45", false],
      ["44", false],
      ["43", true]
    ])
    // Its events are read only for a task claimed more than once.
    expect(events).toEqual(["44"])
  })

  test("Today goes on after the Board's feed fails: the feed is taken again, with a fresh Today first", async () => {
    let feeds = 0
    const refused = new BoardError({ operation: "events", message: "invalid token", code: "unauthorized" })
    const change: BoardEvent = { cursor: "42", type: "message.posted", createdAt: "2026-12-03T10:00:00.000Z" }
    const board = liveBoard({
      events: () => {
        feeds++
        // The first feed dies as a restarted Board's does; the second carries on.
        return feeds === 1 ? Stream.fail(refused) : Stream.concat(Stream.make(change), Stream.never)
      },
      head: Effect.succeed("41")
    })
    const todays = await Effect.runPromise(
      Effect.gen(function* () {
        const pages = yield* PageSource
        return yield* pages.watchToday.pipe(Stream.take(4), Stream.runCollect)
      }).pipe(Effect.provide(live()), Effect.provideService(Board, board), Effect.scoped)
    )
    expect(todays.map((today) => today.feedLost)).toEqual([false, true, false, false])
    expect(todays[1]?.generatedAt).toBe(todays[0]?.generatedAt)
    expect(feeds).toBe(2)
  }, 15_000)

  test("the feed is taken again 2 s after a failure, doubling to 10 s; each fresh Today starts that over", async () => {
    const asks: Array<number> = [] // when the Board was asked, in ms from the start
    const refused = new BoardError({ operation: "head", message: "connection refused" })
    const board = liveBoard({
      // Down for the first 30 s.
      head: Effect.flatMap(Clock.currentTimeMillis, (now) => {
        asks.push(now)
        return now < 30_000 ? Effect.fail(refused) : Effect.succeed("41")
      }),
      // Up again, it refuses its feed each time, after a fresh Today.
      events: () => Stream.fail(refused),
      // No open task: what leads owe reads the head too, and only the feed's asks are counted here.
      tasks: () => Effect.succeed([])
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const pages = yield* PageSource
        yield* pages.watchToday.pipe(Stream.runDrain, Effect.forkScoped)
        yield* TestClock.adjust("40 seconds")
      }).pipe(
        Effect.provide(live()),
        Effect.provideService(Board, board),
        Effect.provide(TestClock.layer()),
        Effect.scoped
      )
    )
    // Down: 2, 4 and 8 s apart, then 10. Up at 34 s, each refused feed is 2 s apart: each fresh Today starts the
    // delays over.
    expect(asks).toEqual([0, 2_000, 6_000, 14_000, 24_000, 34_000, 36_000, 38_000, 40_000])
  })
})
