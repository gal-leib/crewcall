/** The browser side of an answer: what the page sends, keeps, hides and says when the Board or the stream fails. */
import { describe, expect, test } from "bun:test"
import { Action } from "@orchestration/core/Action"
import { ActionRejected, ActionStale, type SendAction } from "@orchestration/core/ActionRequest"
import { BoardError } from "@orchestration/core/BoardError"
import { NotFound, Start, ThreadEvent, ThreadRow } from "@orchestration/core/Pages"
import * as Question from "@orchestration/core/Question"
import * as Sample from "@orchestration/core/Sample"
import type * as Today from "@orchestration/core/Today"
import { type Ask, AskBody } from "@orchestration/core/Today"
import { Cause, Effect, Option, Queue, Schedule, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
  changed,
  closed,
  failureOf,
  heldNotes,
  heldTasks,
  initial,
  keptJson,
  opened,
  optionTapped,
  type OutboxStages,
  quoted,
  quoteOf,
  retryUnknown,
  sentAt,
  settle,
  submitted
} from "../src/client/actions.ts"
import { opening, read } from "../src/client/markdown.ts"
import { canAct, canStart, eventWords, threadRows, threadShown } from "../src/client/pages/TaskPage.ts"
import {
  asLoadError,
  followToday,
  keepOpen,
  lastRead,
  sentAsks,
  type Snapshot,
  tryAgain,
  Unreadable
} from "../src/client/queries.ts"
import { describe as describeAction } from "../src/client/ui.ts"

const sample = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00.000Z"))
const [first, second] = sample.today.asks
if (first === undefined || second === undefined) throw new Error("the sample has two asks")

const quiet: OutboxStages = { held: [], sending: [], undone: [], failed: [], sent: [] }
describe("an option is itself, never its neighbour", () => {
  const q: Question.Question = {
    question: "Which?",
    why: null,
    options: [
      { name: "Pilot", happens: "a pilot.", cost: null },
      { name: "Pilot plus Europe", happens: "more.", cost: null }
    ],
    recommendation: { option: "Pilot", reason: "it is smaller" },
    know: [],
    dontKnow: [],
    details: null
  }
  const [pilot, europe] = q.options
  if (pilot === undefined || europe === undefined) throw new Error("two options")

  test("only one option is the lead's pick, and each sends its own whole name", () => {
    expect(Question.isRecommended(q, pilot)).toBe(true)
    expect(Question.isRecommended(q, europe)).toBe(false)
    const ask = { ...first, kind: "decision" as const }
    expect(optionTapped(ask, europe).action).toEqual({ _tag: "Decision", option: "Pilot plus Europe", note: null })
  })

  test("on a review, an option accepts by the option's whole name", () => {
    expect(optionTapped({ ...first, body: AskBody.cases.Submission.make({}) }, europe).action).toEqual({
      _tag: "Accept",
      option: "Pilot plus Europe",
      note: null
    })
  })
})

describe("a failure says whether anything may have been written", () => {
  test("a busy task after a lost response stays uncertain until the same request succeeds", async () => {
    const busy = new ActionStale({ message: "Task busy", busy: true })
    expect(failureOf(busy).unsure).toBe(true)
    let attempts = 0
    const write = Effect.suspend((): Effect.Effect<string, BoardError | ActionStale> => {
      if (++attempts === 1) return Effect.fail(new BoardError({ operation: "reply", message: "response lost" }))
      if (attempts === 2) return Effect.fail(busy)
      return Effect.succeed("original receipt")
    })
    expect(await Effect.runPromise(write.pipe(retryUnknown, Effect.orDie))).toBe("original receipt")
    expect(attempts).toBe(3)
  })

  test("the shared policy retries a lost answer and stops at a typed refusal", async () => {
    for (const error of [
      new ActionRejected({ message: "Read only" }),
      new ActionStale({ message: "Changed" }),
      new NotFound({ what: "task #9" })
    ]) {
      let attempts = 0
      const write = Effect.failSync(() =>
        ++attempts === 1 ? new BoardError({ operation: "reply", message: "timeout" }) : error
      )
      expect(await Effect.runPromise(write.pipe(retryUnknown, Effect.flip))).toBe(error)
      expect(attempts).toBe(2)
    }
  })

  test("the server's refusal is definite; a lost answer is not", () => {
    expect(failureOf(new ActionStale({ message: "The lead wrote since you looked: read it first." }))).toEqual({
      message: "The lead wrote since you looked: read it first.",
      unsure: false
    })
    expect(failureOf(new BoardError({ operation: "reply", message: "timeout" }))).toEqual({
      message: "the Board said: timeout",
      unsure: true
    })
    expect(failureOf(new Error("fetch failed")).unsure).toBe(true)
  })
})

