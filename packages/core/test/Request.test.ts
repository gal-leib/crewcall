import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { Action } from "../src/Action.ts"
import type { Message, Thread } from "../src/Domain.ts"
import * as Owner from "../src/Owner.ts"
import { partCounts, requestOf, requestRef, withRequests, work } from "../src/Pages.ts"
import { rootText } from "../src/TaskText.ts"
import * as Today from "../src/Today.ts"
import { askText, blocked, message, openAsk, ownersReply, stored, task, thread, withReplies } from "./fixtures.ts"

const owner = "local:user:dev"
const now = "2026-12-03T12:00:00.000Z"
const at = (hour: number) => `2026-12-03T${String(hour).padStart(2, "0")}:00:00.000Z`
const A = Action.cases
const lead = (text: string, hour: number, id = `r${hour}`): Message =>
  message({ ...stored(text), createdAt: at(hour), id })
const words = (text: string, hour = 1) => ownersReply(A.NoteFromOwner.make({ text }), at(hour))

const root = (replies: ReadonlyArray<Message> = []): Thread => ({
  message: { ...words("Learn from big nurseries. Orders matter most."), id: "10", labels: { wake: "recipes-lead" } },
  replies
})
const worked = (id: string, state: Parameters<typeof task>[0], more: Parameters<typeof task>[1] = {}) =>
  withReplies(thread({ id, text: `Task: ${id}`, labels: { pane: "block:1", part: "10" }, task: task(state, more) }), [])
const known = (parts: ReadonlyArray<Thread>) => ({
  now,
  owner,
  times: new Map(
    parts.map(({ message }) => [
      message.id,
      { waitingSince: null, completedAt: message.task?.state === "completed" ? at(5) : null }
    ])
  ),
  statuses: new Map(),
  parks: new Map()
})
const read = (request: Thread, parts: ReadonlyArray<Thread>) => requestOf(request, parts, known(parts))
const listed = (request: ReturnType<typeof read>) =>
  request.work.map(({ kind, items }) => [kind, ...items.map(({ id }) => id)])

