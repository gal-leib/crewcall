import { describe, expect, test } from "bun:test"
import { Action } from "@orchestration/core/Action"
import type { SendAction } from "@orchestration/core/ActionRequest"
import type { AskVersion } from "@orchestration/core/Question"
import * as Sample from "@orchestration/core/Sample"
import { Effect, Option, Queue, Stream } from "effect"
import { Story } from "effect/ui/testing"
import { Answer, answersJson, draftFor, heldTasks, isStale, SendOwnerAction, targetOf } from "../src/client/actions.ts"
import { loadAgain, NoteWindow, Outbox, OutboxMessage, picksOf, starting, UndoWindow } from "../src/client/outbox.ts"
import { Unreadable } from "../src/client/queries.ts"

const request: SendAction = {
  id: "app-s-0",
  task: "1363",
  channel: "app-test",
  seen: null,
  action: { _tag: "Decision", option: "Small ones first", note: null }
}
const lead = "app-test-lead"
const sent = {
  id: "1407",
  channel: "app-test",
  re: "1363",
  text: "Decision: Small ones first",
  at: "2026-12-03T10:00:00.000Z"
}

const story = <A>(f: (s: Story.Steps<typeof Outbox>) => A) =>
  Effect.runSync(Effect.scoped(Effect.map(Story.make(Outbox, {}), f)))