describe("a page's failed read", () => {
  const failed = <E>(error: E) => Effect.runPromise(Effect.flip(asLoadError(Effect.fail(error))))

  test("is a Board error whatever broke, and is read again", async () => {
    const error = await failed(new Error("Failed to fetch"))
    expect(error).toBeInstanceOf(BoardError)
    expect(tryAgain(AsyncResult.fail(error))).toBe("2 seconds")
  })

  test("leaves what the page read last on it, unless it is there no more", () => {
    const previousSuccess = Option.some(AsyncResult.success("a task"))
    const failed = (error: BoardError | NotFound) => lastRead(AsyncResult.fail(error, { previousSuccess }))
    expect(AsyncResult.isSuccess(failed(new BoardError({ operation: "read", message: "away" })))).toBe(true)
    expect(AsyncResult.isFailure(failed(new NotFound({ what: "task #9" })))).toBe(true)
  })

  test("stays what the server said when nothing is there, and is not read again", async () => {
    const error = await failed(new NotFound({ what: "task #9" }))
    expect(error).toBeInstanceOf(NotFound)
    expect(tryAgain(AsyncResult.fail(error))).toBeUndefined()
  })
})

describe("a page that cannot decode what the server sends", () => {
  const minute = 60_000
  const missing = Schema.decodeUnknownEffect(Schema.Struct({ area: Schema.String }))({})
  const feed = <E>(read: Effect.Effect<unknown, E>) =>
    Effect.ignore(keepOpen(Stream.fromEffectDrain(read), Schedule.recurs(2)).pipe(Stream.runDrain))
  const page = <E>(read: Effect.Effect<unknown, E>) => Effect.ignore(asLoadError(read))
  // What the page is told, open for `age`, once `reads` have failed.
  const told = (age: number, ...reads: ReadonlyArray<Effect.Effect<void>>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { reload } = Unreadable.defaultValue()
        yield* Effect.all(reads).pipe(Effect.provideService(Unreadable, { openedAt: Date.now() - age, reload }))
        yield* Queue.end(reload)
        return yield* Stream.runCollect(Stream.fromQueue(reload))
      })
    )

  test("loads again, told once by the Today stream or a page's read however often they fail", async () => {
    expect(await told(2 * minute, feed(missing), page(missing))).toEqual([true])
    expect(await told(2 * minute, page(missing))).toEqual([true])
  })

  test("does not when it was only just loaded", async () => {
    expect(await told(0, feed(missing))).toEqual([false])
  })

  test("does not for a lost connection, a clean end or what the server says", async () => {
    const away = Effect.fail(new Cause.TimeoutError())
    const refused = Effect.fail(new NotFound({ what: "task #9" }))
    expect(await told(2 * minute, feed(away), feed(Effect.void), page(away), page(refused))).toEqual([])
  })
})

