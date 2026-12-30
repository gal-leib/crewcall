import { describe, expect, test } from "bun:test"
import * as Action from "@orchestration/core/Action"
import * as Sample from "@orchestration/core/Sample"
import * as Today from "@orchestration/core/Today"
import { Array, Effect, Option } from "effect"
import { HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { askText, message, openAsk, stored, withReplies } from "../../../packages/core/test/fixtures.ts"
import { SendOwnerAction } from "../src/client/actions.ts"
import { NoteWindow, Outbox, OutboxMessage, UndoWindow } from "../src/client/outbox.ts"
import { dayWords, greeting, TodayPage } from "../src/client/pages/TodayPage.ts"
import { askTitle } from "../src/client/ui.ts"

const box = HtmlLocator.role("textbox", { name: "Anything to add?" })

// Takes back the action in the window, which leaves nothing for the story to settle.
const undo = (outbox: Story.Steps<typeof Outbox>) => {
  const [held] = outbox.model.held
  if (held === undefined) throw new Error("nothing is held")
  const { key } = held
  return outbox
    .keepPending(UndoWindow)
    .send(OutboxMessage.Undid({ key }))
    .resolve(UndoWindow, OutboxMessage.Elapsed({ key }))
    .resolve(NoteWindow, OutboxMessage.NoteElapsed({ key }))
}

// A page with the Outbox it shares: `pass` hands over what the page sent, and gives it what the Outbox then holds.
const withOutbox = Effect.fnUntraced(function* () {
  const s = yield* HtmlScene.make(TodayPage, { open: null })
  const outbox = yield* Story.make(Outbox, {})
  const pass = () => {
    for (const { message } of s.current.sent) {
      if (!OutboxMessage.guards.Answered(message)) throw new Error("not an answer")
      outbox.send(message)
      s.sent(Outbox, message)
    }
    return s.shared(Outbox, outbox.model)
  }
  const click = (name: string) => {
    s.click(HtmlLocator.role("button", { name }))
    return pass()
  }
  const type = (words: string) => {
    s.type(box, words)
    return pass()
  }
  return { s, outbox, pass, click, type }
})

test("Today greets by local hour, keeping the evening greeting after midnight", () => {
  expect(greeting(0)).toBe("Good evening")
  expect(greeting(4)).toBe("Good evening")
  expect(greeting(5)).toBe("Good morning")
  expect(greeting(11)).toBe("Good morning")
  expect(greeting(12)).toBe("Good afternoon")
  expect(greeting(17)).toBe("Good afternoon")
  expect(greeting(18)).toBe("Good evening")
  expect(greeting(23)).toBe("Good evening")
})

test("Today greets the director by OWNER_NAME, and by no name when it is unset", () =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const { today } = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00.000Z"))
        const headline = Effect.fnUntraced(function* (page: typeof today) {
          const s = yield* HtmlScene.make(TodayPage, { open: null })
          return s.loaded("today", { ...page, disconnected: false })
        })
        const now = greeting(new Date().getHours())
        const named = yield* headline({ ...today, ownerName: Option.some("Sam") })
        named.expect(Locator.text(`${now}, Sam.`)).toExist()
        const unnamed = yield* headline(today)
        unnamed.expect(Locator.text(`${now}.`)).toExist()
      })
    )
  ))

test("Today says where a request stands on its one line, which opens its page", () =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const { today } = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00.000Z"))
        const s = yield* HtmlScene.make(TodayPage, { open: null })
        s.loaded("today", { ...today, disconnected: false })
        const line = HtmlLocator.role("link", { name: /Get the recipe book ready.*Waits for you/ })
        s.expect(line).toHaveAttributes({ href: "/tasks/221" })
        s.expect(Locator.text("recipes · Waits for you · 9m ago")).toExist()
        s.expect(Locator.text("1 question for you · 1 working · 1 with the lead · 2 done")).toExist()
        // A part that landed stays listed.
        s.expect(Locator.text("Price list test setup")).toExist()
      })
    )
  ))