describe("a request's page", () => {
  test("a note is titled by its first sentence, with the rest under it; a task as before", () => {
    expect(rootText(words("Learn from big nurseries. Orders matter most.\n\nAnd labels."), owner)).toEqual({
      title: "Learn from big nurseries.",
      brief: "Orders matter most.\n\nAnd labels."
    })
    expect(rootText(words("Any news?"), owner)).toEqual({ title: "Any news?", brief: "" })
    expect(rootText(message({ text: "Task: build it\nWith care." }), owner)).toMatchObject({ title: "Build it" })
  })

  test("its work has the most pressing first and what is done last; a failed part stays, a canceled one goes", () => {
    const done = worked("11", "completed", { result: "It works." })
    const review = withReplies(
      thread({ id: "13", labels: { pane: "block:2" }, task: blocked("review", "check it") }),
      []
    )
    const later = withReplies(thread({ id: "15", labels: { later: "1", part: "10" }, task: task("ready") }), [])
    const parts = [done, review, worked("12", "claimed"), later, worked("16", "canceled")]
    expect(listed(read(root(), parts))).toEqual([
      ["working", "12"],
      ["review", "13"],
      ["upNext", "15"],
      ["done", "11"]
    ])
    expect(listed(read(root(), [worked("12", "failed")]))).toEqual([["working", "12"]])
    // Its completion is no longer among the events read.
    const unknown = { now, owner, times: new Map(), statuses: new Map(), parks: new Map() }
    expect(listed(requestOf(root(), [done], unknown))).toEqual([["done", "11"]])
  })

  test("a part asked about before its work starts stays among the work once the lead took the answer", () => {
    const part = thread({ id: "11", text: "Task: 11", labels: { part: "10" }, task: task("ready") })
    const ask = lead(askText("Which weekend?", ["April", "May"]), 6)
    const answer = ownersReply(A.Decision.make({ option: "April", note: null }), at(7))
    const request = read(root(), [withReplies(part, [ask, answer, lead("Noted.", 8)])])
    expect(listed(request)).toEqual([["notStarted", "11"]])
  })

  test("a task that only holds the words is no work; one with a worker is", () => {
    const holds = withReplies(thread({ id: "10", task: task("ready") }), [])
    expect(listed(read(holds, [worked("11", "completed")]))).toEqual([["done", "11"]])
    const works = withReplies(thread({ id: "10", labels: { pane: "block:1" }, task: task("claimed") }), [])
    expect(listed(read(works, [worked("11", "completed")]))).toEqual([
      ["working", "10"],
      ["done", "11"]
    ])
  })

  test("an ask is open until they answer; then it waits for the lead, and is a decision once that took it", () => {
    const asked = openAsk("14", "Which weekend?")
    const ask = lead(askText("Which weekend?", ["April", "May"]), 6)
    const open = read(root(), [withReplies(asked, [ask])])
    expect(open.asks.map(({ id, body }) => [id, Today.questionsIn(body)[0]?.question])).toEqual([
      ["14", "Which weekend?"]
    ])
    expect(open.decided).toEqual([])
    expect(open.work).toEqual([])
    const answer = ownersReply(A.Decision.make({ option: "April", note: null }), at(7))
    const answered = read(root(), [withReplies(asked, [ask, answer])])
    expect(answered.asks).toEqual([])
    expect(listed(answered)).toEqual([["review", "14"]])
    const taken = withReplies(thread({ id: "14", task: task("completed") }), [ask, answer])
    expect(read(root(), [taken]).work).toEqual([])
  })

  test("their decisions, newest first: in the app or at the terminal; not what they only sent back", () => {
    const done = openAsk("14", "x")
    const part = withReplies(done, [
      lead(askText("Which weekend?", ["April", "May"]), 2),
      ownersReply(A.QuestionFirst.make({ text: "Is it cold?" }), at(3)),
      ownersReply(A.Decision.make({ option: "April", note: "Early." }), at(4)),
      lead(askText("Which hours?", ["Morning", "All day"]), 5),
      lead(Today.closureReply({ kind: "terminal", words: "all day" }, "Noted."), 6),
      lead(askText("A second one?", ["Yes", "No"]), 7),
      lead(Today.closureReply({ kind: "withdrawn", why: "Too early." }), 8)
    ])
    const sentBack = withReplies(thread({ id: "15", task: blocked("review", "check") }), [
      ownersReply(A.SendBack.make({ text: "Bigger." }), at(12))
    ])
    expect(read(root(), [part, sentBack]).decided.map(({ task, asked, action }) => [task, asked, action])).toEqual([
      ["14", "Which hours?", A.DecisionInWords.make({ text: "all day" })],
      ["14", "Which weekend?", A.Decision.make({ option: "April", note: "Early." })]
    ])
  })

  test("an ask has one entry, its last answer: a correction at the terminal takes the place of the first", () => {
    const asked = withReplies(openAsk("14", "x"), [
      lead(askText("April?", ["Yes", "No"]), 2),
      ownersReply(A.Decision.make({ option: "Yes", note: null }), at(3)),
      lead(Today.closureReply({ kind: "terminal", words: "No, use May instead" }, "Noted."), 4)
    ])
    expect(read(root(), [asked]).decided).toMatchObject([
      { asked: "April?", action: A.DecisionInWords.make({ text: "No, use May instead" }) }
    ])
  })

  test("answers to different asks stay apart, an earlier lead's too", () => {
    const by = { actor: "local:user:dev+earlier-lead", principal: owner, profile: "earlier-lead" }
    const answer = (option: string, hour: number) => ownersReply(A.Decision.make({ option, note: null }), at(hour))
    const part = withReplies(openAsk("14", "The sale"), [
      { ...lead(askText("April?", ["Yes", "No"]), 2), by },
      answer("Yes", 3),
      { ...lead(askText("Outside?", ["Yes", "No"]), 4), by },
      answer("No", 5)
    ])
    expect(read(root(), [part]).decided.map(({ asked }) => asked)).toEqual(["Outside?", "April?"])
    const unread = withReplies(openAsk("15", "By hand"), [answer("One", 3), answer("Two", 5)])
    expect(read(root(), [unread]).decided).toHaveLength(2)
  })

  test("a worker's ask or closure is never the director's decision", () => {
    const by = { actor: "local:user:dev+import-worker", principal: owner, profile: "import-worker" }
    const closure = lead(Today.closureReply({ kind: "terminal", words: "Use May instead." }, "Noted."), 2)
    expect(read(root(), [withReplies(openAsk("14", "The sale"), [closure])]).decided).toHaveLength(1)
    expect(read(root(), [withReplies(openAsk("14", "The sale"), [{ ...closure, by }])]).decided).toEqual([])
    const example = { ...lead(askText("June?", ["Yes", "No"]), 3), by }
    const answered = withReplies(openAsk("15", "The sale"), [
      lead(askText("April?", ["Yes", "No"]), 2),
      example,
      ownersReply(A.Decision.make({ option: "Yes", note: null }), at(4))
    ])
    expect(read(root(), [answered]).decided.map(({ asked }) => asked)).toEqual(["April?"])
  })

  test("an ask with several questions keeps each, for its picks", () => {
    const question = (question: string) => ({
      question,
      why: "It is yours.",
      options: ["Yes", "No"].map((name) => ({ name, happens: "It does.", cost: "Time." })),
      recommend: { option: "Yes", because: "it is safest" },
      know: [],
      dontKnow: []
    })
    const several = Owner.block(
      Owner.names.question,
      { about: "The sale", questions: [question("Cake?"), question("Tea?")] },
      Owner.questionsVersion
    )
    const asked = withReplies(openAsk("14", "x"), [
      lead(several, 2),
      ownersReply(A.Decisions.make({ options: ["Yes", "No"], note: null }), at(3))
    ])
    expect(read(root(), [asked]).decided).toMatchObject([
      { asked: "The sale", questions: ["Cake?", "Tea?"], action: { options: ["Yes", "No"] } }
    ])
  })

  test("each file once, the last of its name in a task", () => {
    const file = (id: string, name: string) => ({ id, name, type: "text/html", size: 10 })
    const post = (hour: number, ...attachments: ReadonlyArray<ReturnType<typeof file>>) => ({
      ...lead("Report.", hour),
      attachments
    })
    const request = read(root(), [
      { ...worked("11", "claimed"), replies: [post(4, file("a", "plan.html")), post(5, file("b", "plan.html"))] },
      { ...worked("12", "claimed"), replies: [post(3, file("c", "plan.html"))] }
    ])
    expect(request.files.map(({ task, file }) => [task, file.id])).toEqual([
      ["11", "b"],
      ["12", "c"]
    ])
  })
})

