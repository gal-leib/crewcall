import { describe, expect, test } from "bun:test"
import { Action } from "@orchestration/core/Action"
import { Hold } from "@orchestration/core/Domain"
import {
  HeldWhy,
  type Request,
  Standing,
  Start,
  type TaskPage as TaskPageData,
  taskPage,
  TaskStanding,
  ThreadEvent,
  ThreadRow
} from "@orchestration/core/Pages"
import { RefInput } from "@orchestration/core/Pr"
import * as Sample from "@orchestration/core/Sample"
import { AskBody, asksDecision, questionsIn } from "@orchestration/core/Today"
import { Effect, Option, Schema } from "effect"
import { HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { VirtualKeyboard } from "effect/ui/kit"
import { Locator } from "effect/ui/testing"
import { block, message, ownerReply, stored, task, thread, withReplies } from "../../../packages/core/test/fixtures.ts"
import { targetOf } from "../src/client/actions.ts"
import { Outbox } from "../src/client/outbox.ts"
import { QuoteButton, QuoteButtonEvents } from "../src/client/pages/FilePage.ts"
import {
  boardLines,
  eventWords,
  KeepFieldClear,
  OpenInRex,
  ShowLinked,
  statusWords,
  TaskPage,
  TaskPageMessage
} from "../src/client/pages/TaskPage.ts"
import { askTitle, fileNote } from "../src/client/ui.ts"

const ref = Schema.decodeUnknownSync(RefInput)
// A task's page follows the keyboard, and keeps the field over its foot, for as long as it is open.
const keyboard = VirtualKeyboard.TrackKeyboard()
const clear = KeepFieldClear()
const sample = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00.000Z"))
const [first] = sample.today.asks
if (first === undefined) throw new Error("the sample has an ask")
const page = sample.tasks.get(first.id)
if (page === undefined) throw new Error("no sample task page")

// A later task parked on its trigger, as the page gets it from the Board.
const parked = {
  ...page,
  waitingOn: null,
  review: null,
  question: null,
  answer: null,
  brief: "Rethink worker leases. Count the expiries first.",
  start: {
    trigger: Start.cases.Words.make({ words: "the director says start." }),
    blockedBy: [],
    lead: "app-test-lead"
  }
}

describe("the answer at the foot of a task's page that waits on the director", () => {
  const button = (name: string) => HtmlLocator.role("button", { name })
  const scene = Effect.fnUntraced(function* (id: string, change: Partial<TaskPageData> = {}, opened = id) {
    const page = sample.tasks.get(id)
    if (page === undefined) throw new Error(`no sample task #${id}`)
    const shown = { ...page, ...change }
    const s = yield* HtmlScene.make(TaskPage, { id: opened, file: Option.none() })
    return s
      .given((model) => model, { today: { ...sample.today, disconnected: false }, task: shown })
      .expectMount(keyboard)
      .expectMount(clear)
  })

  test("a result: Send back and Accept, in the page and in the bar; a decision: Choose, which goes to the options", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const result = yield* scene("287")
          for (const name of ["Accept", "Send back"]) result.expect(button(name)).toHaveCount(2)
          result.expect(button("Choose")).toBeAbsent()
          const decision = yield* scene("308")
          decision.click(button("Choose")).resolve(HtmlCommand.ScrollIntoView, { found: true })
          decision.expect(button("Accept")).toBeAbsent()
          const later = yield* HtmlScene.make(TaskPage, { id: parked.id, file: Option.none() })
          later
            .given((model) => model, {
              today: { ...sample.today, disconnected: false },
              task: { ...parked, body: null }
            })
            .expectMount(keyboard)
            .expectMount(clear)
          later.expect(button("Choose")).toBeAbsent()
        })
      )
    ))

  test("a link to a message opens its task at that message: an earlier one of the thread, or what was submitted", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const open = (id: string) => scene("236", {}, id)
          const first = Locator.text("Task created. Brief above.")
          const own = yield* open("236")
          own.expect(first).toBeAbsent()
          const earlier = yield* open("239")
          earlier
            .expectMount(ShowLinked({ id: "239" }))
            .expect(first)
            .toExist()
          const submitted = yield* open("251")
          submitted
            .expectMount(ShowLinked({ id: "251" }))
            // Its files open under the same address, so a note goes with them.
            .expect(HtmlLocator.role("link", { name: /^photo-job-design.md/ }))
            .toHaveAttributes({ href: "/tasks/251/files/att-design" })
          // Shown once: back from a file, the page stays where they had scrolled to.
          submitted.mounted(ShowLinked({ id: "251" }), TaskPageMessage.ShowedLinked())
          submitted.props({ id: "251", file: Option.some("att-design") }).props({ id: "251", file: Option.none() })
          submitted.expectMount(keyboard).expectMount(clear)
        })
      )
    ))

  test("a request's thread, folded on its page, is open from a link to one of its messages", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* scene("221", {}, "224")
          s.expectMount(ShowLinked({ id: "224" }))
            .expect(HtmlLocator.role("heading", { name: "Thread · 2 messages, newest first" }))
            .toExist()
        })
      )
    ))

  test("a request: its open question is answered there, with their decisions and the work under it", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* scene("221")
          s.expect(Locator.text("1 question for you", { exact: false })).toExist()
          for (const name of ["In your words", "Needs you", "Where it stands", "Your decisions", "The work"])
            s.expect(HtmlLocator.role("heading", { name })).toExist()
          s.expect(Locator.text("You chose No, skip it. You added: But tell me which one.")).toExist()
          s.expect(HtmlLocator.role("link", { name: /^Uploader: find new kitchens/ })).toHaveAttributes({
            href: "/tasks/269"
          })
          s.expect(button("My 10 kitchens")).toExist()
          // An answer held in the undo window takes the question off this page too.
          const request = sample.tasks.get("221")
          const [ask] = Option.match(request?.request ?? Option.none(), {
            onNone: () => [],
            onSome: ({ asks }) => asks
          })
          if (ask === undefined) throw new Error("the sample's request has an ask")
          const held = {
            key: "k",
            lead: ask.lead,
            request: {
              id: "k",
              task: ask.id,
              channel: ask.channel,
              seen: null,
              responseVersion: {
                source: { message: "1", revision: Option.none(), editedAt: Option.none(), reasked: Option.none() },
                context: ""
              },
              action: Action.cases.Decision.make({ option: "My 10 kitchens", note: null })
            }
          }
          s.shared(Outbox, {
            held: [held],
            sending: [],
            undone: [],
            failed: [],
            sent: [],
            note: null,
            failures: [],
            answers: []
          })
          s.expect(button("My 10 kitchens")).toBeAbsent()
          s.expect(Locator.text("question for you", { exact: false })).toBeAbsent()
          s.expect(Locator.text("Waits for you")).toBeAbsent()
          // A question of theirs answers nothing: the card stays, with the question on it.
          const action = Action.cases.QuestionFirst.make({ text: "Why ten?" })
          s.shared(Outbox, {
            held: [{ ...held, request: { ...held.request, action } }],
            sending: [],
            undone: [],
            failed: [],
            sent: [],
            note: null,
            failures: [],
            answers: []
          })
          s.expect(button("My 10 kitchens")).toExist()
          s.expect(Locator.text("You asked: Why ten?")).toExist()
        })
      )
    ))

  test("a request's first open decision is a card, and every other ask a row that opens", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const page = sample.tasks.get("221")
          const asks = sample.today.asks.filter(({ waitingOn }) => waitingOn === "owner")
          if (page === undefined || Option.isNone(page.request)) throw new Error("no sample")
          const request = Option.some({ ...page.request.value, asks })
          const s = yield* scene("221", { request })
          s.expect(Locator.text(`${asks.length} questions for you`, { exact: false })).toExist()
          const card = asks.find(({ body }) => asksDecision(body))
          expect(asks.length).toBeGreaterThan(2)
          for (const ask of asks.filter((ask) => ask !== card))
            s.expect(HtmlLocator.role("link", { name: `${askTitle(ask)} ›` })).toHaveAttributes({
              href: `/tasks/${ask.id}`
            })
        })
      )
    ))

  test("a request's badge is its most pressing work, a failure only when nothing else is left; and the lead's newest words show", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const page = sample.tasks.get("221")
          if (page === undefined || Option.isNone(page.request)) throw new Error("no sample")
          const { work } = page.request.value
          const failed = work
            .filter(({ kind }) => kind === "working")
            .map((group) => ({
              ...group,
              items: group.items.map((item) => ({
                ...item,
                standing: Standing.cases.Failed.make({ reason: null, at: page.generatedAt })
              }))
            }))
          const done = work.filter(({ kind }) => kind === "done")
          const shows = Effect.fnUntraced(function* (work: Request["work"], badge: string, rows: number, line: string) {
            const s = yield* scene("221", {
              request: Option.map(page.request, (request) => ({ ...request, asks: [], work }))
            })
            // The badge, and as many rows of that word.
            s.expect(Locator.text(badge)).toHaveCount(rows + 1)
            s.expect(Locator.text(line)).toExist()
          })
          yield* shows(work, "Working", 1, "1 working · 1 with the lead · 2 done")
          yield* shows([...failed, ...done], "Done", 2, "1 failed · 2 done")
          yield* shows(failed, "Failed", 1, "1 failed")
          // A weekly job whose parts are all done, or that has none, still says when it is next.
          const start = Start.cases.Dated.make({ until: "2026-12-07T08:00:00Z", words: "the weekly look" })
          const standing = TaskStanding.cases.Ongoing.make({ start })
          for (const [parts, badge, own] of [
            [done, "Ongoing", 1],
            [[], "Ongoing", 1],
            [work, "Working", 0]
          ] as const) {
            const request = Option.map(page.request, (request) => ({ ...request, asks: [], work: parts }))
            const s = yield* scene("221", { standing, request })
            s.expect(Locator.text(badge).pipe(Locator.inside(Locator.className("kicker")))).toExist()
            s.expect(Locator.text(/^the weekly look, until Mon 7 Dec/)).toHaveCount(own)
          }
          // Neither a worker's words nor an ask are where the lead says it stands.
          const first = page.thread.find(ThreadRow.guards.Message)
          if (first === undefined) throw new Error("no sample")
          const s = yield* scene("221", {
            thread: [
              { ...first, text: "It is close." },
              { ...first, id: "2", text: "Which one?", data: ["question"] },
              { ...first, id: "3", text: "I am done.", role: "worker" }
            ]
          })
          // Once under "Where it stands" and once in the thread, or in the thread alone.
          for (const [words, times] of [
            ["It is close.", 2],
            ["Which one?", 1],
            ["I am done.", 1]
          ] as const)
            s.expect(Locator.text(words)).toHaveCount(times)
        })
      )
    ))

  test("each pick stands beside its question, and a file on the opening post is a link", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* scene("221")
          for (const words of ["When does it run?", "At night", "Who hears of a failure?", "The team's channel"])
            s.expect(Locator.text(words)).toExist()
          const files =
            sample.tasks.get("287")?.thread.flatMap((row) => (ThreadRow.guards.Message(row) ? row.files : [])) ?? []
          const [file] = files
          if (file === undefined) throw new Error("no sample")
          const task = yield* scene("302", { files: [file] })
          task
            .expect(HtmlLocator.role("link", { name: new RegExp(`^${file.name}`) }))
            .toHaveAttributes({ href: `/tasks/302/files/${file.id}` })
        })
      )
    ))

  test("a part goes back to its request; a simple task has none of a request's sections", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const back = "‹ Get the recipe book ready for a trial in real kitchens."
          const part = yield* scene("266")
          part.expect(HtmlLocator.role("link", { name: back })).toHaveAttributes({ href: "/tasks/221" })
          const simple = yield* scene("302")
          simple.expect(HtmlLocator.role("link", { name: "‹ orchestration" })).toExist()
          for (const name of ["In your words", "Where it stands", "Your decisions", "The work"])
            simple.expect(HtmlLocator.role("heading", { name })).toBeAbsent()
        })
      )
    ))

  test("each kind of review shows its pictures and its PR", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const result = sample.tasks.get("287")
          const [choice] = page.body === null ? [] : questionsIn(page.body)
          if (result === undefined || choice === undefined) throw new Error("no sample")
          for (const body of [result.body, AskBody.cases.Submission.make({}), AskBody.cases.Choice.make({ choice })]) {
            const s = yield* HtmlScene.make(TaskPage, { id: "287", file: Option.none() })
            s.given((model) => model, {
              today: { ...sample.today, disconnected: false },
              task: { ...result, body }
            })
              .expectMount(keyboard)
              .expectMount(clear)
            s.expect(HtmlLocator.role("link", { name: "CI green · board-app#58" })).toExist()
            s.expect(HtmlLocator.role("link", { name: "before.svg" })).toExist()
          }
        })
      )
    ))

  test("words typed on Today are in the box here, as current as they were there", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          for (const ask of sample.today.asks.filter(({ id }) => sample.tasks.has(id))) {
            const s = yield* scene(ask.id)
            const draft = { target: targetOf(ask), text: "Start with two.", picks: null, sent: null }
            s.shared(Outbox, {
              held: [],
              sending: [],
              undone: [],
              failed: [],
              sent: [],
              note: null,
              failures: [],
              answers: [draft]
            })
            s.expect(HtmlLocator.role("textbox", { name: "Anything to add?" })).toHaveValue("Start with two.")
          }
        })
      )
    ))

  test("words for an ask that no longer waits on the director stay, and say they were not sent", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const shown = sample.tasks.get("287")
          if (shown === undefined || shown.body === null) throw new Error("no sample")
          const s = yield* scene("287")
          const draft = {
            target: targetOf({ ...shown, body: shown.body }),
            text: "One more thing",
            picks: null,
            sent: null
          }
          s.shared(Outbox, {
            held: [],
            sending: [],
            undone: [],
            failed: [],
            sent: [],
            note: null,
            failures: [],
            answers: [draft]
          })
          s.expect(HtmlLocator.role("textbox", { name: "Anything to add?" })).toHaveValue("One more thing")
          const pending = {
            action: Action.cases.Accept.make({ option: null, note: null }),
            at: shown.generatedAt,
            pending: true
          }
          // The lead closed it, or the director answered it from another device.
          for (const gone of [{ body: null, waitingOn: null }, { answer: pending }]) {
            s.loaded("task", { ...shown, ...gone })
            s.expect(Locator.text("This no longer waits on you", { exact: false })).toExist()
            s.expect(button("Discard draft")).toExist()
          }
        })
      )
    ))

  test("no button of a task is offered while its answer is on its way", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* scene("287")
          const request = {
            id: "k",
            task: "287",
            channel: "orchestration",
            seen: null,
            action: Action.cases.SendBack.make({ text: "Bigger." })
          }
          s.shared(Outbox, {
            held: [],
            sending: [{ key: "k", request, lead: "orchestration-lead" }],
            undone: [],
            failed: [],
            sent: [],
            note: null,
            failures: [],
            answers: []
          })
          for (const name of ["Accept", "Send back"]) s.expect(button(name)).toBeAbsent()
          s.expect(Locator.text("It is on its way to", { exact: false })).toExist()
        })
      )
    ))

  test("a question that is the page's title is not printed again over its options", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(TaskPage, { id: page.id, file: Option.none() })
          if (page.body === null || !AskBody.guards.Decision(page.body)) throw new Error("no decision")
          const title = page.body.asked.questions[0]?.question ?? ""
          s.given((model) => model, {
            today: { ...sample.today, disconnected: false },
            task: { ...page, title }
          })
            .expectMount(keyboard)
            .expectMount(clear)
          s.expect(Locator.text(title)).toHaveCount(1)
        })
      )
    ))

  test("a worker's steps show in order, the one under way marked, with whose they are", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* scene("302")
          s.expect(HtmlLocator.role("heading", { name: "Its steps · 3 of 5" })).toExist()
          s.expect(Locator.tag("li").pipe(Locator.inside(Locator.className("steps")))).toHaveCount(5)
          s.expect(Locator.className("now").pipe(Locator.inside(Locator.className("steps")))).toHaveText(
            "Put it into the mock"
          )
          s.expect(Locator.text("orchestration-mock · 6m ago")).toExist()
          const words = yield* scene("266")
          words.expect(Locator.className("steps")).toBeAbsent()
        })
      )
    ))

  test("a changed ask is a new element for the tap guard, in the page, in the bar and on a request's card", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const review = sample.tasks.get("287")
          const parent = sample.tasks.get("221")
          if (review === undefined || parent === undefined || Option.isNone(parent.request))
            throw new Error("no sample")
          const { request } = parent
          const version = (context: string) =>
            Option.some({
              source: { message: "1", revision: Option.none(), editedAt: Option.none(), reasked: Option.none() },
              context
            })
          const pages = (context: string) => [
            { ...review, responseVersion: version(context) },
            {
              ...parent,
              request: Option.some({
                ...request.value,
                asks: request.value.asks.map((ask) => ({ ...ask, responseVersion: version(context) }))
              })
            }
          ]
          for (const [i, count] of [2, 1].entries()) {
            const [before, after] = [pages("blue")[i], pages("gold")[i]]
            if (before === undefined || after === undefined) throw new Error("no page")
            const s = yield* scene(before.id, before)
            const keys: Array<unknown> = []
            const guarded = Locator.make("a guarded ask", (root) => {
              const found = Locator.all(root, Locator.attr("data-decision"))
              keys.push(...found.map((node) => ("elementKey" in node ? node.elementKey : null)))
              return found
            })
            s.expect(guarded).toHaveCount(count)
            s.loaded("task", after)
            s.expect(guarded).toHaveCount(count)
            // Each ask as it was, then as it is.
            expect(new Set(keys).size).toBe(2)
          }
        })
      )
    ))

  test("the last word on an ask stands above its verdict and its buttons, which stay on after a question", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* scene("236")
          s.expect(Locator.text("You sent it back: Say what the job does after repeated failures.")).toExist()
          const shown = sample.tasks.get("236")
          if (shown === undefined) throw new Error("no sample")
          const question = { action: Action.cases.QuestionFirst.make({ text: "Why three?" }), at: shown.lastActivityAt }
          const answered = (text?: string) => ({
            ...shown,
            word: Option.some({
              ...question,
              reply: Option.some({ text: Option.fromUndefinedOr(text), at: shown.generatedAt })
            })
          })
          s.loaded("task", answered("The third try catches most of them."))
          s.expect(Locator.text("You asked: Why three?")).toHaveCount(1)
          s.expect(Locator.text("The third try catches most of them.")).toExist()
          s.expect(HtmlLocator.role("heading", { name: "Your answer" })).toBeAbsent()
          s.expect(button("Send back")).toExist()
          s.loaded("task", answered())
          s.expect(Locator.text("The lead changed the proposal.")).toExist()
          s.expect(Locator.text("waiting for recipes-lead", { exact: false })).toBeAbsent()
          // A start of theirs since is no word on the ask: it shows by itself.
          const start = Action.cases.Start.make({ runtime: null, note: null })
          s.loaded("task", { ...shown, answer: { action: start, at: shown.generatedAt, pending: false } })
          s.expect(HtmlLocator.role("heading", { name: "Your start" })).toExist()
        })
      )
    ))
})