test("Today says who has each thing under way and where it is; a tap counts only on the line it began on", () =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const { today } = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00.000Z"))
        const s = yield* HtmlScene.make(TodayPage, { open: null })
        s.loaded("today", { ...today, disconnected: false })
        const line = (name: RegExp) => HtmlLocator.role("link", { name })
        s.expect(HtmlLocator.role("heading", { name: "Under way" })).toExist()
        s.expect(HtmlLocator.role("heading", { name: "Assigned" })).toBeAbsent()
        // Its worker and step; a request names the worker its words are from; an answer waits with the lead.
        const step = line(/orchestration-mock · 5m ago.*3 of 5 · Put it into the mock/)
        s.expect(step).toHaveAttributes({ href: "/tasks/302", "data-decision": "302" })
        s.expect(line(/2 done.*recipes-alerts: The alert fires when a run stops/)).toExist()
        s.expect(line(/With orchestration-lead · 3m ago.*You accepted it\./)).toExist()
        // On a request's line, who has it is said once: before the words, else beside the time.
        const request = today.assigned.find(({ parts }) => parts)
        if (!request) throw new Error("The sample needs a request")
        const answer = Option.some(Action.Action.cases.Decision.make({ option: "April", note: null }))
        const shown = [
          { ...request, id: "1", said: Option.none() },
          { ...request, id: "2", answer, worker: Option.some("recipes-lead") }
        ]
        s.loaded("today", { ...today, assigned: [request, ...shown], disconnected: false })
        s.expect(line(/recipes · Waits for you · 9m ago.*recipes-alerts: /)).toExist()
        s.expect(line(/recipes · Waits for you · recipes-alerts · 9m ago/)).toExist()
        s.expect(line(/Waits for you · With recipes-lead · 9m ago.*You chose .*April/)).toExist()
      })
    )
  ))

test("Today lists what got done, as links with their results", () =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const { today } = Sample.make("empty", Date.parse("2026-12-03T12:00:00.000Z"))
        const s = yield* HtmlScene.make(TodayPage, { open: null })
        s.loaded("today", {
          ...today,
          completed: [
            { id: "8", channel: "billing", title: "Ship it", at: today.generatedAt, result: Option.some("Live: #12") }
          ],
          disconnected: false
        })
        s.expect(HtmlLocator.role("link", { name: /Ship it/ })).toHaveAttributes({ href: "/tasks/8" })
        s.expect(Locator.text("Live: #12")).toExist()
      })
    )
  ))

describe("the day in words, from the typed day", () => {
  test("asks counted, projects named when one or two", () => {
    expect(
      dayWords({
        asks: 3,
        stuck: Today.Subjects.cases.Named.make({ channels: ["recipes"] }),
        moving: null,
        quiet: Today.Subjects.cases.Named.make({ channels: ["errands", "billing"] })
      })
    ).toEqual({ summary: "3 need you", rest: "Recipes is stuck. Errands and Billing are quiet." })
  })

  test("nothing waits; more than two projects counted", () => {
    expect(
      dayWords({ asks: 0, stuck: null, moving: Today.Subjects.cases.Counted.make({ count: 3 }), quiet: null })
    ).toEqual({
      summary: "No asks",
      rest: "Three projects are moving."
    })
    expect(dayWords({ asks: 1, stuck: null, moving: null, quiet: null })).toEqual({
      summary: "1 needs you",
      rest: null
    })
  })
})