describe("Outbox: five seconds to undo", () => {
  test("a tap holds the action and writes nothing until its window ends", () =>
    story((s) => {
      s.send(OutboxMessage.Queued({ key: "today:1363:0", request, lead })).expectExact(UndoWindow)
      expect(s.model.held.map((h) => h.key)).toEqual(["today:1363:0"])
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key: "today:1363:0" })).expectExact(SendOwnerAction)
      expect(s.model.held).toEqual([])
      s.resolve(SendOwnerAction, sent)
      // The Task page keeps its controls off until it has read past this.
      expect(s.model.sent).toEqual([{ key: "today:1363:0", request, at: sent.at }])
      expect(s.model.note).toEqual({
        key: "today:1363:0",
        ok: true,
        text: "Sent to app-test-lead. You chose Small ones first."
      })
      s.resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: "today:1363:0" })).expectNone()
      expect(s.model.note).toBeNull()
    }))

  test("a Start remains identifiable through sending and readback, but not after Undo", () =>
    story((s) => {
      const start: SendAction = {
        ...request,
        action: Action.cases.Start.make({ runtime: null, note: null })
      }
      const task = { id: "1363", lastActivityAt: "2026-12-03T09:00:00.000Z" }
      s.send(OutboxMessage.Queued({ key: "failed", request: start, lead }))
        .resolve(UndoWindow, OutboxMessage.Elapsed({ key: "failed" }))
        .fail(SendOwnerAction, { message: "Check the thread", unsure: true })
      expect(starting(s.model, task)).toBe(false)
      expect(s.model.failures[0]?.text).toContain("Not sure it was sent")
      s.send(OutboxMessage.Queued({ key: "one", request: start, lead }))
      expect(starting(s.model, task)).toBe(true)
      s.keepPending(UndoWindow).send(OutboxMessage.Undid({ key: "one" }))
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key: "one" }))
        .resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: "one" }))
        .expectNone()
      expect(starting(s.model, task)).toBe(false)
      s.send(OutboxMessage.Queued({ key: "two", request: start, lead }))
        .resolve(UndoWindow, OutboxMessage.Elapsed({ key: "two" }))
        .expectExact(SendOwnerAction)
      expect(starting(s.model, task)).toBe(true)
      s.resolve(SendOwnerAction, sent)
      expect(s.model.sending).toEqual([])
      expect(starting(s.model, task)).toBe(true)
      expect(starting(s.model, { ...task, lastActivityAt: "2026-12-03T11:00:00.000Z" })).toBe(false)
      expect(s.model.sent).toEqual([{ key: "two", request: start, at: sent.at }])
      s.resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: "two" }))
    }))

  test("Undo inside the window writes nothing, and gives the words back", () =>
    story((s) => {
      // The timer runs on while the director reads the bar and taps Undo.
      s.send(OutboxMessage.Queued({ key: "k", request, lead }))
        .keepPending(UndoWindow)
        .send(OutboxMessage.Undid({ key: "k" }))
      expect(s.model.held).toEqual([])
      expect(s.model.undone).toEqual(["k"])
      expect(s.model.note?.text).toBe("Undone. Nothing was sent.")
      // The window still ends, with nothing left to write.
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key: "k" })).expectExact(NoteWindow)
      s.resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: "k" }))
      expect(s.model.note).toBeNull()
    }))

  test("Undo after the window has ended changes nothing", () =>
    story((s) => {
      s.send(OutboxMessage.Queued({ key: "k", request, lead }))
        .resolve(UndoWindow, OutboxMessage.Elapsed({ key: "k" }))
        .keepPending(SendOwnerAction)
        .send(OutboxMessage.Undid({ key: "k" }))
        .expectExact(SendOwnerAction)
      expect(s.model.undone).toEqual([])
      s.resolve(SendOwnerAction, sent)
      s.resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: "k" }))
    }))

  test("a write that fails after the window is recorded, so the page puts the card back", () =>
    story((s) => {
      s.send(OutboxMessage.Queued({ key: "k", request, lead }))
        .resolve(UndoWindow, OutboxMessage.Elapsed({ key: "k" }))
        .fail(SendOwnerAction, { message: "Sample mode: nothing is sent to the Board.", unsure: false })
      expect(s.model.failed).toEqual(["k"])
      expect(s.model.note).toBeNull()
      expect(s.model.failures).toEqual([
        { key: "k", ok: false, text: "Not sent: Sample mode: nothing is sent to the Board." }
      ])
    }))

  test("two actions keep their own windows", () =>
    story((s) => {
      const other: SendAction = { ...request, task: "1375" }
      s.send(OutboxMessage.Queued({ key: "a", request, lead }))
        .keepPending(UndoWindow)
        .send(OutboxMessage.Queued({ key: "b", request: other, lead }))
        .keepPending(UndoWindow)
        .send(OutboxMessage.Undid({ key: "a" }))
      expect(s.model.held.map((h) => h.key)).toEqual(["b"])
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key: "a" }))
        .resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: "a" }))
        .resolve(UndoWindow, OutboxMessage.Elapsed({ key: "b" }))
        .expectExact(SendOwnerAction)
      expect(s.pending[0]?.command.args).toEqual({ request: other })
      s.resolve(SendOwnerAction, { ...sent, re: "1375" })
      s.resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: "b" }))
    }))

  test("a send whose outcome is unknown says so, rather than Not sent", () =>
    story((s) => {
      s.send(OutboxMessage.Queued({ key: "k", request, lead }))
        .resolve(UndoWindow, OutboxMessage.Elapsed({ key: "k" }))
        .fail(SendOwnerAction, { message: "no answer from the app server", unsure: true })
      expect(s.model.failed).toEqual(["k"])
      expect(s.model.failures[0]?.text).toBe(
        "Not sure it was sent (no answer from the app server). Check the thread before you send it again."
      )
    }))

  test("a failure stays through a later success until the director dismisses it", () =>
    story((s) => {
      const send = (key: string) =>
        s.send(OutboxMessage.Queued({ key, request, lead })).resolve(UndoWindow, OutboxMessage.Elapsed({ key }))
      send("bad").fail(SendOwnerAction, { message: "no answer from the app server", unsure: false })
      send("good")
        .resolve(SendOwnerAction, sent)
        .resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: "good" }))
      expect(s.model.failures.map(({ key }) => key)).toEqual(["bad"])
      s.send(OutboxMessage.DismissedNote({ key: "bad" }))
      expect(s.model.failures).toEqual([])
    }))

  test("the bar says something from the tap to the answer: it never goes away in between", () =>
    story((s) => {
      s.send(OutboxMessage.Queued({ key: "k", request, lead })).resolve(UndoWindow, OutboxMessage.Elapsed({ key: "k" }))
      expect(s.model.note?.text).toBe("Sending to app-test-lead. You chose Small ones first.")
      s.resolve(SendOwnerAction, sent).resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: "k" }))
    }))

  test("the bar names the lead the action goes to, not <channel>-lead", () =>
    story((s) => {
      s.send(OutboxMessage.Queued({ key: "k", request, lead: "recipes-lead" }))
        .resolve(UndoWindow, OutboxMessage.Elapsed({ key: "k" }))
        .resolve(SendOwnerAction, sent)
      expect(s.model.note?.text).toBe("Sent to recipes-lead. You chose Small ones first.")
      s.resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: "k" }))
    }))
})