describe("a request as one line", () => {
  const summary = ({ message, replies }: Thread) => ({ message, replies: replies.length, last: replies.at(-1) ?? null })
  const alone = withReplies(thread({ id: "20", labels: { pane: "block:9" }, task: task("claimed") }), [])
  const claimed = (id: string, hour: number) => ({ ...worked(id, "claimed"), replies: [lead("Going.", hour)] })
  const failed = { ...worked("13", "failed"), replies: [lead("It broke.", 7)] }
  const done = worked("11", "completed")
  const asked = withReplies(openAsk("14", "Which weekend?", { ask: "owner", part: "10" }), [
    lead(askText("Which weekend?", ["April", "May"]), 6)
  ])
  const later = withReplies(thread({ id: "15", labels: { later: "1", part: "10" }, task: task("ready") }), [])

  test("it counts what its page counts", () => {
    expect(partCounts(read(root(), [done, claimed("12", 6), failed, asked]))).toEqual({
      asks: 1,
      states: ["failed", "working", "done"]
    })
  })

  // Today and the project page as they list these parts beside a task without a request.
  const lists = (parts: ReadonlyArray<Thread>) => {
    const threads = [alone, ...parts]
    const { times } = known(threads)
    const settled = threads.filter(({ message }) => message.task?.state === "completed").map(summary)
    const open = threads.filter(({ message }) => message.task?.state !== "completed").map(summary)
    const line = { ...requestRef(root().message, owner), parts: partCounts(read(root(), parts)) }
    const requests = new Map(["10", ...parts.map(({ message }) => message.id)].map((id) => [id, line]))
    const today = Today.make({ now, open, settled, notes: [], owner, times, requests })
    return {
      assigned: today.assigned.map(({ id }) => id),
      completed: today.completed.map(({ id }) => id),
      asks: today.asks.map(({ id, request }) => [id, Option.getOrNull(request)?.title]),
      project: withRequests(work(threads.map(summary), now, times, at(0)), requests).map(({ kind, items }) => [
        kind,
        ...items.map(({ id }) => id)
      ])
    }
  }

  test("it stands where its open parts stood; what finished or failed and each question stay as they are", () => {
    expect(lists([done, claimed("12", 6), claimed("16", 8), later, failed, asked])).toEqual({
      assigned: ["20", "10"],
      completed: ["11"],
      asks: [["14", "Learn from big nurseries."]],
      project: [
        ["working", "10", "13", "20"],
        ["done", "11"]
      ]
    })
  })

  test("a part that repeats keeps its own row", () => {
    const weekly = withReplies(thread({ id: "18", labels: { repeat: "monday", part: "10" }, task: task("ready") }), [])
    expect(lists([done, later, weekly]).project).toEqual([
      ["working", "20"],
      ["ongoing", "18"],
      ["done", "11"],
      ["upNext", "10"]
    ])
  })

  test("with no worker on it, it is not among what is assigned; its row is where the most pressing part was", () => {
    expect(lists([done, later])).toMatchObject({
      assigned: ["20"],
      project: [
        ["working", "20"],
        ["done", "11"],
        ["upNext", "10"]
      ]
    })
  })

  test("it tells what the newest of its workers with something to say does, else the director's answer first", () => {
    const by = { actor: "local:user:dev+sample-worker", principal: "local:user:dev", profile: "sample-worker" }
    const part = (id: string, hour: number, text: string) => ({
      ...worked(id, "claimed", { claim: { actor: by.actor } }),
      replies: [{ ...lead(text, hour), by }]
    })
    const shown = (...threads: ReadonlyArray<Thread>) => {
      const line = { ...requestRef(root().message, owner), parts: partCounts(read(root(), threads)) }
      const requests = new Map(threads.map(({ message }) => [message.id, line]))
      return Today.make({ now, open: threads.map(summary), notes: [], owner, threads, requests }).assigned
    }
    // The part claimed last has a newer thread, and its worker has said nothing.
    const silent = {
      ...worked("17", "claimed", { claim: { actor: "local:user:dev+quiet-worker" } }),
      replies: [lead("Go.", 8)]
    }
    const parts = [part("12", 6, "- [ ] Newer"), part("16", 5, "- [ ] Older"), silent]
    expect(shown(...parts)).toMatchObject([{ id: "10", at: at(6), worker: Option.some("sample-worker") }])
    // A list ticked to its end says nothing of what goes on.
    const ended = part("18", 9, "- [x] Newest")
    expect(shown(...parts, ended)).toMatchObject([{ id: "10", at: at(6) }])
    expect(shown(silent)).toMatchObject([{ id: "10", worker: Option.some("quiet-worker"), steps: Option.none() }])
    // An answer of the director's stays on it until the lead acts, whatever a worker writes since.
    const answer = A.Decision.make({ option: "April", note: null })
    const answered = { ...asked, replies: [...asked.replies, ownersReply(answer, at(7))] }
    expect(shown(...parts, answered)).toMatchObject([{ id: "10", answer: Option.some(answer) }])
  })

  test("a task without a request keeps its place and its words", () => {
    const groups = work([summary(alone)], now)
    expect(withRequests(groups, new Map())).toEqual(groups)
  })
})
