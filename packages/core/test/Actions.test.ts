/**
 * The write path: what the server checks before it writes, against a fake Board that records each write.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import * as ActionText from "../src/Action.ts"
import { SendAction } from "../src/ActionRequest.ts"
import { Actions, eligible, validate } from "../src/Actions.ts"
import { Board, BoardError } from "../src/Board.ts"
import type { Message, TaskEvent, Thread } from "../src/Domain.ts"
import * as Owner from "../src/Owner.ts"
import { NotFound } from "../src/Pages.ts"
import * as Question from "../src/Question.ts"
import * as Today from "../src/Today.ts"
import { askText, blocked, blocksIn, message, ownersReply, stored, task } from "./fixtures.ts"

const owner = "local:user:dev"
const question = askText("Which first?", ["Small ones", "All"])

interface Written {
  readonly kind: "reply" | "post"
  readonly channel: string
  readonly target: string
  readonly text: string
  readonly options: { readonly id?: string; readonly after?: string }
  readonly labels?: Readonly<Record<string, string>>
}

const lead = (text: string, createdAt = "2026-12-03T09:00:00.000Z", profile = "recipes-lead"): Message =>
  message({ ...stored(text), createdAt, by: { actor: `${owner}+${profile}`, principal: owner, profile } })
const ask = (labels: Record<string, string> = { ask: "owner", wake: "recipes-lead" }, reason = "Which first?") =>
  message({ id: "500", channel: "recipes", labels, task: blocked("decision", reason) })

const fake = (options: {
  readonly thread?: Thread
  readonly notes?: ReadonlyArray<Message>
  readonly posted?: Message | (() => Message | null)
  readonly replyFails?: string
  readonly events?: ReadonlyArray<TaskEvent>
}) => {
  const written: Array<Written> = []
  const stored = (channel: string, re: string | null, text: string): Message =>
    message({ id: "900", channel, re, text, createdAt: "2026-12-03T10:00:00.000Z" })
  const board = Board.of({
    tasks: () => Effect.succeed([]),
    hasThreads: () => Effect.succeed(false),
    relabel: () => Effect.void,
    stateNotes: () => Effect.succeed(options.notes ?? []),
    prStatuses: () => Effect.succeed(new Map()),
    events: () => Stream.empty,
    tail: () => Stream.empty,
    wait: () => Effect.undefined,
    poll: () => Effect.succeed({ events: [], cursor: "0" }),
    head: Effect.succeed("0"),
    threadEvents: () => Effect.succeed(options.events ?? []),
    posted: () => Effect.succeed(typeof options.posted === "function" ? options.posted() : (options.posted ?? null)),
    download: () => Effect.succeed({ bytes: new Uint8Array(), type: "text/plain" }),
    me: Effect.succeed({ actor: owner, principal: owner, profile: null }),
    thread: () =>
      options.thread === undefined
        ? Effect.fail(new BoardError({ operation: "thread", message: "not found" }))
        : Effect.succeed(options.thread),
    threadsBy: () => Effect.succeed([]),
    reply: (channel, id, text, writeOptions = {}) => {
      if (options.replyFails !== undefined)
        return Effect.fail(new BoardError({ operation: "reply", message: "newer", code: options.replyFails }))
      written.push({ kind: "reply", channel, target: id, text, options: writeOptions })
      return Effect.succeed(stored(channel, id, text))
    },
    post: (channel, text, labels, writeOptions = {}) => {
      written.push({ kind: "post", channel, target: channel, text, options: writeOptions, labels })
      return Effect.succeed(stored(channel, null, text))
    }
  })
  const send = (request: SendAction) =>
    Effect.runPromise(
      Effect.flip(Actions.use((actions) => actions.send(request))).pipe(
        Effect.map((error) => ({ ok: false as const, error })),
        Effect.orElseSucceed(() => ({ ok: true as const, error: null })),
        Effect.provide(Actions.live.pipe(Layer.provide(Layer.succeed(Board, board))))
      )
    )
  return { written, send }
}

const originalQuestion = lead(question)
type UnversionedRequest = Exclude<SendAction, { readonly askVersion: unknown }>

const request = (overrides: Partial<UnversionedRequest> = {}): UnversionedRequest => ({
  responseVersion: Today.responseVersion({ message: ask(), replies: [originalQuestion] }, null),
  id: "client-1",
  task: "500",
  channel: "somewhere-else",
  seen: null,
  action: { _tag: "Decision", option: "Small ones", note: null },
  ...overrides
})

describe("validate", () => {
  test("an option is one line and not too long", () => {
    expect(validate(request({ action: { _tag: "Decision", option: "A\nB", note: null } }))?.message).toBe(
      "An option is one line."
    )
    expect(validate(request({ action: { _tag: "Decision", option: "x".repeat(201), note: null } }))?.message).toBe(
      "That option name is too long."
    )
    expect(validate(request({ id: "" }))?.message).toBe("The action has no usable ID.")
    expect(validate(request())).toBeNull()
  })

  test("the whole message is bounded", () => {
    const long = request({ action: { _tag: "DecisionInWords", text: "word ".repeat(2_100) } })
    expect(validate(long)?.message).toBe("That is too long for one Board message.")
  })
})

test("an accepted option with brackets reads back whole (no need to refuse them)", () => {
  for (const option of ["Trial (5 kitchens)", "A) B", "Ten)"]) {
    const text = ActionText.format({ action: { _tag: "Accept", option, note: null }, mention: null })
    expect(ActionText.of(stored(text))).toEqual(ActionText.Action.cases.Accept.make({ option, note: null }))
  }
})

describe("Actions.send", () => {
  const open = { message: ask(), replies: [originalQuestion] }

  test("an answer that names no version is refused, but one that reached the Board replays its receipt", async () => {
    const unversioned: SendAction = {
      id: "client-1",
      task: "500",
      channel: "recipes",
      seen: originalQuestion.createdAt,
      action: ActionText.Action.cases.Decision.make({ option: "Small ones", note: null })
    }
    const fresh = fake({ thread: open })
    expect(await fresh.send(unversioned)).toMatchObject({
      error: { _tag: "ActionStale", message: "The thread changed. Review the latest ask before sending again." }
    })
    expect(fresh.written).toEqual([])
    const committed = fake({
      thread: { ...open, replies: [{ ...originalQuestion, revision: 2 }] },
      posted: message({ id: "777", re: "500", text: "Decision: Small ones" })
    })
    expect((await committed.send(unversioned)).ok).toBe(true)
    expect(committed.written).toEqual([])
  })

  test("a changed consequence under the same option invalidates a pick and written answers", async () => {
    const edited = {
      ...originalQuestion,
      ...stored(question.replace("Small ones goes first.", "All go first.")),
      revision: 2
    }
    expect(edited.text).not.toBe(originalQuestion.text)
    const changed = { ...open, replies: [edited] }
    const board = fake({ thread: changed })
    for (const action of [
      request().action,
      ActionText.Action.cases.DecisionInWords.make({ text: "Yes" }),
      ActionText.Action.cases.QuestionFirst.make({ text: "Why?" })
    ]) {
      const queued = request({ action, seen: originalQuestion.createdAt })
      expect(await board.send(queued)).toMatchObject({ error: { _tag: "ActionStale" } })
      expect(await board.send(queued)).toMatchObject({ error: { _tag: "ActionStale" } })
      expect(eligible(changed, owner, { ...queued, responseVersion: Today.responseVersion(changed, null) })).toBeNull()
    }
    expect(board.written).toEqual([])
  })

  test("a review binds to the displayed verdict, including with a later question and no option picked", async () => {
    const root = { ...ask(), task: blocked("review", "Inspect the sample") }
    const verdict = {
      ...lead(
        Owner.block(
          Owner.names.review,
          {
            verdict: "Ready",
            choice: {
              about: "Order",
              options: ["Small ones", "All"].map((name) => ({ name, happens: "Run at noon.", cost: "None." })),
              recommend: { option: "Small ones", because: "Less work." }
            }
          },
          2
        )
      ),
      revision: 1
    }
    const later = lead(question, "2026-12-03T09:05:00.000Z")
    const review = { message: root, replies: [verdict, later] }
    const responseVersion = Today.responseVersion(review, null)
    expect(responseVersion.source.message).toBe(verdict.id)
    const edited = { ...verdict, ...stored(verdict.text.replace("Run at noon.", "Run at six.")), revision: 2 }
    const board = fake({ thread: { ...review, replies: [edited, later] } })
    for (const action of [
      ActionText.Action.cases.Accept.make({ option: "Small ones", note: null }),
      ActionText.Action.cases.Accept.make({ option: null, note: null }),
      ActionText.Action.cases.SendBack.make({ text: "Check the schedule" })
    ]) {
      const queued = request({ action, responseVersion, seen: later.createdAt })
      expect(eligible(review, owner, queued)).toBeNull()
      expect(await board.send(queued)).toMatchObject({ error: { _tag: "ActionStale" } })
    }
    expect(board.written).toEqual([])
  })

  test("a different root, deleted task or plain thread cannot receive a reply", async () => {
    for (const root of [{ ...open.message, id: "501" }, { ...open.message, deleted: true }, message({ id: "500" })]) {
      const board = fake({ thread: { ...open, message: root } })
      const { error } = await board.send(request())
      expect(error).toBeInstanceOf(NotFound)
      expect(error).toMatchObject({ what: "task #500" })
      expect(board.written).toHaveLength(0)
    }
  })

  test("a reply goes to the task's own channel and lead, carries the client ID, and only after the newest message", async () => {
    const board = fake({ thread: open })
    expect(await board.send(request())).toEqual({ ok: true, error: null })
    expect(board.written).toHaveLength(1)
    const [w] = board.written
    expect(w?.channel).toBe("recipes")
    expect(w?.text).toBe(ActionText.format({ action: request().action, mention: "local:user:dev+recipes-lead" }))
    expect(w?.text.endsWith("\n\n@[local:user:dev+recipes-lead]")).toBe(true)
    expect(ActionText.of(stored(w?.text ?? ""))).toEqual(request().action)
    expect(w?.options).toEqual({ id: "client-1", after: open.replies[0]?.id ?? "" })
  })

  test("a decision whose question starts Review: takes the director's pick (its kind says decision, not its words)", async () => {
    const reviewWords = ask({ ask: "owner", wake: "recipes-lead" }, "Review: which day works?")
    const board = fake({ thread: { message: reviewWords, replies: [originalQuestion] } })
    expect(await board.send(request())).toEqual({ ok: true, error: null })
    expect(board.written).toHaveLength(1)
  })

  test("with no wake label, the mention goes to <channel>-lead", async () => {
    const board = fake({ thread: { message: ask({ ask: "owner" }), replies: [originalQuestion] } })
    await board.send(request())
    expect(board.written[0]?.text.endsWith("@[local:user:dev+recipes-lead]")).toBe(true)
  })

  test("a retry of an action already on the Board writes nothing", async () => {
    const board = fake({ thread: open, posted: message({ id: "777", text: "Decision: Small ones" }) })
    expect(await board.send(request())).toEqual({ ok: true, error: null })
    expect(board.written).toEqual([])
  })

  test("a task that no longer waits on the director is refused", async () => {
    const done = {
      message: message({ id: "500", labels: { wake: "recipes-lead" }, task: task("ready") }),
      replies: []
    }
    const board = fake({ thread: done })
    expect(await board.send(request())).toMatchObject({ ok: false, error: { _tag: "ActionStale" } })
    expect(board.written).toEqual([])
  })

  test("their own question holds back no answer: one shown before it was stored goes, on a decision and a review", async () => {
    const asked = ownersReply(ActionText.Action.cases.QuestionFirst.make({ text: "Why?" }), "2026-12-03T09:30:00.000Z")
    const seen = originalQuestion.createdAt
    const review = { ...ask(), task: blocked("review", "Inspect the sample") }
    const { QuestionFirst, SendBack } = ActionText.Action.cases
    for (const [root, action] of [
      [ask(), request().action],
      [review, QuestionFirst.make({ text: "And why now?" })],
      [review, SendBack.make({ text: "Bigger." })]
    ] as const) {
      const shown = { message: root, replies: [originalQuestion] }
      const board = fake({ thread: { ...shown, replies: [originalQuestion, asked] } })
      const responseVersion = Today.responseVersion(shown, null)
      expect(await board.send(request({ action, seen, responseVersion }))).toEqual({ ok: true, error: null })
      expect(board.written).toHaveLength(1)
    }
  })

  test("a lead's reply that carries a question of theirs is the lead's: an answer from before it is refused", async () => {
    const quoted = ActionText.format({
      action: ActionText.Action.cases.QuestionFirst.make({ text: "Why?" }),
      mention: null
    })
    const board = fake({
      thread: { message: ask(), replies: [originalQuestion, lead(quoted, "2026-12-03T09:30:00.000Z")] }
    })
    expect(await board.send(request({ seen: originalQuestion.createdAt }))).toMatchObject({ ok: false })
    expect(board.written).toEqual([])
  })

  test("a second answer while the first waits for the lead is refused (no double send)", async () => {
    const answered = {
      message: ask(),
      replies: [
        originalQuestion,
        ownersReply(ActionText.Action.cases.Decision.make({ option: "All", note: null }), "2026-12-03T09:30:00.000Z")
      ]
    }
    const board = fake({ thread: answered })
    expect(await board.send(request())).toMatchObject({
      ok: false,
      error: { _tag: "ActionStale", message: "You already answered this; it waits for the lead." }
    })
  })

  test("their answer to an earlier ask does not hold back the next: ask=owner came off after it and is on again", async () => {
    // The lead took their answer, then put ask=owner back by hand with no new question: the label's history tells.
    const again = {
      message: ask(),
      replies: [
        originalQuestion,
        ownersReply(ActionText.Action.cases.Decision.make({ option: "All", note: null }), "2026-12-03T09:30:00.000Z"),
        lead("Doing all of them.", "2026-12-03T09:31:00.000Z")
      ]
    }
    const off = {
      cursor: "1",
      type: "labels.changed",
      createdAt: "2026-12-03T09:31:01.000Z",
      payload: { unset: ["ask"] }
    }
    expect(await fake({ thread: again }).send(request())).toMatchObject({ ok: false, error: { _tag: "ActionStale" } })
    const board = fake({ thread: again, events: [off] })
    expect(await board.send(request({ responseVersion: Today.responseVersion(again, off.createdAt) }))).toEqual({
      ok: true,
      error: null
    })
    expect(board.written).toHaveLength(1)
  })

  test("an option the lead no longer offers is refused", async () => {
    const board = fake({ thread: open })
    expect(await board.send(request({ action: { _tag: "Decision", option: "Medium", note: null } }))).toMatchObject({
      ok: false,
      error: { _tag: "ActionStale" }
    })
  })

  test("a review action on a decision, and the reverse, are refused", async () => {
    expect(
      await fake({ thread: open }).send(request({ action: { _tag: "Accept", option: null, note: null } }))
    ).toMatchObject({ ok: false, error: { _tag: "ActionRejected" } })
    const review = {
      message: message({
        id: "500",
        channel: "recipes",
        labels: { ask: "owner", wake: "recipes-lead" },
        task: blocked("review", "the design")
      }),
      replies: []
    }
    expect(
      await fake({ thread: review }).send(request({ action: { _tag: "DecisionInWords", text: "Yes" } }))
    ).toMatchObject({ ok: false, error: { _tag: "ActionRejected" } })
  })

  test("the lead wrote after what the director saw: refused, and so is a race the Board catches", async () => {
    const seen = "2026-12-03T08:00:00.000Z"
    expect(await fake({ thread: open }).send(request({ seen }))).toMatchObject({
      ok: false,
      error: { _tag: "ActionStale", message: "The lead wrote since you looked: read it first." }
    })
    expect(await fake({ thread: open, replyFails: "newer_message" }).send(request())).toMatchObject({
      ok: false,
      error: { _tag: "ActionStale" }
    })
  })

  test("Tell the lead: only a project with a state note, to the lead it names", async () => {
    const tell = request({ task: null, channel: "recipes", action: { _tag: "NoteFromOwner", text: "Hi" } })
    const none = fake({})
    expect(await none.send(tell)).toMatchObject({ ok: false, error: { _tag: "ActionRejected" } })
    expect(none.written).toEqual([])

    const note = message({ channel: "recipes", labels: { state: "current", wake: "recipes-lead" }, text: "# Note" })
    const board = fake({ notes: [note] })
    expect(await board.send(tell)).toEqual({ ok: true, error: null })
    expect(board.written[0]).toMatchObject({
      kind: "post",
      channel: "recipes",
      labels: { wake: "recipes-lead" },
      options: { id: "client-1" }
    })
    expect(board.written[0]?.text.endsWith("@[local:user:dev+recipes-lead]")).toBe(true)
  })
})

describe("a note about a task", () => {
  const by = (profile: string, text: string, createdAt: string): Message =>
    message({ text, createdAt, by: { actor: `${owner}+${profile}`, principal: owner, profile } })
  // A worker holds it and reports; nothing waits on the director.
  const working: Thread = {
    message: message({
      id: "500",
      channel: "recipes",
      labels: { wake: "recipes-lead" },
      task: task("claimed"),
      createdAt: "2026-12-03T08:00:00.000Z"
    }),
    replies: [by("photo-worker", "Step 1 done.", "2026-12-03T09:00:00.000Z")]
  }
  const note = (overrides: Partial<UnversionedRequest> = {}) =>
    request({ action: { _tag: "NoteFromOwner", text: "Fix the wait, do not rerun." }, ...overrides })

  test("goes on any task as one reply that mentions its lead, whatever the worker posts meanwhile", async () => {
    // The director saw the thread before the worker's report: the note still goes, and waits for no newest message.
    const board = fake({ thread: working })
    expect(await board.send(note({ seen: "2026-12-03T08:30:00.000Z" }))).toEqual({ ok: true, error: null })
    expect(board.written).toEqual([
      {
        kind: "reply",
        channel: "recipes",
        target: "500",
        text: ActionText.format({
          action: ActionText.Action.cases.NoteFromOwner.make({ text: "Fix the wait, do not rerun." }),
          mention: "local:user:dev+recipes-lead"
        }),
        options: { id: "client-1" }
      }
    ])
  })

  test("goes on a request of theirs that is no task, and never on another thread that is none", async () => {
    const own = ownersReply(
      ActionText.Action.cases.NoteFromOwner.make({ text: "Plan the sale." }),
      "2026-12-03T08:00:00Z"
    )
    const request = { ...own, id: "500", labels: { wake: "recipes-lead" } }
    const board = fake({ thread: { message: request, replies: [] } })
    expect((await board.send(note())).ok).toBe(true)
    expect(board.written[0]).toMatchObject({ kind: "reply", target: "500" })
    // Written in another client, with no block of the app's.
    const plain = message({ id: "500", by: own.by, labels: request.labels })
    expect((await fake({ thread: { message: plain, replies: [] } }).send(note())).ok).toBe(true)
    const theirs = fake({ thread: { message: message({ id: "500" }), replies: [] } })
    expect(await theirs.send(note())).toMatchObject({ ok: false, error: { _tag: "NotFound" } })
  })

  const finished = { ...working, message: { ...working.message, task: task("completed", { result: "merged" }) } }
  for (const [name, request, thread] of [
    ["with no word of the state, on a completed task", note(), finished],
    ["queued before completion", note({ fromCompleted: false }), finished],
    ["queued before reopening", note({ fromCompleted: true }), working]
  ] as const) {
    test(name, async () => {
      const board = fake({ thread })
      const result = await board.send(Schema.decodeSync(SendAction)(request))
      expect(result).toMatchObject({ ok: false, error: { _tag: "ActionStale" } })
      expect(board.written).toHaveLength(0)
    })
  }

  test("lost-response replay after completion returns the original note without a second write", async () => {
    const queued = note({ fromCompleted: false })
    const first = fake({ thread: working })
    expect((await first.send(queued)).ok).toBe(true)
    const retry = fake({
      thread: finished,
      posted: message({ id: "900", re: "500", text: first.written[0]?.text ?? "" })
    })
    expect((await retry.send(queued)).ok).toBe(true)
    expect(retry.written).toEqual([])
  })

  test("on a blocked, a finished and a waiting-on-them task alike", async () => {
    for (const root of [
      message({ id: "500", task: blocked("question", "Fix or rerun?") }),
      message({ id: "500", task: task("completed", { result: "merged" }) }),
      ask()
    ]) {
      const board = fake({ thread: { message: root, replies: [] } })
      expect(
        await board.send(Schema.decodeSync(SendAction)(note({ fromCompleted: root.task?.state === "completed" })))
      ).toEqual({
        ok: true,
        error: null
      })
      expect(board.written).toHaveLength(1)
    }
  })

  test("is refused when the lead wrote since they looked, and when it has no words", async () => {
    const answered: Thread = {
      ...working,
      replies: [...working.replies, lead("Told the worker to fix it.", "2026-12-03T09:30:00.000Z")]
    }
    const board = fake({ thread: answered })
    expect(await board.send(note({ seen: "2026-12-03T09:10:00.000Z" }))).toMatchObject({
      ok: false,
      error: { _tag: "ActionStale", message: "The lead wrote since you looked: read it first." }
    })
    expect(board.written).toEqual([])
    // Having seen the lead's reply, it goes.
    expect(await board.send(note({ seen: "2026-12-03T09:30:00.000Z" }))).toEqual({ ok: true, error: null })
    expect(validate(note({ action: { _tag: "NoteFromOwner", text: "  " } }))?.message).toBe(
      "Write what you want to say first."
    )
  })

  test("an answer still needs the task to wait on them", async () => {
    expect(await fake({ thread: working }).send(request())).toMatchObject({
      ok: false,
      error: { _tag: "ActionStale", message: "This no longer waits on you." }
    })
  })
})

describe("an ask with several questions (owner-question@2)", () => {
  const option = (name: string) => ({ name, happens: `${name} happens.`, cost: `${name} costs.` })
  const q = (question: string, names: ReadonlyArray<string>) => ({
    question,
    why: "It is yours.",
    options: names.map(option),
    recommend: { option: names[0] ?? "", because: "it is safest" },
    know: [],
    dontKnow: []
  })
  const data = {
    about: "The rollout: who first, and how long",
    questions: [q("Who gets it first?", ["Small ones", "All"]), q("How long a soak?", ["One week", "Two weeks"])]
  }
  const several = (createdAt = "2026-12-03T09:00:00.000Z") =>
    message({
      id: "501",
      revision: 1,
      text: `${Owner.block("owner-question", data, 2)}\n\nThe five: the smallest by volume.`,
      blocks: [{ schema: "owner-question", version: 2, data }],
      createdAt,
      by: { actor: `${owner}+recipes-lead`, principal: owner, profile: "recipes-lead" }
    })
  const askVersion: Question.AskVersion = {
    message: "501",
    revision: Option.some(1),
    editedAt: Option.none(),
    reasked: Option.none()
  }
  const decisions = (options: ReadonlyArray<string>, note: string | null = null) =>
    ActionText.Action.cases.Decisions.make({ options, note })
  const answer = (action: ReturnType<typeof decisions>) => ({ ...request(), askVersion, action })

  test("the lead's ask reads as its questions, titled by what they are about, the details on the first", () => {
    const asked = Option.getOrNull(Question.readAsked(several()))
    expect(asked?.about).toBe(data.about)
    expect(asked?.questions.map((one) => one.question)).toEqual(["Who gets it first?", "How long a soak?"])
    expect(asked?.questions.map((one) => one.details)).toEqual(["The five: the smallest by volume.", null])
    expect(Option.getOrNull(Question.readAsked(originalQuestion))).toMatchObject({
      about: null,
      questions: [{ question: "Which first?" }]
    })
  })

  test("the answer is one reply, a pick per question in order, and reads back", () => {
    const action = decisions(["Small ones", "One week"], "Start Monday.")
    const text = ActionText.format({ action, mention: "a+b" })
    expect(blocksIn(text)).toEqual([
      {
        schema: "owner-action",
        version: 1,
        data: Owner.OwnerAction.cases.decisions.make({ options: ["Small ones", "One week"], words: "Start Monday." })
      }
    ])
    expect(ActionText.of(stored(text))).toEqual(action)
    expect(validate(answer(decisions(["Small ones", "One\nweek"])))?.message).toBe("An option is one line.")
    expect(validate(answer(decisions([])))?.message).toBe("Pick an option.")
  })

  test("one pick for each question, each its own question's option, goes; anything else is refused", async () => {
    const thread = { message: ask(), replies: [several()] }
    const ok = fake({ thread })
    expect(await ok.send(answer(decisions(["Small ones", "One week"])))).toEqual({
      ok: true,
      error: null
    })
    expect(ok.written[0]?.text).toBe(
      ActionText.format({ action: decisions(["Small ones", "One week"]), mention: "local:user:dev+recipes-lead" })
    )

    const refused = async (action: SendAction["action"]) => {
      const board = fake({ thread })
      const result = await board.send(ActionText.Action.guards.Decisions(action) ? answer(action) : request({ action }))
      expect(board.written).toEqual([])
      return result
    }
    expect(await refused({ _tag: "Decision", option: "Small ones", note: null })).toMatchObject({
      error: { _tag: "ActionRejected", message: "This ask has 2 questions: pick one option for each." }
    })
    expect(await refused(decisions(["Small ones"]))).toMatchObject({ error: { _tag: "ActionStale" } })
    // An option of the first question in the second's place.
    expect(await refused(decisions(["Small ones", "All"]))).toMatchObject({
      error: { _tag: "ActionStale", message: "The lead's options have changed: read them again." }
    })
  })

  test("a queued answer cannot reach an edited ask even when the same options still fit", async () => {
    const edited = { ...several(), revision: 2, editedAt: "2026-12-03T09:01:00.000Z" }
    const board = fake({ thread: { message: ask(), replies: [edited] } })
    const action = decisions(["Small ones", "One week"])
    expect(Schema.decodeUnknownOption(SendAction)({ ...request(), action })).toEqual(Option.none())
    const queued = answer(action)
    expect(await board.send(queued)).toMatchObject({ error: { _tag: "ActionStale" } })
    expect(board.written).toEqual([])
    const current = { ...askVersion, revision: Option.some(2), editedAt: Option.fromNullOr(edited.editedAt) }
    expect(await board.send({ ...queued, askVersion: current })).toEqual({
      ok: true,
      error: null
    })
  })

  test("picks go however the thread changed, but words with them only to the thread they were written for", async () => {
    const reply = message({ id: "502", text: "Five kitchens.", createdAt: "2026-12-03T09:01:00.000Z", revision: 1 })
    const thread = { message: ask(), replies: [several(), reply] }
    const responseVersion = Today.responseVersion(thread, null)
    const edited = { ...reply, text: "Nine kitchens.", revision: 2, editedAt: "2026-12-03T09:02:00.000Z" }
    const board = fake({ thread: { ...thread, replies: [several(), edited] } })
    const picks = ["Small ones", "One week"]
    expect(await board.send({ ...answer(decisions(picks, "All five.")), responseVersion })).toMatchObject({
      error: { _tag: "ActionStale", message: "The thread changed. Review the latest ask before sending again." }
    })
    expect(await board.send({ ...answer(decisions(picks)), responseVersion })).toMatchObject({ ok: true })
  })

  test("the one answer settles the ask: it is their answer to it, and the next ask has none", () => {
    const answer = ownersReply(decisions(["All", "Two weeks"]), "2026-12-03T09:30:00.000Z")
    const thread = { message: ask(), replies: [several(), answer] }
    expect(Today.answerOf(thread, owner)?.action).toEqual(decisions(["All", "Two weeks"]))
    expect(Today.decisive(Today.answerOf(thread, owner))).toBe(true)
    const again = { ...thread, replies: [...thread.replies, several("2026-12-03T10:00:00.000Z")] }
    expect(Today.answerOf(again, owner)).toBeNull()
  })
})