describe("Today decision queue", () => {
  const busy = { ...Sample.make("trimmed", Date.parse("2026-12-03T12:00:00Z")).today, disconnected: false }
  const [first, second, third] = busy.asks
  if (!first || !second || !third) throw new Error("The busy sample needs three asks")

  test("an arrival stays behind the current decision, which advances when resolved", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(TodayPage, { open: null })
          s.loaded("today", { ...busy, asks: [first, second] })
          s.expect(HtmlLocator.role("heading", { name: askTitle(first) })).toExist()
          s.loaded("today", { ...busy, asks: [third, second, first] })
          s.expect(HtmlLocator.role("heading", { name: askTitle(first) })).toExist()
          s.loaded("today", { ...busy, asks: [third, second] })
          s.expect(HtmlLocator.role("heading", { name: askTitle(second) })).toExist()
        })
      )
    ))

  test("a thread change retires the box until the draft is reviewed", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const { s, outbox, click, type } = yield* withOutbox()
          s.loaded("today", busy)
          type("Only the small ones").expect(box).toHaveValue("Only the small ones")
          s.loaded("today", { ...busy, asks: [{ ...first, lastActivityAt: busy.generatedAt }] })
          s.expect(HtmlLocator.role("textbox")).toBeAbsent()
          // Nothing is sent without the words meanwhile: the tap brings them to the draft.
          click("My 10 kitchens")
          s.resolve(HtmlCommand.Focus, { found: true })
          expect(outbox.model.held).toEqual([])
          click("Reuse draft").expect(box).toHaveValue("Only the small ones")
          s.resolve(HtmlCommand.Focus, { found: true })
          s.loaded("today", { ...busy, asks: [second] })
          s.expect(Locator.text("Only the small ones")).toExist()
          click("Discard draft").expect(Locator.text("Only the small ones")).toBeAbsent()
        })
      )
    ))
})

describe("the one box: its words go with whatever is tapped", () => {
  const sample = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00Z")).today
  const words = "Start with two."
  // The ask alone on Today, the words typed in its box, and the action the taps leave in the Outbox.
  const sent = (id: string, taps: ReadonlyArray<string>, body?: Today.AskBody) =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const asks = sample.asks.filter((ask) => ask.id === id).map((ask) => ({ ...ask, body: body ?? ask.body }))
          const { s, outbox, click, type } = yield* withOutbox()
          s.loaded("today", { ...sample, asks, disconnected: false })
          type(`${words} `)
          for (const name of taps) click(name)
          s.expect(box).toBeAbsent()
          const action = outbox.model.held[0]?.request.action
          undo(outbox)
          return action
        })
      )
    )
  const { cases } = Action.Action

  test("an option, Accept, an option to accept by, and Send back", () => {
    const decision = sample.asks.find(({ id }) => id === "308")
    if (decision === undefined || !Today.AskBody.guards.Decision(decision.body)) throw new Error("no decision")
    const [choice] = decision.body.asked.questions
    const option = choice?.options[0]?.name
    if (choice === undefined || option === undefined) throw new Error("no option")
    expect(sent("308", [option])).toEqual(cases.Decision.make({ option, note: words }))
    expect(sent("287", ["Accept"])).toEqual(cases.Accept.make({ option: null, note: words }))
    expect(sent("287", [`Accept: ${option}`], Today.AskBody.cases.Choice.make({ choice }))).toEqual(
      cases.Accept.make({ option, note: words })
    )
    expect(sent("287", ["Send back"])).toEqual(cases.SendBack.make({ text: words }))
  })

  test("by itself, as the answer", () => {
    expect(sent("308", ["Send as answer"])).toEqual(cases.DecisionInWords.make({ text: words }))
  })

  test("as a question: the card keeps its place with the question on it, then the lead's answer, and its buttons work", () => {
    // A review can be asked too.
    for (const [id, name] of [
      ["308", "My 10 kitchens"],
      ["287", "Accept"]
    ] as const)
      Effect.runSync(
        Effect.scoped(
          Effect.gen(function* () {
            const { s, outbox, pass, click, type } = yield* withOutbox()
            const ask = sample.asks.find((ask) => ask.id === id)
            if (ask === undefined) throw new Error("no ask")
            const show = (change: Partial<Today.Ask>) =>
              s.loaded("today", { ...sample, asks: [{ ...ask, ...change }], disconnected: false })
            show({})
            type(words)
            click("Ask, keep it open")
            const action = cases.QuestionFirst.make({ text: words })
            expect(outbox.model.held[0]?.request.action).toEqual(action)
            const key = outbox.model.held[0]?.key ?? ""
            const waits = Locator.text(`just now · waiting for ${ask.lead}`)
            s.expect(Locator.text(`You asked: ${words}`)).toExist()
            s.expect(waits).toExist()
            s.expect(box).toHaveValue("")
            // Stored, and this page still shows the thread from before it.
            outbox
              .resolve(UndoWindow, OutboxMessage.Elapsed({ key }))
              .resolve(SendOwnerAction, { id: "1", channel: ask.channel, re: id, text: "", at: sample.generatedAt })
              .resolve(NoteWindow, OutboxMessage.NoteElapsed({ key }))
            pass().expect(waits).toExist()
            const reply = Option.some({ text: Option.some("Two is the least that shows it."), at: sample.generatedAt })
            show({ lastActivityAt: sample.generatedAt, word: Option.some({ action, at: sample.generatedAt, reply }) })
            s.expect(waits).toBeAbsent()
            s.expect(Locator.text("Two is the least that shows it.")).toExist()
            click(name)
            expect(outbox.model.held).toHaveLength(1)
            undo(outbox)
          })
        )
      )
  })

  test("the two links show only once there are words; Send back without any asks for them", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const { s, outbox, click } = yield* withOutbox()
          const only = (id: string) => ({
            ...sample,
            asks: sample.asks.filter((ask) => ask.id === id),
            disconnected: false
          })
          s.loaded("today", only("308"))
          s.expect(HtmlLocator.role("button", { name: "Send as answer" })).toBeAbsent()
          s.loaded("today", only("287"))
          click("Send back")
          s.resolve(HtmlCommand.Focus, { found: true })
          expect(outbox.model.held).toEqual([])
        })
      )
    ))
})