describe("a sent ask stays hidden only until Today has caught up", () => {
  const today = (asks: ReadonlyArray<Ask>): Today.Today => ({ ...sample.today, asks: [...asks] })
  const at = "2026-12-03T12:00:00.000Z"
  const stale = { ...first, lastActivityAt: "2026-12-03T11:00:00.000Z" }
  const reopened = { ...first, lastActivityAt: "2026-12-03T12:00:01.000Z" }

  test("a Today from before the write is overlaid", () => {
    const sent = sentAsks()
    sent.record(first.id, at)
    expect(sent.overlay(today([stale, second])).asks.map((a) => a.id)).toEqual([second.id])
  })

  test("a fast reply of the lead's shows at once, even if the ask never left the list", () => {
    const sent = sentAsks()
    sent.record(first.id, at)
    expect(sent.overlay(today([reopened])).asks.map((a) => a.id)).toEqual([first.id])
    // And the entry is gone: a later stale copy is not hidden by it.
    expect(sent.overlay(today([stale])).asks.map((a) => a.id)).toEqual([first.id])
  })
})

describe("the Task page's controls follow the Board", () => {
  const task = sample.tasks.get(first.id)
  if (task === undefined) throw new Error("no task page")
  const waiting = { ...task, waitingOn: "owner" as const, answer: null, lastActivityAt: "2026-12-03T11:00:00.000Z" }

  test("off while held, and after a send until the page has read past it", () => {
    expect(canAct(waiting, { held: false, sentAt: null })).toBe(true)
    expect(canAct(waiting, { held: true, sentAt: null })).toBe(false)
    expect(canAct(waiting, { held: false, sentAt: "2026-12-03T11:30:00.000Z" })).toBe(false)
  })

  test("on again once the lead has written after the answer, as the Board says", () => {
    const later = { ...waiting, lastActivityAt: "2026-12-03T11:40:00.000Z" }
    expect(canAct(later, { held: false, sentAt: "2026-12-03T11:30:00.000Z" })).toBe(true)
    expect(
      canAct(
        { ...later, answer: { action: Action.cases.DecisionInWords.make({ text: "x" }), at: "", pending: true } },
        { held: false, sentAt: null }
      )
    ).toBe(false)
  })
})

describe("Start it on a later task follows the Board too", () => {
  const task = sample.tasks.get(first.id)
  if (task === undefined) throw new Error("no task page")
  const parked = {
    ...task,
    waitingOn: null,
    answer: null,
    start: {
      trigger: Start.cases.Words.make({ words: "the director says start" }),
      blockedBy: [],
      lead: "app-test-lead"
    },
    lastActivityAt: "2026-12-03T11:00:00.000Z"
  }

  test("offered on a later task the page can start; off while held, and after a send until read past it", () => {
    expect(canStart(parked, { held: false, sentAt: null })).toBe(true)
    expect(canStart(parked, { held: true, sentAt: null })).toBe(false)
    expect(canStart(parked, { held: false, sentAt: "2026-12-03T11:30:00.000Z" })).toBe(false)
    expect(
      canStart(
        { ...parked, lastActivityAt: "2026-12-03T11:40:00.000Z" },
        { held: false, sentAt: "2026-12-03T11:30:00.000Z" }
      )
    ).toBe(true)
  })

  test("never on a task the page offers no start for", () => {
    expect(canStart({ ...parked, start: null }, { held: false, sentAt: null })).toBe(false)
    expect(canStart(task, { held: false, sentAt: null })).toBe(false)
  })
})