describe("Outbox: picks on an ask with several questions", () => {
  const version: AskVersion = {
    message: "314",
    revision: Option.some(1),
    editedAt: Option.none(),
    reasked: Option.none()
  }
  const target = (task: string) => ({
    responseVersion: Option.none(),
    basis: "ask",
    task,
    channel: "app-test",
    seen: null,
    lead
  })
  const pick = (question: number, option: string, askVersion = version, task = "311") =>
    OutboxMessage.Answered({
      answer: Answer.cases.Picked.make({ target: target(task), askVersion, questionCount: 2, question, option })
    })
  const draftOf = (s: Story.Steps<typeof Outbox>, task: string) => draftFor(s.model.answers, target(task))

  test("a question of the director's own keeps their picks, through Undo and once it is sent", () =>
    story((s) => {
      s.send(pick(0, "Small ones"))
      const ask = () => {
        s.send(OutboxMessage.Answered({ answer: Answer.cases.Typed.make({ target: target("311"), text: "Cost?" }) }))
        const as = "QuestionFirst"
        s.send(OutboxMessage.Answered({ answer: Answer.cases.SentWords.make({ target: target("311"), as }) }))
        s.keepPending(UndoWindow)
        const key = s.model.held[0]?.key ?? ""
        expect(s.model.held[0]?.request.action).toEqual({ _tag: as, text: "Cost?" })
        // The card stays, so its picks do, and its box is empty for more.
        expect([...heldTasks(s.model)]).toEqual([])
        expect(draftOf(s, "311")).toMatchObject({ text: "", picks: { options: ["Small ones", null] } })
        return key
      }
      const undone = ask()
      s.send(OutboxMessage.Undid({ key: undone })).resolve(UndoWindow, OutboxMessage.Elapsed({ key: undone }))
      s.resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: undone }))
      expect(draftOf(s, "311")).toMatchObject({ text: "Cost?", picks: { options: ["Small ones", null] } })
      const key = ask()
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key })).resolve(SendOwnerAction, sent)
      s.resolve(NoteWindow, OutboxMessage.NoteElapsed({ key }))
      expect(draftOf(s, "311")).toMatchObject({ text: "", picks: { options: ["Small ones", null] } })
    }))

  test("a question that fails goes back above what they have typed since", () =>
    story((s) => {
      const typed = (text: string) =>
        s.send(OutboxMessage.Answered({ answer: Answer.cases.Typed.make({ target: target("311"), text }) }))
      typed("Cost?")
      const answer = Answer.cases.SentWords.make({ target: target("311"), as: "QuestionFirst" })
      s.send(OutboxMessage.Answered({ answer })).keepPending(UndoWindow)
      typed("And when?")
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key: s.model.held[0]?.key ?? "" })).fail(SendOwnerAction, {
        message: "no answer from the app server",
        unsure: true
      })
      expect(draftOf(s, "311").text).toBe("Cost?\n\nAnd when?")
    }))

  test("picks wait, writing nothing, until every question has one; then they go as one answer", () =>
    story((s) => {
      s.send(pick(0, "Small ones")).expectNone()
      expect(picksOf(draftOf(s, "311"), version, 2)).toEqual(["Small ones", null])
      // A pick changes until the answer goes.
      s.send(pick(0, "All")).expectNone()
      s.send(pick(1, "One week")).expectExact(UndoWindow)
      expect(s.model.held.map((h) => h.request.action)).toEqual([
        { _tag: "Decisions", options: ["All", "One week"], note: null }
      ])
      // Sent: the picks are over, so a new ask on the task starts with none.
      const key = s.model.held[0]?.key ?? ""
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key })).resolve(SendOwnerAction, sent)
      expect(picksOf(draftOf(s, "311"), version, 2)).toEqual([null, null])
      s.resolve(NoteWindow, OutboxMessage.NoteElapsed({ key }))
    }))

  test("the same options on an edited, reposted or reopened ask require fresh picks", () => {
    for (const current of [
      { ...version, revision: Option.some(2), editedAt: Option.some(sent.at) },
      { ...version, message: "317" },
      { ...version, reasked: Option.some(sent.at) }
    ]) {
      story((s) => {
        s.send(pick(0, "Small ones")).expectNone()
        expect(picksOf(draftOf(s, "311"), current, 2)).toEqual([null, null])
        s.send(pick(1, "One week", current)).expectNone()
        expect(s.model.held).toEqual([])
        s.send(pick(0, "All", current)).expectExact(UndoWindow)
        const held = s.model.held[0]
        expect(held?.request).toMatchObject({
          askVersion: current,
          action: { options: ["All", "One week"] }
        })
        s.resolve(UndoWindow, OutboxMessage.Elapsed({ key: held?.key ?? "" }))
          .resolve(SendOwnerAction, sent)
          .resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: held?.key ?? "" }))
      })
    }
  })

  test("after a stale send, one pick on a reposted ask does not queue an answer", () =>
    story((s) => {
      s.send(pick(0, "Small ones")).expectNone()
      s.send(pick(1, "One week")).expectExact(UndoWindow)
      const key = s.model.held[0]?.key ?? ""
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key }))
        .expectExact(SendOwnerAction)
        .fail(SendOwnerAction, { message: "The lead's questions have changed: read them again.", unsure: false })
      expect(picksOf(draftOf(s, "311"), version, 2)).toEqual(["Small ones", null])

      const repost = { ...version, message: "317" }
      s.send(pick(1, "One week", repost)).expectNone()
      expect(picksOf(draftOf(s, "311"), repost, 2)).toEqual([null, "One week"])
      expect(s.model.held).toEqual([])
      expect(s.model.sent).toEqual([])
    }))

  test("an identical card on a different task has its own picks", () =>
    story((s) => {
      s.send(pick(0, "Small ones")).expectNone()
      s.send(pick(1, "One week", version, "1301")).expectNone()
      expect(picksOf(draftOf(s, "311"), version, 2)).toEqual(["Small ones", null])
      expect(picksOf(draftOf(s, "1301"), version, 2)).toEqual([null, "One week"])
      expect(s.model.held).toEqual([])
    }))

  test("Undo takes back the last pick only; picks for other questions do not carry over", () =>
    story((s) => {
      s.send(pick(1, "One week")).expectNone()
      s.send(pick(0, "Small ones")).keepPending(UndoWindow)
      const key = s.model.held[0]?.key ?? ""
      s.send(OutboxMessage.Undid({ key }))
      expect(picksOf(draftOf(s, "311"), version, 2)).toEqual([null, "One week"])
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key }))
        .resolve(NoteWindow, OutboxMessage.NoteElapsed({ key }))
        .expectNone()
      expect(picksOf(draftOf(s, "311"), { ...version, message: "317" }, 2)).toEqual([null, null])
    }))
})