describe("Start on a later task's page", () => {
  test("the page reads first: one Start button by its trigger; the form opens on press and Cancel closes it", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(TaskPage, { id: parked.id, file: Option.none() })
          s.given((model) => model, { today: { ...sample.today, disconnected: false }, task: parked })
            .expectMount(keyboard)
            .expectMount(clear)
          const opener = HtmlLocator.role("button", { name: "Start this task" })
          const codex = HtmlLocator.role("button", { name: "Codex" })
          const confirm = HtmlLocator.role("button", { name: "Start it" })
          const cancel = HtmlLocator.role("button", { name: "Cancel" })
          const note = HtmlLocator.label("Anything to add to the brief")
          s.expect(Locator.text("Rethink worker leases. Count the expiries first."))
            .toExist()
            .expect(Locator.text("the director says start. Starting it now is your go.", { exact: false }))
            .toExist()
            .expect(opener)
            .toHaveAttributes({ "aria-expanded": "false" })
            .expect(codex)
            .toBeAbsent()
            .expect(note)
            .toBeAbsent()
            .expect(confirm)
            .toBeAbsent()
            .click(opener)
            .resolve(HtmlCommand.Focus, { found: true })
            .expect(codex)
            .toHaveAttributes({ "aria-pressed": "false" })
            .expect(HtmlLocator.role("button", { name: "Lead picks" }))
            .toHaveAttributes({ "aria-pressed": "true" })
            .expect(note)
            .toExist()
            .expect(confirm)
            .toExist()
            .expect(opener)
            .toBeAbsent()
            .click(cancel)
            .resolve(HtmlCommand.Focus, { found: true })
            .expect(confirm)
            .toBeAbsent()
            .expect(opener)
            .toHaveAttributes({ "aria-expanded": "false" })
        })
      )
    ))
})