test("the last pick of several carries the words in the box, and Undo gives them back", () => {
  const { today } = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00Z"))
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const { s, outbox, pass, click, type } = yield* withOutbox()
        s.loaded("today", { ...today, asks: today.asks.filter(({ id }) => id === "311"), disconnected: false })
        click("Small ones first")
          .expect(HtmlLocator.role("button", { name: "✓ Small ones first" }))
          .toExist()
        type("Start with two.")
        click("One week")
        expect(outbox.model.held[0]?.request.action).toEqual(
          Action.Action.cases.Decisions.make({ options: ["Small ones first", "One week"], note: "Start with two." })
        )
        undo(outbox)
        pass().expect(box).toHaveValue("Start with two.")
        s.expect(HtmlLocator.role("button", { name: "✓ Small ones first" })).toExist()
        s.expect(HtmlLocator.role("button", { name: "One week" })).toExist()
      })
    )
  )
})

test("a card names the task it is for, the pictures and PR of a result, and the last Send back", () =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const { today } = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00Z"))
        const s = yield* HtmlScene.make(TodayPage, { open: null })
        const show = (id: string, title?: string) =>
          s.loaded("today", {
            ...today,
            asks: today.asks.filter((ask) => ask.id === id).map((ask) => ({ ...ask, title: title ?? ask.title })),
            disconnected: false
          })
        // The request it serves, which the card opens.
        show("308")
          .expect(HtmlLocator.role("link", { name: "Get the recipe book ready for a trial in real kitchens." }))
          .toHaveAttributes({ href: "/tasks/221" })
        const alone = today.asks.map((ask) => ({ ...ask, request: Option.none() }))
        s.loaded("today", { ...today, asks: alone, disconnected: false })
          .expect(Locator.text("For: Try the recipe book in real kitchens"))
          .toExist()
        show("311", "New search rollout: who gets it first, and how long they soak")
          .expect(Locator.text("For:", { exact: false }))
          .toBeAbsent()
        show("287")
          .expect(HtmlLocator.role("link", { name: "before.svg" }))
          .toHaveAttributes({
            href: "/tasks/287/files/att-before"
          })
        s.expect(HtmlLocator.role("link", { name: "after.svg" })).toExist()
        s.expect(HtmlLocator.role("link", { name: "CI green · board-app#58" })).toExist()
        show("236").expect(Locator.text("You sent it back: Say what the job does after repeated failures.")).toExist()
      })
    )
  ))