describe("Outbox: the draft of an answer", () => {
  const { today } = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00Z"))
  const [ask] = today.asks
  if (ask === undefined) throw new Error("the sample has an ask")
  const version = (context: string) => ({
    source: { message: "1", revision: Option.none(), editedAt: Option.none(), reasked: Option.none() },
    context
  })
  const target = targetOf({ ...ask, responseVersion: Option.some(version("before")) })
  const changed = targetOf({ ...ask, responseVersion: Option.some(version("after")) })
  const { cases } = Answer
  const answered = (answer: Answer) => OutboxMessage.Answered({ answer })
  const accept = Action.cases.Accept.make({ option: null, note: null })
  const drafts = (s: Story.Steps<typeof Outbox>) => s.model.answers.map(({ text, sent }) => [text, sent === null])

  test("its words go with the version they were written for, and come back if the write fails, however late", () =>
    story((s) => {
      s.send(answered(cases.Typed.make({ target, text: " Only the small ones " })))
      s.send(answered(cases.Tapped.make({ target, action: accept }))).expectExact(UndoWindow)
      const [held] = s.model.held
      if (held === undefined) throw new Error("nothing is held")
      expect(held.request).toMatchObject({
        action: { note: "Only the small ones" },
        responseVersion: version("before")
      })
      expect(drafts(s)).toEqual([[" Only the small ones ", false]])
      // On its way, the task's answer is still out: no button of it is offered again.
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key: held.key })).expectExact(SendOwnerAction)
      expect([s.model.held, [...heldTasks(s.model)]]).toEqual([[], [ask.id]])
      s.fail(SendOwnerAction, { message: "no answer from the app server", unsure: true })
      expect([...heldTasks(s.model)]).toEqual([])
      expect(drafts(s)).toEqual([[" Only the small ones ", true]])
    }))

  test("a question that fails joins no words for a newer ask: the box asks first whether to use them", () =>
    story((s) => {
      s.send(answered(cases.Typed.make({ target, text: "Why blue?" })))
      s.send(answered(cases.SentWords.make({ target, as: "QuestionFirst" }))).keepPending(UndoWindow)
      s.send(answered(cases.Typed.make({ target: changed, text: "Gold, please" })))
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key: s.model.held[0]?.key ?? "" })).fail(SendOwnerAction, {
        message: "The thread changed.",
        unsure: false
      })
      const draft = draftFor(s.model.answers, changed)
      expect(draft.text).toBe("Why blue?\n\nGold, please")
      expect(isStale(draft, changed)).toBe(true)
      s.send(answered(cases.Tapped.make({ target: changed, action: accept }))).expectNone()
      s.send(answered(cases.Reused.make({ target: changed })))
      expect(isStale(draftFor(s.model.answers, changed), changed)).toBe(false)
    }))

  test("once the thread changed nothing goes until the words are reused or let go", () =>
    story((s) => {
      const tap = answered(cases.Tapped.make({ target: changed, action: accept }))
      s.send(answered(cases.Typed.make({ target, text: "Only the small ones" })))
      for (const answer of [tap, answered(cases.SentWords.make({ target: changed, as: "SendBack" }))]) {
        s.send(answer).expectNone()
      }
      expect(s.model.held).toEqual([])
      s.send(answered(cases.Reused.make({ target: changed })))
      s.send(tap)
      expect(s.model.held[0]?.request.action).toMatchObject({ note: "Only the small ones" })
      const key = s.model.held[0]?.key ?? ""
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key }))
        .resolve(SendOwnerAction, sent)
        .resolve(NoteWindow, OutboxMessage.NoteElapsed({ key }))
      // Stored: the next ask on the task starts with an empty box.
      expect(drafts(s)).toEqual([])
    }))

  test("words on many other asks never push out words that wait", () =>
    story((s) => {
      s.send(answered(cases.Typed.make({ target, text: "Half a thought" })))
      for (let i = 0; i < 25; i++)
        s.send(answered(cases.Typed.make({ target: { ...target, task: `${i}` }, text: "x" })))
      expect(drafts(s)).toHaveLength(26)
      expect(drafts(s)[0]).toEqual(["Half a thought", true])
    }))

  test("the tab keeps it through a reload, unless it went in an answer", () => {
    const draft = { target, text: "Half a thought", picks: null, sent: null }
    expect(answersJson([draft, { ...draft, text: "On its way", sent: { key: "k", question: null } }])).toContain(
      "Half a thought"
    )
    expect(answersJson([{ ...draft, sent: { key: "k", question: null } }])).toBe("[]")
  })
})