describe("the blocks a message carries come typed", () => {
  test("the note under a message names each block it carries by its kind", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const carrying = {
            ...page,
            thread: [
              ...page.thread,
              ThreadRow.cases.Message.make({
                id: "9001",
                by: "app-test-lead",
                role: "lead",
                at: "2026-12-03T11:00:00.000Z",
                text: "Two questions.",
                data: ["question", "review", "note"],
                files: []
              })
            ]
          }
          const s = yield* HtmlScene.make(TaskPage, { id: carrying.id, file: Option.none() })
          s.given((model) => model, { today: { ...sample.today, disconnected: false }, task: carrying })
            .expectMount(keyboard)
            .expectMount(clear)
          s.expect(
            Locator.text("Carries a question for you and the lead's verdict and a state note, shown above.")
          ).toExist()
        })
      )
    ))
})

const now = "2026-12-03T12:00:00.000Z"
const T = TaskStanding.cases

describe("where a task stands, in the page's words", () => {
  const line = (standing: TaskStanding) => statusWords(standing, "recipes-lead", now, "Asia/Jerusalem")

  test("each standing has its word, its tone and its sentence", () => {
    expect(line(T.NotATask.make({}))).toEqual({ word: "Note", tone: "plain", line: "This thread is not a task." })
    expect(line(T.Starting.make({ at: "2026-12-03T11:59:00.000Z", stuck: false }))).toEqual({
      word: "Starting",
      tone: "plain",
      line: "You started it 1m ago. It waits for recipes-lead."
    })
    expect(line(T.Starting.make({ at: "2026-12-03T11:44:00.000Z", stuck: true }))).toEqual({
      word: "Starting",
      tone: "stuck",
      line: "recipes-lead has not taken it in 16m. Its lead may not be running: start it at your terminal."
    })
    const start = Start.cases.Dated.make({ until: "2026-12-07T08:00:00Z", words: "next Monday's look" })
    expect(line(T.Ongoing.make({ start }))).toEqual({
      word: "Ongoing",
      tone: "plain",
      line: "next Monday's look, until Mon 7 Dec 10:00."
    })
    // Released on its date, or never parked.
    expect(line(T.Ongoing.make({ start: Start.cases.Words.make({ words: null }) })).line).toBe("Its lead runs it next.")
    expect(line(T.Asked.make({ kind: "decision", since: "2026-12-03T11:40:00.000Z", answeredAt: null }))).toEqual({
      word: "Decision",
      tone: "accent",
      line: "It has waited on you for 20m."
    })
    expect(line(T.Asked.make({ kind: "review", since: now, answeredAt: null })).line).toBe(
      "It began waiting on you just now."
    )
    expect(line(T.Asked.make({ kind: "review", since: now, answeredAt: "2026-12-03T11:55:00.000Z" }))).toEqual({
      word: "Review",
      tone: "plain",
      line: "You answered 5m ago. It waits for recipes-lead."
    })
    expect(line(T.Working.make({ worker: "timer-fix", lastReportAt: "2026-12-03T11:14:00.000Z" })).line).toBe(
      "timer-fix is working on it, and last reported 46m ago."
    )
    expect(line(T.Working.make({ worker: null, lastReportAt: null })).line).toBe("A worker is working on it.")
    expect(line(T.WaitingOnPrs.make({ worker: null, prs: [ref("acme/pages#412"), ref("acme/api#9")] }))).toEqual({
      word: "Held",
      tone: "plain",
      line: "A worker is waiting on pages#412, api#9."
    })
    expect(line(T.InReview.make({ worker: "timer-fix", at: "2026-12-03T11:00:00.000Z" })).line).toBe(
      "timer-fix submitted it 1h ago. recipes-lead reviews it."
    )
    expect(line(T.StoppedToAsk.make({ worker: "timer-fix", at: "2026-12-03T11:05:00.000Z" }))).toEqual({
      word: "Held",
      tone: "stuck",
      line: "timer-fix stopped 55m ago with a question for recipes-lead, and waits."
    })
    expect(line(T.Queued.make({ worker: null })).line).toBe("Nobody has picked it up yet.")
    expect(line(T.Queued.make({ worker: "timer-fix" })).line).toBe(
      "It is back in the queue: timer-fix is not holding it now."
    )
    expect(line(T.Waiting.make({ needs: ["650", "651"] }))).toEqual({
      word: "Waiting",
      tone: "plain",
      line: "It waits on #650, #651."
    })
    expect(line(T.Done.make({ at: "2026-12-03T10:00:00.000Z" })).line).toBe("Done 2h ago.")
    expect(line(T.Failed.make({ at: "2026-12-03T10:00:00.000Z" }))).toEqual({
      word: "Failed",
      tone: "stuck",
      line: "It failed 2h ago."
    })
    expect(line(T.Canceled.make({ at: "2026-12-03T10:00:00.000Z" })).line).toBe("Canceled 2h ago.")
  })

  test("a later task says what it is parked on; a held one why, as one sentence", () => {
    const later = (start: Start) => line(T.Later.make({ start }))
    expect(later(Start.cases.Dated.make({ until: "2026-12-04T18:45:20Z", words: "oven check" }))).toEqual({
      word: "Later",
      tone: "plain",
      line: "Parked: oven check, until Fri 4 Dec 20:45."
    })
    expect(later(Start.cases.After.make({ needs: ["650"], words: null })).line).toBe("Parked: after #650.")
    expect(later(Start.cases.Words.make({ words: "the director says start." })).line).toBe(
      "Parked: the director says start."
    )
    expect(later(Start.cases.Words.make({ words: null })).line).toBe("Parked: its trigger.")
    expect(line(T.Held.make({ why: null })).line).toBe("It is held.")
    expect(line(T.Held.make({ why: HeldWhy.cases.Words.make({ words: "Which kitchen?" }) })).line).toBe(
      "Which kitchen?"
    )
    expect(line(T.Held.make({ why: HeldWhy.cases.AfterPrs.make({ prs: [ref("acme/pages#412")] }) })).line).toBe(
      "Waiting on pages#412."
    )
  })

  test("the thread's markers, the rail's Board lines and a file's note", () => {
    const E = ThreadEvent.cases
    expect(
      [
        E.PickedUp.make({ by: "w", again: false }),
        E.PickedUp.make({ by: "w", again: true }),
        E.Submitted.make({ by: "w" }),
        E.StoppedToAsk.make({ by: "w" }),
        E.Parked.make({}),
        E.Held.make({}),
        E.Unblocked.make({ by: null }),
        E.Unblocked.make({ by: "lead" }),
        E.Completed.make({ by: "lead" }),
        E.Failed.make({}),
        E.Canceled.make({}),
        E.Reopened.make({}),
        E.PrNews.make({ text: "pages#412: merged" })
      ].map(eventWords)
    ).toEqual([
      "w picked it up",
      "w picked it up again",
      "w submitted it for review",
      "w stopped to ask",
      "parked until its trigger",
      "held",
      "unblocked",
      "lead unblocked it",
      "lead completed it",
      "failed",
      "canceled",
      "reopened",
      "pages#412: merged"
    ])
    expect(
      boardLines({
        state: "blocked",
        hold: Hold.cases.Question.make({ words: "Which kitchen?" }),
        labels: [{ key: "wake", value: "recipes-lead" }]
      })
    ).toEqual(["blocked · question", "wake=recipes-lead"])
    expect(
      boardLines({ state: "blocked", hold: Hold.cases.Other.make({ kind: null, words: "" }), labels: [] })
    ).toEqual(["blocked · held"])
    expect(boardLines({ state: null, hold: null, labels: [] })).toEqual(["not a task"])
    expect(fileNote({ kind: "document", subtype: "markdown", bytes: 2048 })).toBe("document · 2 KB")
    expect(fileNote({ kind: "other", subtype: "pdf", bytes: 3 * 1024 * 1024 })).toBe("pdf · 3.0 MB")
    expect(fileNote({ kind: "other", subtype: null, bytes: 12 })).toBe("file · 12 B")
  })
})

