/**
 * The follower's Board side against a throwaway local Board: its writes as `github` (a PR thread's root made once by
 * its client ID, its pr-status block checked by the Board, upgraded in place; a hold lifted), and the open tasks it
 * reads (the worker of a held task, from its thread's events).
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { LeadBoard } from "@orchestration/agents/LeadBoard"
import { withdrawForComment } from "@orchestration/agents/LeadSteps"
import { Action, Board, BoardError, Domain, Owner, Pr, Wake } from "@orchestration/core"
import { BoardId } from "@orchestration/core/Ids"
import { board as makeBoardClient } from "@vercel/board"
import { DateTime, Effect, Layer, Option, Schema } from "effect"
import recorded from "../../../packages/core/test/fixtures/pr-batch.json"
import { fileBoard } from "../../../packages/core/test/LocalBoard.ts"
import * as Follower from "../src/Follower.ts"
import { listen } from "../src/Listener.ts"
import { Job } from "../src/Registry.ts"
import { fakeGitHub, memoryOf, open, syncAndRead } from "./FollowerFixtures.ts"

// Each test makes several round trips to the Board: seconds in all on a loaded machine.
setDefaultTimeout(30_000)

const local = await fileBoard()
const channel = "follow"
const key = "acme/demo#2"

const state = () => {
  const ref = Pr.parseRef(key)
  if (ref === undefined) throw new Error("cannot parse test PR")
  const read = Pr.batchOf(Schema.decodeSync(Pr.BatchAnswer)({ data: { p0: recorded.data.p2 } }), [ref]).reads[0]?.result
  if (!Pr.PullRead.guards.Read(read)) throw new Error("no PR in the fixture")
  const found = read.state
  return found
}
const text = (pr: Pr.PrState, changed: ReadonlyArray<string>) =>
  Pr.rootText(pr, Pr.status(pr, { changed, quiet: null, at: "2026-11-05T23:00:00.000Z" }))

const run = <A, E>(effect: Effect.Effect<A, E, Follower.FollowerBoard>) =>
  effect.pipe(Effect.provide(Follower.FollowerBoard.layerAs(Pr.profile)), Effect.runPromise)

describe("the follower's writes, as github", () => {
  test("a PR thread's root is made once and its pr-status block upgrades in place", async () => {
    // Production Boards already have v1. This fixture only needs its finite-number subset.
    const client = makeBoardClient()
    const current = await client.schema(Owner.id(Owner.names.status, Owner.statusVersion))
    await client.createSchema({ name: current.name, version: 1, schema: current.schema })
    const pr = state()
    const oldStatus = Pr.status(pr, { changed: ["following: open"], quiet: null, at: "2026-11-05T23:00:00.000Z" })
    const oldText = `${pr.key}: ${pr.title}\n${pr.url}\n\n${Owner.block(Owner.names.status, oldStatus)}`
    const first = await run(
      Effect.gen(function* () {
        const writes = yield* Follower.FollowerBoard
        return (yield* writes.root(key, oldText, { pr: key })).id
      })
    )
    const old = await local.exec(undefined, "read", first)
    expect(old.message.blocks).toEqual([expect.objectContaining({ schema: "pr-status", version: 1 })])
    const again = await run(
      Effect.gen(function* () {
        const writes = yield* Follower.FollowerBoard
        const { id, text: had } = yield* writes.root(key, text(pr, ["following: open"]), { pr: key })
        // The second call returns the root as it is: its text from the first.
        expect(had).toBe(oldText)
        yield* writes.edit(id, text({ ...state(), decision: "approved" }, ["approved by reviewer-a"]))
        yield* writes.reply(id, "approved by reviewer-a", "line-1")
        // The same line with the same client ID again (a rerun after a crash) is not posted twice.
        yield* writes.reply(id, "approved by reviewer-a", "line-1")
        return id
      })
    )
    expect(again).toBe(first)
    const thread = await local.exec(undefined, "read", first)
    expect(thread.message).toMatchObject({ channel: Pr.channel, labels: { pr: key }, by: { profile: "github" } })
    expect(thread.message.blocks).toEqual([
      expect.objectContaining({ schema: "pr-status", version: 2, data: expect.objectContaining({ word: "approved" }) })
    ])
    expect(thread.replies.map((reply: { text: string }) => reply.text)).toEqual(["approved by reviewer-a"])
    const roots = await local.exec(undefined, "read", Pr.channel)
    expect(JSON.stringify(roots).split("demo#2: Demo PR 2").length - 1).toBe(1)
  })

  test("the app reads a PR thread's status back by its key (Board.prStatuses)", async () => {
    const statuses = await Effect.gen(function* () {
      const board = yield* Board
      return yield* board.prStatuses([key, "acme/demo#404"])
    }).pipe(Effect.provide(Board.layerAs("app-reader")), Effect.runPromise)
    expect([...statuses.keys()]).toEqual([key])
    expect(statuses.get(key)).toMatchObject({ pr: key, word: "approved", changed: ["approved by reviewer-a"] })
  })

  test("the Board validates and returns a followed PR update", async () => {
    const root = await makeBoardClient().post(channel, "Sample follow")
    const update = Owner.PrLine.cases.Commented.make({
      by: "sample-owner",
      url: "https://github.com/acme/demo/pull/2#issuecomment-10",
      count: 1,
      pr: key,
      at: DateTime.makeUnsafe("2026-11-05T23:00:00Z")
    })
    const text = `${Owner.prLineBlock(update)}\n\nA new comment`
    await run(Effect.flatMap(Follower.FollowerBoard, (writes) => writes.reply(root.id, text, "pr-update-test")))
    const thread = await makeBoardClient().thread(root.id)
    expect(thread.replies[0]?.blocks).toEqual([
      { schema: "pr-line", version: 1, data: { ...update, at: "2026-11-05T23:00:00.000Z" } }
    ])
  })

  test("a merge told on a task wakes its lead while the task is open, and not once the lead has completed it", async () => {
    const lead = "follow-lead"
    const exec = (...args: Array<string>) => local.exec(lead, "tasks", ...args)
    const asLead = <A, E>(effect: Effect.Effect<A, E, Board>) =>
      effect.pipe(Effect.provide(Board.layerAs(lead)), Effect.runPromise)
    const me = await asLead(Effect.flatMap(Board, (board) => board.me))
    const woken = async (completed: boolean) => {
      const id = String((await exec("create", channel, "Land it", "--label", `wake=${lead}`)).task.id)
      const line = Pr.taskLine(me.principal, [lead], "demo#2", "merged into main as abcdef1")
      const told = `${Owner.prMergedBlock(Owner.PrMerged.make({ pr: key }))}\n\n${line}`
      const cursor = await asLead(Effect.flatMap(Board, (board) => board.head))
      await run(Effect.flatMap(Follower.FollowerBoard, (writes) => writes.reply(id, told, `merge-${id}`)))
      if (completed) {
        await exec("claim", id)
        await exec("complete", id, "Landed")
      }
      await local.exec(undefined, "reply", id, "What is next?")
      const end = await asLead(listen({ job: Job.cases.Lead.make({ channels: [channel] }), cursor }, lead))
      return end.log
    }
    expect(await woken(false)).toContain("WAKE mention")
    expect(await woken(true)).toContain("WAKE message.posted")
  })

  test("a status the schema refuses is not written", async () => {
    const bad = `${key}: x\n\n${Owner.block(Owner.names.status, { pr: key }, Owner.statusVersion)}`
    const result = await run(
      Effect.gen(function* () {
        const writes = yield* Follower.FollowerBoard
        return yield* writes.root("acme/demo#99", bad, { pr: "acme/demo#99" })
      }).pipe(Effect.result)
    )
    expect(result._tag).toBe("Failure")
  })
})

describe("the open tasks it follows", () => {
  test("a claimed task: its worker from the claim, and its lead", async () => {
    const id = String(
      (
        await local.exec(
          "follow-lead",
          "tasks",
          "create",
          channel,
          "Land it",
          "--label",
          `pr=${key}`,
          "--label",
          "wake=follow-lead"
        )
      ).task.id
    )
    await local.exec("follow-lead", "tasks", "create", channel, "Not a PR task")
    await local.exec("follow-worker", "tasks", "claim", id, "--lease", "10m")
    const views = await Effect.gen(function* () {
      const read = yield* Follower.openTasks(channel)
      return yield* read
    }).pipe(Effect.provide(Board.layerAs("follow-reader")), Effect.runPromise)
    expect(views).toEqual([
      expect.objectContaining({
        id,
        labels: expect.objectContaining({ pr: key }),
        state: "claimed",
        worker: Option.some("follow-worker"),
        lead: Option.some("follow-lead")
      })
    ])

    const completed = () => run(Effect.flatMap(Follower.FollowerBoard, (board) => board.completed(id)))
    expect(await completed()).toEqual(Option.none())
    await local.exec("follow-worker", "tasks", "complete", id)
    expect(Option.flatMap(await completed(), ({ lead }) => lead)).toEqual(Option.some("follow-lead"))
  })

  test("another worker claims the task between two reads: the second read names it", async () => {
    const id = String(
      (
        await local.exec(
          "follow-lead",
          "tasks",
          "create",
          channel,
          "Land it too",
          "--label",
          `pr=${key}`,
          "--label",
          "wake=follow-lead"
        )
      ).task.id
    )
    await local.exec("follow-worker", "tasks", "claim", id, "--lease", "10m")
    const workerOf = (read: Effect.Effect<ReadonlyArray<Follower.TaskView>, BoardError>) =>
      read.pipe(Effect.map((views) => views.find((view) => view.id === id)?.worker))
    const [first, second] = await Effect.gen(function* () {
      const read = yield* Follower.openTasks(channel)
      const first = yield* workerOf(read)
      yield* Effect.promise(async () => {
        await local.exec("follow-worker", "tasks", "block", id, "done", "--kind", "review")
        await local.exec("follow-lead", "tasks", "unblock", id)
        await local.exec("follow-worker-2", "tasks", "claim", id, "--lease", "10m")
      })
      return [first, yield* workerOf(read)]
    }).pipe(Effect.provide(Board.layerAs("follow-reader")), Effect.runPromise)
    expect([first, second]).toEqual([Option.some("follow-worker"), Option.some("follow-worker-2")])
  })
})

describe("returning the director's review from GitHub", () => {
  const lead = "sendback-lead"
  const project = "sendback"

  test("only the director's current comment withdraws the review and wakes its worker", async () => {
    const client = makeBoardClient().as(lead)
    const { task } = await client.tasks.create(project, {
      text: "Review the sample PR",
      labels: { pr: key, wake: lead }
    })
    await client.tasks.block(task.id, "The worker submitted", { kind: "review" })
    await client.reply(task.id, {
      text: Owner.block(Owner.names.review, { verdict: "The checks pass." }, Owner.reviewVersion)
    })
    await client.label(task.id, { set: { ask: "owner" } })
    const marked = (id: string, by: string, body: string, createdAt: string) => ({
      id,
      author: { login: by },
      body,
      createdAt,
      url: `https://github.com/acme/demo/pull/2#issuecomment-${id}`
    })
    const now = new Date(Date.now() + 1000).toISOString()
    const agent = marked("agent", "agent-bot", Pr.agentReply("Fixed."), now)
    const other = marked("other", "sample-reviewer", "Check the labels", now)
    const old = marked("old", "agent-bot", "Before this review", "2020-01-01T00:00:00Z")
    const comment = marked("owner", "agent-bot", "Please shorten this label", now)
    const github = fakeGitHub()
    github.nodes.set(key, open())

    await Effect.gen(function* () {
      const tasks = yield* Follower.openTasks(project)
      const follower = yield* Follower.make({ log: () => {}, state: memoryOf() })
      const active = yield* tasks
      yield* syncAndRead(follower, active)
      github.nodes.set(key, { ...open(), comments: { nodes: [old, agent, other] } })
      yield* follower.poll
      const untouched = yield* Effect.promise(() => client.thread(task.id))
      expect(untouched.message.labels.ask).toBe("owner")
      expect(untouched.message.task?.state).toBe("blocked")
      expect(untouched.replies.map(({ text }) => text).join("\n")).not.toContain("Fixed.")

      github.nodes.set(key, { ...open(), comments: { nodes: [old, agent, other, comment] } })
      yield* follower.poll
      yield* follower.poll
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(github.layer, Follower.FollowerBoard.layerAs(Pr.profile), Board.layerAs(Pr.profile))
      ),
      Effect.runPromise
    )

    const thread = await client.thread(task.id)
    expect(thread.message.labels.ask).toBeUndefined()
    expect(thread.message.task?.state).toBe("ready")
    const closures = thread.replies.filter(({ blocks }) => blocks?.some(({ schema }) => schema === Owner.names.closure))
    expect(closures).toHaveLength(1)
    const [closure] = closures
    if (closure === undefined) throw new Error("Expected the withdrawal reply")
    expect(closure.text).toContain(comment.url)
    expect(closure.by.profile).toBe(lead)
    const { events } = await client.poll({ re: task.id, last: 100 })
    const wakeEvents = Schema.decodeUnknownSync(Schema.Array(Domain.WakeEvent))(events)
    const unblocks = wakeEvents.filter(({ type }) => type === "task.unblocked")
    expect(unblocks).toHaveLength(1)
    for (const event of unblocks) {
      expect(Wake.workerHears(event, "sendback-worker", Option.none())).toBe(true)
      expect(Wake.sentBack(wakeEvents, event, lead)).toContain(closure.id)
    }
  })

  const openReview = async (kind: "review" | "decision" = "review") => {
    const client = makeBoardClient().as(lead)
    const { task } = await client.tasks.create(project, {
      text: "Review another sample PR",
      labels: { pr: key, wake: lead, ask: "owner" }
    })
    await client.tasks.block(task.id, "Submitted for review", { kind })
    return { client, id: Schema.decodeSync(BoardId)(task.id) }
  }

  const ownerComment = (pr = key) =>
    Owner.PrLine.cases.Commented.make({
      by: "agent-bot",
      pr,
      at: DateTime.makeUnsafe(Date.now() + 1000),
      url: "https://github.com/acme/demo/pull/2#issuecomment-42",
      count: 1
    })

  const sendBack = (id: BoardId, comment: typeof Owner.PrLine.cases.Commented.Type, service: LeadBoard["Service"]) =>
    withdrawForComment(id, comment).pipe(
      Effect.provide(Board.layerAs(lead)),
      Effect.provideService(LeadBoard, service),
      Effect.result,
      Effect.runPromise
    )

  test("retries after clearing the ask and sends back the same review once", async () => {
    const { client, id } = await openReview()
    const comment = ownerComment()
    const writes = LeadBoard.make(() => client, lead)
    const failure = await sendBack(id, comment, {
      ...writes,
      unblock: () => Effect.fail(new BoardError({ operation: "unblock", message: "sample lost connection" }))
    })
    expect(failure).toMatchObject({ failure: { message: expect.stringContaining("sample lost connection") } })
    const interrupted = await client.thread(id)
    expect(interrupted.message.labels.ask).toBeUndefined()
    expect(interrupted.message.task?.state).toBe("blocked")
    await sendBack(id, comment, writes)
    const finished = await client.thread(id)
    expect(finished.message.task?.state).toBe("ready")
    expect(finished.replies).toHaveLength(1)
  })

  test.each(["answered review", "decision", "unrelated PR"])("keeps the hold for %s", async (which) => {
    const { client, id } = await openReview(which === "decision" ? "decision" : "review")
    if (which === "answered review") {
      const accepted = Action.Action.cases.Accept.make({ option: null, note: null })
      await makeBoardClient()
        .as(null)
        .reply(id, { text: Action.format({ action: accepted, mention: null }) })
    }
    const before = await client.thread(id)
    const pr = which === "unrelated PR" ? "acme/other#3" : key
    await sendBack(
      id,
      ownerComment(pr),
      LeadBoard.make(() => client, lead)
    )
    const after = await client.thread(id)
    expect(after.message.task?.state).toBe("blocked")
    expect(after.message.labels.ask).toBe("owner")
    expect(after.replies).toEqual(before.replies)
  })

  test.each(["inline comment", "review body"])("The director's %s returns the review", async (kind) => {
    const { client, id } = await openReview()
    const github = fakeGitHub()
    github.nodes.set(key, open())
    const url = "https://github.com/acme/demo/pull/2#discussion_r42"
    const body = "Please shorten this label"
    const review = {
      id: "R42",
      author: { login: "agent-bot" },
      state: "COMMENTED",
      submittedAt: new Date(Date.now() + 1000).toISOString(),
      url,
      body: kind === "review body" ? body : "",
      comments: { nodes: kind === "inline comment" ? [{ id: "I42", url, body, path: "sample.ts" }] : [] }
    }
    await Effect.gen(function* () {
      const read = yield* Follower.openTasks(project)
      const tasks = read.pipe(Effect.map((tasks) => tasks.filter((task) => task.id === id)))
      const follower = yield* Follower.make({ log: () => {}, state: memoryOf() })
      const active = yield* tasks
      yield* syncAndRead(follower, active)
      github.nodes.set(key, { ...open(), newest: { nodes: [review] } })
      yield* follower.poll
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(github.layer, Follower.FollowerBoard.layerAs(Pr.profile), Board.layerAs(Pr.profile))
      ),
      Effect.runPromise
    )
    const thread = await client.thread(id)
    expect(thread.message.task?.state).toBe("ready")
    expect(thread.message.labels.ask).toBeUndefined()
    expect(thread.replies.at(-1)?.text).toContain(url)
  })
})