describe("a page that cannot read the Board", () => {
  const waits = (s: Story.Steps<typeof Outbox>) => s.subscriptions.some((key) => key.includes("load again"))

  test("is not loaded again while an action is held or on its way, or the bar says what became of it", () =>
    story((s) => {
      expect(waits(s)).toBe(true)
      s.send(OutboxMessage.Queued({ key: "k", request, lead }))
      expect(waits(s)).toBe(false)
      s.resolve(UndoWindow, OutboxMessage.Elapsed({ key: "k" }))
      expect(waits(s)).toBe(false)
      s.resolve(SendOwnerAction, sent)
      expect(waits(s)).toBe(false)
      s.resolve(NoteWindow, OutboxMessage.NoteElapsed({ key: "k" }))
      expect(waits(s)).toBe(true)
      s.send(OutboxMessage.Queued({ key: "f", request, lead }))
        .resolve(UndoWindow, OutboxMessage.Elapsed({ key: "f" }))
        .fail(SendOwnerAction, { message: "no answer from the app server", unsure: true })
      expect(waits(s)).toBe(false)
      s.send(OutboxMessage.DismissedNote({ key: "f" }))
      expect(waits(s)).toBe(true)
    }))

  // What the Outbox is told, asked twice, how often the page was loaded again, and whether it still takes input.
  const asked = async (helps: boolean, ...fields: ReadonlyArray<string>) => {
    let loads = 0
    const body = { inert: false }
    const { document, location } = globalThis
    Object.assign(globalThis, {
      document: { body, querySelectorAll: () => fields.map((value) => ({ value })) },
      location: { reload: () => loads++ }
    })
    const messages = await Effect.runPromise(
      Effect.gen(function* () {
        const { reload } = Unreadable.defaultValue()
        yield* Queue.offer(reload, helps)
        yield* Queue.end(reload)
        const said = Stream.runCollect(loadAgain)
        return yield* Effect.all([said, said]).pipe(Effect.provideService(Unreadable, { openedAt: 0, reload }))
      })
    ).finally(() => Object.assign(globalThis, { document, location }))
    return { loads, messages, inert: body.inert }
  }
  const noted = (text: string) => OutboxMessage.Noted({ ok: false, text })

  test("loads again by itself when no field has words in it", async () => {
    expect(await asked(true, "", " ")).toEqual({ loads: 1, messages: [[], []], inert: true })
  })

  test("says so in the bar instead, once, when a field has words in it", async () => {
    const message = noted("This page is out of date. Send or copy your words, then reload it.")
    expect(await asked(true, "", "Half a note")).toEqual({ loads: 0, messages: [[message], []], inert: false })
    story((s) => {
      s.send(message)
      expect(s.model.failures).toMatchObject([{ ok: false, text: message.text }])
    })
  })

  test("says so in the bar when it was only just loaded", async () => {
    const message = noted("This page is out of date. Reload it.")
    expect(await asked(false)).toEqual({ loads: 0, messages: [[message], []], inert: false })
  })
})