describe("the submission is drawn once, found by its id", () => {
  test("a report repeated word for word stays in the thread; only the submitted one is shown above", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const report = "Done: design.md attached."
          const row = (id: string) =>
            ThreadRow.cases.Message.make({
              id,
              by: "photo-design",
              role: "worker",
              at: "2026-12-03T11:00:00.000Z",
              text: report,
              data: [],
              files: []
            })
          const reviewed = {
            ...page,
            state: "completed" as const,
            thread: [row("9101"), row("9102")],
            submission: { id: "9102", text: report, files: [], by: "photo-design", at: "2026-12-03T11:00:00.000Z" }
          }
          const s = yield* HtmlScene.make(TaskPage, { id: reviewed.id, file: Option.none() })
          s.given((model) => model, { today: { ...sample.today, disconnected: false }, task: reviewed })
            .expectMount(keyboard)
            .expectMount(clear)
          s.expect(Locator.text("Shown above, as what was submitted."))
            .toHaveCount(1)
            .expect(Locator.text(report))
            .toHaveCount(2)
        })
      )
    ))
})

describe("a thread message as the page draws it", () => {
  const row = (id: string, text: string) =>
    ThreadRow.cases.Message.make({ id, by: "timer-fix", role: "worker", at: now, text, data: [], files: [] })

  test("a mention reads as the profile it names; a long message opens with its first blocks until opened", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const rest = "The test waits a fixed second, so a rerun may pass by luck. ".repeat(6)
          const shown = {
            ...page,
            thread: [
              row("9201", "@[local:user:dev+recipes-lead] the PR fails its own new test."),
              row("9202", `First: wait for the bell.\n\n${rest}`)
            ]
          }
          const open = HtmlLocator.role("button", { name: "Read it all" })
          const s = yield* HtmlScene.make(TaskPage, { id: shown.id, file: Option.none() })
          s.given((model) => model, { today: { ...sample.today, disconnected: false }, task: shown })
            .expectMount(keyboard)
            .expectMount(clear)
          s.expect(Locator.text("@recipes-lead the PR fails its own new test."))
            .toExist()
            .expect(Locator.text("local:user:dev", { exact: false }))
            .toBeAbsent()
            .expect(Locator.text("First: wait for the bell."))
            .toExist()
            .expect(Locator.text(rest.trim()))
            .toBeAbsent()
            .click(open)
            .expect(Locator.text(rest.trim()))
            .toExist()
            .expect(HtmlLocator.role("button", { name: "Show less" }))
            .toExist()
        })
      )
    ))
})