test("a to-do asked as a question is answered with Done on its card", () => {
  const asked = openAsk("7", "Turn on previews for the demo project")
  const block = message({ ...stored(askText("Turn on previews for the demo project", ["Done", "I can't"])), re: "7" })
  const threads = [withReplies(asked, [block])]
  const today = Today.make({
    now: "2026-12-01T12:00:00.000Z",
    owner: "local:user:dev",
    notes: [],
    open: [asked],
    threads
  })
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const { s, outbox, click } = yield* withOutbox()
        s.loaded("today", { ...today, disconnected: false })
        s.expect(HtmlLocator.role("button", { name: "I can't" })).toExist()
        click("Done")
        expect(outbox.model.held[0]?.request).toMatchObject({
          task: "7",
          action: Action.Action.cases.Decision.make({ option: "Done", note: null })
        })
        undo(outbox)
      })
    )
  )
})

describe("one card for the open questions of one request", () => {
  const busy = { ...Sample.make("trimmed", Date.parse("2026-12-03T12:00:00Z")).today, disconnected: false }
  const named = (id: string) => Option.getOrThrow(Array.findFirst(busy.asks, (ask) => ask.id === id))
  const request = Option.some({ id: "320", title: "Get the list ready for the demo" })
  // A decision, a review and, last, the request's own task; the other project's ask came between them.
  const trial = { ...named("308"), request }
  const review = { ...named("287"), channel: trial.channel, request }
  const own = { ...named("311"), id: "320", request: Option.none() }
  const other = { ...named("236"), request: Option.none() }
  const title = (ask: Today.Ask) => HtmlLocator.role("heading", { name: askTitle(ask) })
  const row = (words: string) => HtmlLocator.role("button", { name: new RegExp(words) })
  const name = HtmlLocator.role("link", { name: "Get the list ready for the demo" })

  test("counted once, whatever stands between them", () => {
    expect(Today.cardsOf([trial, other, review, own]).map((card) => card.map(({ id }) => id))).toEqual([
      ["308", "287", "320"],
      ["236"]
    ])
    expect(Today.day([trial, other, review, own], []).asks).toBe(2)
  })

  test("an answer opens the next one in its place, Undo brings the first back, and one alone has no card around it", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const { s, outbox, pass, click } = yield* withOutbox()
          s.loaded("today", { ...busy, asks: [trial, other, review] })
          s.expect(name).toHaveAttributes({ href: "/tasks/320" })
          s.expect(Locator.text("2 questions")).toExist()
          s.expect(title(trial)).toExist()
          s.expect(row(askTitle(review))).toExist()
          click("My 10 kitchens")
          s.expect(title(review)).toExist()
          s.expect(row(askTitle(other))).toExist()
          s.expect(Locator.text("2 questions")).toBeAbsent()
          s.expect(Locator.className("for-task")).toExist()
          undo(outbox)
          pass().expect(title(trial)).toExist()
          s.expect(row(askTitle(review))).toExist()
        })
      )
    ))

  test("while updates are paused, the open question's buttons are off and a row still opens", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(TodayPage, { open: null })
          s.loaded("today", { ...busy, asks: [trial, review], disconnected: true })
          s.expect(HtmlLocator.role("button", { name: "My 10 kitchens" })).toBeDisabled()
          s.expect(row(askTitle(review))).toBeEnabled()
        })
      )
    ))

  test("a row opens in the card; one answered elsewhere, or a new one, leaves the open question where it is", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const { s, type } = yield* withOutbox()
          const show = (...asks: ReadonlyArray<Today.Ask>) => s.loaded("today", { ...busy, asks })
          const open = (ask: Today.Ask) => {
            s.click(row(askTitle(ask)))
            s.resolve(HtmlCommand.Focus, { found: true }).expect(title(ask)).toExist()
          }
          show(trial, other, review)
          open(review)
          s.expect(name).toExist()
          type("Smaller, please")
          open(trial)
          s.expect(Locator.text("Draft")).toExist()
          open(review)
          s.expect(HtmlLocator.role("textbox")).toHaveValue("Smaller, please")
          show(own, other, trial, review)
          s.expect(title(review)).toExist()
          s.expect(Locator.text("3 questions")).toExist()
          show(own, other, review)
          s.expect(title(review)).toExist()
          // The open one answered elsewhere: the request's next one, not the other card.
          show(own, other)
          s.expect(title(own)).toExist()
        })
      )
    ))
})