describe("the director can always write to the lead from a Task page", () => {
  const target = {
    task: "2901",
    channel: "recipes",
    seen: "2026-12-03T11:00:00.000Z",
    lead: "recipes-lead"
  }

  const page = { id: target.task, state: "claimed", lastActivityAt: target.seen } as const

  test("the box sends a note about the task, to its lead", () => {
    const typing = changed(opened(initial, quiet, target), quiet, " Fix the wait. ")
    const queued = submitted(typing, quiet, Option.some(page))
    expect(queued?.message.request).toMatchObject({
      task: "2901",
      channel: "recipes",
      seen: "2026-12-03T11:00:00.000Z",
      action: { _tag: "NoteFromOwner", text: "Fix the wait." }
    })
    expect(queued?.message.lead).toBe("recipes-lead")
    expect(queued?.state.compose).toBeNull()
  })

  test("a quote opens the note box, and goes below what is already written there", () => {
    const first = quoted(initial, quiet, target, quoteOf("design.md", "One run\n\nper kitchen."))
    expect(first.compose).toMatchObject({ task: "2901", text: "From design.md:\n> One run\n> per kitchen.\n\n" })
    const written = changed(first, quiet, `${first.compose?.text}Why?`)
    expect(quoted(written, quiet, target, quoteOf("design.md", "3 tries")).compose?.text).toBe(
      "From design.md:\n> One run\n> per kitchen.\n\nWhy?\n\nFrom design.md:\n> 3 tries\n\n"
    )
  })

  test("the tab keeps written words until they are sent or cancelled, and those an Undo gives back", () => {
    const written = changed(opened(initial, quiet, target), quiet, "half a note")
    expect(keptJson(written)).toContain("half a note")
    expect(keptJson(closed(written, quiet))).not.toContain("half a note")
    const sent = submitted(written, quiet, Option.some(page))
    if (sent === null) throw new Error("not sent")
    const { key } = sent.message
    expect(keptJson(settle(sent.state, quiet))).toContain("half a note")
    const stored = { ...quiet, sent: [{ key, request: sent.message.request, at: "" }] }
    expect(keptJson(settle(sent.state, stored))).not.toContain("half a note")
    const undone = { ...quiet, undone: [key] }
    expect(settle(sent.state, undone)).toMatchObject({ compose: { text: "half a note" }, queued: [] })
  })

  test("a handle in a quote wakes no one, and an address stays as it is", () =>
    expect(quoteOf("a.md", "Ask @dev/demo or @[local:user:dev+demo], not a@b.example")).toBe(
      "From a.md:\n> Ask `@dev/demo` or `@[local:user:dev+demo]`, not a@b.example\n\n"
    ))

  test("nor does one that is code in the quote already", () =>
    expect(quoteOf("a.md", "run `post @dev` now")).toBe("From a.md:\n> run 'post `@dev`' now\n\n"))

  test("a task note uses the matching page at Send, including completion while typing", () => {
    const typing = changed(opened(initial, quiet, target), quiet, "Thanks")
    expect(submitted(typing, quiet)).toBeNull()
    expect(submitted(typing, quiet, Option.some({ ...page, id: "other" }))).toBeNull()
    const lastActivityAt = "2026-12-03T12:00:00.000Z"
    const queued = submitted(typing, quiet, Option.some({ ...page, state: "completed", lastActivityAt }))
    expect(queued?.message.request).toMatchObject({ fromCompleted: true, seen: lastActivityAt })
  })

  test("a rejected queued note keeps the draft through a task refresh and needs another Send", () => {
    const typing = changed(opened(initial, quiet, target), quiet, "Keep this draft")
    const queued = submitted(typing, quiet, Option.some(page))
    if (!queued) throw new Error("nothing queued")
    expect(queued.message.request.fromCompleted).toBe(false)
    const restored = settle(queued.state, { ...quiet, failed: [queued.message.key] })
    expect(restored.compose?.text).toBe("Keep this draft")
    expect(restored.queued).toEqual([])
    const retry = submitted(restored, quiet, Option.some({ ...page, state: "completed" }))
    expect(retry?.message.request).toMatchObject({ fromCompleted: true, action: { text: "Keep this draft" } })
  })

  test("a held note hides nothing: the task stays on every list, and its answer controls stay on", () => {
    const queued = submitted(changed(opened(initial, quiet, target), quiet, "Hi"), quiet, Option.some(page))
    if (!queued) throw new Error("nothing queued")
    const holding: OutboxStages = { ...quiet, held: [{ key: queued.message.key, request: queued.message.request }] }
    expect([...heldTasks(holding)]).toEqual([])
    expect([...heldNotes(holding)]).toEqual(["2901"])
    // An answer held for the same task, or on its way, is still an answer.
    const answer: SendAction = {
      ...queued.message.request,
      action: Action.cases.Decision.make({ option: "A", note: null })
    }
    const both: OutboxStages = { ...quiet, held: [...holding.held, { key: "a", request: answer }] }
    expect([...heldTasks({ ...quiet, sending: [{ key: "a", request: answer }] })]).toEqual(["2901"])
    expect([...heldTasks(both)]).toEqual(["2901"])
    // Once stored it keeps the controls off until the page has read it; a question leaves them on.
    expect(sentAt({ ...quiet, sent: [{ key: "a", request: answer, at: "9" }] }, "2901")).toBe("9")
    const question = { ...answer, action: Action.cases.QuestionFirst.make({ text: "Why?" }) }
    expect(sentAt({ ...quiet, sent: [{ key: "q", request: question, at: "9" }] }, "2901")).toBeNull()
  })

  test("the thread shows its newest messages first, a watcher's alerts only with the earlier ones", () => {
    const message = (id: string, role: "worker" | "watcher" | "lead") =>
      ThreadRow.cases.Message.make({ id, by: role, role, at: "", text: id, data: [], files: [] })
    const idOf = (row: ThreadRow) => (ThreadRow.guards.Message(row) ? row.id : eventWords(row.event))
    const thread = [
      message("1", "watcher"),
      message("2", "worker"),
      message("3", "worker"),
      message("4", "worker"),
      message("5", "lead"),
      message("6", "watcher"),
      message("7", "worker")
    ]
    const newest = threadRows(thread, false)
    expect(newest.rows.map(idOf)).toEqual(["7", "5", "4", "3"])
    expect(newest.rows).toHaveLength(threadShown)
    expect(newest.hidden).toBe(3)
    expect(threadRows(thread, true)).toMatchObject({ hidden: 0 })
    expect(threadRows(thread, true).rows.map(idOf)).toEqual(["7", "6", "5", "4", "3", "2", "1"])
    expect(threadRows(thread.slice(1, 4), false)).toMatchObject({ hidden: 0 })
  })

  test("what happened to the task is marked between the messages, down to the next hidden one", () => {
    const message = (id: string) =>
      ThreadRow.cases.Message.make({ id, by: "worker", role: "worker", at: "", text: id, data: [], files: [] })
    const mark = (event: ThreadEvent) => ThreadRow.cases.Event.make({ at: "", event })
    const E = ThreadEvent.cases
    const thread = [
      mark(E.PickedUp.make({ by: "worker", again: false })),
      message("1"),
      message("2"),
      mark(E.Unblocked.make({ by: "lead" })),
      mark(E.PickedUp.make({ by: "worker", again: true })),
      message("3"),
      message("4"),
      message("5"),
      message("6"),
      mark(E.StoppedToAsk.make({ by: "worker" }))
    ]
    const newest = threadRows(thread, false)
    // Four messages, with the markers around them; a marker is no message and is not counted as hidden.
    expect(newest.rows.map((row) => (ThreadRow.guards.Message(row) ? row.id : eventWords(row.event)))).toEqual([
      "worker stopped to ask",
      "6",
      "5",
      "4",
      "3",
      "worker picked it up again",
      "lead unblocked it"
    ])
    expect(newest.hidden).toBe(2)
    expect(threadRows(thread, true).rows).toHaveLength(thread.length)
  })

  test("a brief opens with its first section's text, never with a heading alone", () => {
    const goal = `Get the oven timer into the spring menu. ${"It is the timer the cooks asked for. ".repeat(12)}`
    const brief = read(`## Goal\n${goal}\n\n## Decided\n- Ring once, not twice.\n\n## Limits\n- Leave the clock alone.`)
    const shown = opening(brief, 70)
    expect(shown.document.blocks.map((block) => block._tag)).toEqual(["Heading", "Paragraph"])
    expect(shown.more).toBe(true)
    // A short document is whole.
    expect(opening(read("## Goal\nShip it."), 70).more).toBe(false)
  })
})