test("the PR strip derives its badge from facts on a stored status", () =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const pull = ref("acme/demo#12")
        const task = {
          ...page,
          prs: [
            {
              ref: pull,
              status: {
                pr: pull.key,
                url: "https://github.com/acme/demo/pull/12",
                title: "Update demo",
                word: "Outdated badge",
                tone: "plain",
                state: "open",
                head: "abcd012",
                checks: { state: "failure", failing: ["test"] },
                review: { decision: "approved", requested: [], unresolved: 0 },
                queue: null,
                merge: "clean",
                quiet: null,
                changed: [],
                at: "2026-12-03T12:55:00.000Z"
              }
            }
          ]
        } satisfies typeof page
        const scene = yield* HtmlScene.make(TaskPage, { id: task.id, file: Option.none() })
        scene
          .given((model) => model, { today: { ...sample.today, disconnected: false }, task })
          .expectMount(keyboard)
          .expectMount(clear)
        scene
          .expect(Locator.text("CI red: test", { exact: true }))
          .toExist()
          .expect(Locator.text("Outdated badge"))
          .toBeAbsent()
      })
    )
  ))

test("a retired to-do and its answer, blocks alone, open as readable text", () =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const asked = block("owner-step@1", {
          what: "Enable previews",
          where: "In project settings, turn on Previews.",
          why: "The design team needs a link.",
          check: "Preview loads.",
          rootRevision: 1
        })
        const target = { task: "10", rootRevision: 1, receipt: "11", previous: "11" }
        const done = block("owner-action@4", { _tag: "Done", target })
        const root = thread({ id: "10", task: task("completed") })
        const replies = [
          message({ id: "11", ...stored(asked) }),
          { ...ownerReply(`${done}\n\n@[${root.message.by.actor}]`, now), id: "12" }
        ]
        const read = { thread: withReplies(root, replies), owner: "local:user:dev", launchedWorker: Option.none() }
        const built = taskPage(root, undefined, now, read)
        const scene = yield* HtmlScene.make(TaskPage, { id: built.id, file: Option.none() })
        scene
          .given((model) => model, { today: { ...sample.today, disconnected: false }, task: built })
          .expectMount(keyboard)
          .expectMount(clear)
        for (const words of ["In project settings, turn on Previews.", "Preview loads.", '"_tag": "Done"'])
          scene.expect(Locator.text(words, { exact: false })).toExist()
      })
    )
  ))

test("a task's page links each Jira ticket its label names, and shows nothing for a bad label or with no JIRA_SITE", () =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const shown = Effect.fnUntraced(function* (jira: string, jiraSite: Option.Option<string>) {
          const root = thread({ labels: { jira }, task: task("claimed") })
          const read = {
            thread: withReplies(root, []),
            owner: "local:user:dev",
            launchedWorker: Option.none(),
            jiraSite
          }
          const built = taskPage(root, undefined, sample.today.generatedAt, read)
          const s = yield* HtmlScene.make(TaskPage, { id: built.id, file: Option.none() })
          return s
            .given((model) => model, { today: { ...sample.today, disconnected: false }, task: built })
            .expectMount(keyboard)
            .expectMount(clear)
        })
        const ticket = (name: string) => HtmlLocator.role("link", { name })
        const several = yield* shown("DEMO-41,nope,DEMO-42", Option.some("https://acme.atlassian.net"))
        several
          .expect(ticket("DEMO-41"))
          .toHaveAttributes({ href: "https://acme.atlassian.net/browse/DEMO-41" })
          .expect(ticket("DEMO-42"))
          .toExist()
          .expect(Locator.text("Its tickets · 2"))
          .toExist()
        const none = yield* shown("nope", Option.some("https://acme.atlassian.net"))
        none.expect(Locator.text("Its ticket", { exact: false })).toBeAbsent()
        const noSite = yield* shown("DEMO-41", Option.none())
        noSite.expect(Locator.text("Its ticket", { exact: false })).toBeAbsent()
      })
    )
  ))