describe("the Today stream opens again after a clean end", () => {
  test("a response that just ends is reopened", async () => {
    let opens = 0
    const once = Stream.suspend(() => {
      opens++
      return Stream.make(opens)
    })
    const seen = await Effect.runPromise(
      keepOpen(once, Schedule.spaced("1 millis")).pipe(Stream.take(3), Stream.runCollect)
    )
    expect(seen).toEqual([1, 2, 3])
  })
})

describe("The director's answers reach the page as data, and the page words them", () => {
  test("their action from the app", () => {
    expect(describeAction(Action.cases.Decision.make({ option: "Small ones", note: null }))).toBe(
      "You chose Small ones."
    )
    expect(describeAction(Action.cases.Decisions.make({ options: ["Small ones", "One week"], note: null }))).toBe(
      "You chose Small ones; One week."
    )
    expect(describeAction(Action.cases.Accept.make({ option: "a stop after 3 tries", note: null }))).toBe(
      "You accepted it, with a stop after 3 tries."
    )
    expect(describeAction(Action.cases.Start.make({ runtime: null, note: null }))).toBe("You started it.")
    expect(describeAction(Action.cases.Start.make({ runtime: "codex", note: null }))).toBe("You started it (on Codex).")
  })
})

describe("Today recovery", () => {
  const old = sample.today
  const fresh = { ...old, generatedAt: "2026-12-03T12:01:00.000Z" }
  const newer = { ...old, generatedAt: "2026-12-03T12:02:00.000Z" }
  const recovery = Effect.gen(function* () {
    const events = yield* Queue.make<Today.Today>()
    const reads = yield* Queue.make<Effect.Effect<Today.Today, string>>()
    const started = yield* Queue.make<void>()
    const results = yield* Queue.make<Snapshot>()
    let initial = true
    const feed = Stream.suspend(() => {
      if (!initial) return Stream.fromQueue(events)
      initial = false
      return Stream.succeed(old)
    })
    yield* followToday(
      feed,
      Effect.andThen(Queue.offer(started, undefined), Effect.flatten(Queue.take(reads))),
      Stream.never,
      sentAsks(),
      Schedule.spaced("1 millis")
    ).pipe(
      Stream.runForEach((snapshot) => Queue.offer(results, snapshot)),
      Effect.forkScoped
    )
    const next = Queue.take(results)
    expect((yield* next).disconnected).toBe(false)
    expect((yield* next).disconnected).toBe(true)
    yield* Queue.take(started)
    return { events, reads, next, started }
  })

  test("a GET needs a healthy stream and older replays and ticks cannot replace it", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { events, reads, next } = yield* recovery
          yield* Queue.offer(reads, Effect.succeed(fresh))
          expect(yield* next).toMatchObject({ generatedAt: fresh.generatedAt, disconnected: true })
          yield* Queue.offer(events, { ...old, feedLost: true })
          expect(yield* next).toMatchObject({ generatedAt: fresh.generatedAt, disconnected: true })
          yield* Queue.offer(events, old)
          expect(yield* next).toMatchObject({ generatedAt: fresh.generatedAt, disconnected: false })
          yield* Queue.offer(events, { ...old, readAt: old.generatedAt, generatedAt: newer.generatedAt })
          expect((yield* next).generatedAt).toBe(fresh.generatedAt)
        })
      )
    ))

  test("a failed read leaves replay paused, a fresh event recovers and wins against the retry", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { events, reads, next, started } = yield* recovery
          yield* Queue.offer(reads, Effect.fail("offline"))
          expect((yield* next).disconnected).toBe(true)
          yield* Queue.offer(events, fresh)
          expect((yield* next).disconnected).toBe(true)
          yield* Queue.take(started)
          yield* Queue.offer(events, newer)
          expect(yield* next).toMatchObject({ generatedAt: newer.generatedAt, disconnected: false })
          yield* Queue.offer(reads, Effect.succeed(fresh))
          expect((yield* next).generatedAt).toBe(newer.generatedAt)
        })
      )
    ))

  test("a newer first replay and its clock tick stay paused through GET failure until retry", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { events, reads, next } = yield* recovery
          yield* Queue.offer(events, fresh)
          yield* Queue.offer(events, { ...fresh, readAt: fresh.generatedAt, generatedAt: newer.generatedAt })
          expect(yield* next).toMatchObject({ readAt: fresh.generatedAt, disconnected: true })
          yield* Queue.offer(reads, Effect.fail("offline"))
          expect((yield* next).disconnected).toBe(true)
          yield* Queue.offer(reads, Effect.succeed(newer))
          expect(yield* next).toMatchObject({ generatedAt: newer.generatedAt, disconnected: false })
        })
      )
    ))

  test("even a successful retry cannot clear an active feed loss", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { events, reads, next } = yield* recovery
          yield* Queue.offer(events, { ...old, feedLost: true })
          expect((yield* next).disconnected).toBe(true)
          yield* Queue.offer(reads, Effect.fail("offline"))
          expect((yield* next).disconnected).toBe(true)
          yield* Queue.offer(reads, Effect.succeed(fresh))
          expect(yield* next).toMatchObject({ generatedAt: fresh.generatedAt, feedLost: true, disconnected: true })
          yield* Queue.offer(events, newer)
          expect((yield* next).disconnected).toBe(false)
        })
      )
    ))

  test("loss followed by a healthy replay of the same read cannot corroborate a failed GET", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { events, reads, next } = yield* recovery
          yield* Queue.offer(events, { ...fresh, feedLost: true })
          expect((yield* next).disconnected).toBe(true)
          yield* Queue.offer(reads, Effect.fail("offline"))
          expect((yield* next).disconnected).toBe(true)
          yield* Queue.offer(events, fresh)
          expect((yield* next).disconnected).toBe(true)
          yield* Queue.offer(reads, Effect.succeed(newer))
          expect((yield* next).disconnected).toBe(false)
        })
      )
    ))

  test("a conflicting read at the same instant stays fenced across replay and ticks until a later read", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { events, reads, next, started } = yield* recovery
          const other = { ...fresh, answered: { total: 999, pending: 0 } }
          yield* Queue.offer(reads, Effect.succeed(fresh))
          expect((yield* next).disconnected).toBe(true)
          yield* Queue.offer(events, other)
          expect((yield* next).disconnected).toBe(true)
          yield* Queue.take(started)
          yield* Queue.offer(events, other)
          yield* Queue.offer(events, { ...other, readAt: other.generatedAt, generatedAt: newer.generatedAt })
          expect(yield* next).toMatchObject({ generatedAt: fresh.generatedAt, disconnected: true })
          yield* Queue.offer(reads, Effect.succeed(newer))
          expect(yield* next).toMatchObject({ generatedAt: newer.generatedAt, disconnected: false })
        })
      )
    ))

  test("identical tied reads allow subsequent clock ticks", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { events, reads, next } = yield* recovery
          yield* Queue.offer(reads, Effect.succeed(fresh))
          expect((yield* next).disconnected).toBe(true)
          yield* Queue.offer(events, fresh)
          expect((yield* next).disconnected).toBe(false)
          yield* Queue.offer(events, { ...fresh, readAt: fresh.generatedAt, generatedAt: newer.generatedAt })
          expect(yield* next).toMatchObject({ generatedAt: newer.generatedAt, disconnected: false })
        })
      )
    ))
})