describe("the link to the worker's tab", () => {
  const href =
    "rex://session/session:00000000-0000-4000-8000-000000000001?window_id=window:00000000-0000-4000-8000-000000000002"
  const link = HtmlLocator.role("link", { name: "Open in Rex" })

  test("shows once Rex says which tab, and nothing until then or without one", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(OpenInRex, { pane: "block:a" })
          s.expect(link).toBeAbsent()
          s.loaded("link", Option.none()).expect(link).toBeAbsent()
          s.loaded("link", Option.some(href)).expect(link).toHaveAttributes({ href })
        })
      )
    ))
})

describe("writing to the lead from an open Markdown file", () => {
  const design = sample.tasks.get("236")
  if (design === undefined) throw new Error("no sample task with files")
  const open = (file: string) => HtmlScene.make(TaskPage, { id: design.id, file: Option.some(file) })
  const field = HtmlLocator.label("Send to the lead")
  const target = {
    task: design.id,
    channel: design.channel,
    seen: design.lastActivityAt,
    lead: design.lead
  }

  test("the selection goes in the task's note box, ready to type under", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* open("att-design")
          s.given((model) => model, { today: { ...sample.today, disconnected: false }, task: design })
            .expect(field)
            .toBeAbsent()
            .childEmit(QuoteButton, "quote", QuoteButtonEvents.Quoted({ target, text: "once per kitchen" }))
            .resolve(HtmlCommand.Focus, { found: true })
            .expect(field)
            .toHaveValue("From photo-job-design.md:\n> once per kitchen\n\n")
        })
      )
    ))
})
