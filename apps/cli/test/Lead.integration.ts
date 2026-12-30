/**
 * The lead's steps against a throwaway local Board: each writes every part as the lead's profile, refuses what
 * would leave the Board wrong before writing anything, and writes nothing twice when run again.
 *
 * One Board for the file, a channel and lead of its own for each test; the steps, lead.sh's `program` and the board
 * CLI all run in this process. A process each (bun ~1 s, node ~1 s) put every test near its 5 s timeout on a loaded machine.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { ReleaseClaim } from "@orchestration/agents/Claims"
import { LeadBoard } from "@orchestration/agents/LeadBoard"
import * as Lead from "@orchestration/agents/LeadSteps"
import { Action, Board, BoardError, Domain, Owner, Today } from "@orchestration/core"
import { BoardId, Channel, Profile } from "@orchestration/core/Ids"
import { type Board as BoardClient, board as makeBoardClient } from "@vercel/board"
import { Effect, Exit, Layer, Option } from "effect"
import { launchDatabase, launchRow } from "../../../packages/core/test/LaunchRows.ts"
import { fileBoard, owner, ownerEnv, tempDir, until } from "../../../packages/core/test/LocalBoard.ts"
import { git } from "../../../packages/core/test/RepoTestDir.ts"
import { runCli, runStep } from "./LeadCli.ts"
import { migrate, registryIn, WAKE } from "./WakeFiles.ts"

/** For a test that starts wake.ts: a real bun process, which a loaded machine can take seconds to start. */
const LISTENER = 30_000

const board = await fileBoard()
let dir: string
let tests = 0
let channel = ""
let profile = ""

beforeEach(async () => {
  tests += 1
  channel = `proj${tests}`
  profile = `${channel}-lead`
  dir = tempDir("lead-")
  await migrate(database())
})

afterEach(async () => {
  // A listener left running (a test that failed before it woke), stopped as wake.sh --stop does.
  await reg(profile).cancel()
  Fs.rmSync(dir, { recursive: true, force: true })
})

/** The state database the lead's listeners register in. */
const database = () => Path.join(dir, "state.db")
/** A profile's wake registry in this test's database. */
const reg = (who: string) => registryIn(database())(who)

// The lead's environment, as lead.sh reads it.
const leadEnv = (env: Record<string, string>) => ({
  BOARD_PROFILE: profile,
  BOARD_URL: board.url,
  ORCH_DB: database(),
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? "",
  ...env
})

const run = (args: ReadonlyArray<string>, env: Record<string, string> = {}) => runCli(args, leadEnv(env))

type StepOptions = { readonly configHome?: string; readonly services?: Parameters<typeof runStep>[2] }
const step = <E>(effect: Parameters<typeof runStep<E>>[0], { services, ...options }: StepOptions = {}) =>
  runStep(effect, { profile, database: database(), ...options }, services)
const ask = (id: string, data: (typeof Lead.AskInput.Type)["data"], details?: string) =>
  step(Lead.ask({ channel, task: BoardId.make(id), data, ...(details === undefined ? {} : { details }) }))
const decide = (decision: string, data: (typeof Lead.AskInput.Type)["data"], part_of: BoardId | "none" = "none") =>
  step(Lead.ask({ channel, decision, part_of, data }))
const answered = (
  id: string,
  did: string,
  more: Partial<Pick<typeof Lead.AnsweredInput.Type, "answer" | "complete">> = {}
) => step(Lead.answered({ task: BoardId.make(id), did, ...more }))
const withdraw = (id: string, why: string, more: Partial<Pick<typeof Lead.WithdrawInput.Type, "unblock">> = {}) =>
  step(Lead.withdraw({ task: BoardId.make(id), why, ...more }))
const accept = (id: string, result: string, options?: StepOptions) =>
  step(Lead.accept({ task: BoardId.make(id), result }), options)

const file = (name: string, content: unknown) => {
  const path = Path.join(dir, name)
  Fs.writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content))
  return path
}

const recordWorker = async (id: string, worker = "proj-worker") => {
  const state = await launchDatabase(database())
  const launch = launchRow({
    channel: Channel.make(channel),
    profile: Profile.make(worker),
    task: BoardId.make(id),
    env: { BOARD_URL: board.url }
  })
  await state.run((launches) => launches.open(launch))
  await board.exec(profile, "label", id, `pane=${launch.block}`)
}

const question = {
  question: "Ship the redesign now?",
  why: "It changes what customers see.",
  options: [
    { name: "Ship now", happens: "Customers see it today.", cost: "No soak time." },
    { name: "Wait a week", happens: "It soaks on staging.", cost: "A week later." }
  ],
  recommend: { option: "Wait a week", because: "Staging found two bugs last time." },
  know: [],
  dontKnow: []
}

const note = (next = "Watch staging."): Owner.Note => ({ direction: "Ship it once it soaks.", stuck: [], next })

const read = (id: string) => board.exec(undefined, "read", id)
const replies = async (id: string) =>
  (await read(id)).replies as Array<{ text: string; by: { profile: string | null } }>
const task = async (text = "Ship the redesign") =>
  String((await board.exec(profile, "tasks", "create", channel, text, "--label", `wake=${profile}`)).task.id)
/** The director's reply as the app writes it, on task `id`. */
const ownerSays = (id: string, action: Action.Action) =>
  board.exec(undefined, "reply", id, Action.format({ action, mention: Domain.actorOf(owner, profile) }))
const said = (result: { out: string; err: string }) => result.out + result.err
/** The task `ask` asked on, from its line. */
const askedId = (result: { out: string }) => /asked on #(\d+)/.exec(result.out)?.[1] ?? ""
/** Waits for `lead`'s listener to be up: registered, so its signal handlers are set. */
const listening = (lead: string) => until(`${lead} has a listener`, () => reg(lead).listening())
/** A worker claims the task and submits it for review. */
const claimAndSubmit = async (id: string) => {
  await board.exec("proj-worker", "tasks", "claim", id, "--lease", "5m")
  await board.exec("proj-worker", "tasks", "block", id, "Check the PR", "--kind", "review")
}
const revision = async (id: string) => String((await read(id)).message.revision)

describe("ask", () => {
  test("replies with the block, labels ask=owner and holds it for the decision; again, writes nothing new", async () => {
    const id = await task()
    const first = await ask(id, question, "Staging: https://example.test")
    expect(first.code).toBe(0)
    expect(first.out).toContain("labelled ask=owner, held for the decision")
    const thread = await read(id)
    expect(thread.message.labels.ask).toBe("owner")
    expect(thread.message.task.state).toBe("blocked")
    expect(thread.message.task.blocked).toEqual({ kind: "decision", reason: question.question })
    expect(thread.replies).toHaveLength(1)
    expect(thread.replies[0].by.profile).toBe(profile)
    expect(thread.replies[0].blocks[0]).toMatchObject({ schema: "owner-question", version: 1 })
    expect(thread.replies[0].text).toContain("Staging: https://example.test")

    const again = await ask(id, question, "Staging: https://example.test")
    expect(again.code).toBe(0)
    expect(await replies(id)).toHaveLength(1)
  })

  test("a worker's own question keeps the worker's hold", async () => {
    const id = await task()
    await board.exec("proj-worker", "tasks", "claim", id, "--lease", "5m")
    await board.exec("proj-worker", "tasks", "block", id, "Which API?", "--kind", "question")
    const result = await ask(id, question)
    expect(result.code).toBe(0)
    expect(result.out).toContain("kept its hold (question: Which API?)")
    const { message } = await read(id)
    expect(message.task.blocked).toMatchObject({ kind: "question", reason: "Which API?" })
    expect(message.labels.ask).toBe("owner")
  })

  test("a claimed task is refused: only its claim can hold it", async () => {
    const id = await task()
    await board.exec("proj-worker", "tasks", "claim", id, "--lease", "5m")
    const result = await ask(id, question)
    expect(result.code).toBe(1)
    expect(said(result)).toContain("claimed by")
    expect(await replies(id)).toEqual([])
  })

  test("a decision creates the decision's task in the lead's channel, then asks on it", async () => {
    const result = await decide("Decide: ship the redesign", question)
    expect(result.code).toBe(0)
    const id = askedId(result)
    const thread = await read(id)
    expect(thread.message.channel).toBe(channel)
    expect(thread.message.labels).toMatchObject({ ask: "owner", wake: profile })
    expect(thread.message.task.state).toBe("blocked")
    expect((await decide("Decide: ship the redesign", question)).out).toContain(`#${id}`)
  })

  test("a decision that serves a request carries its ID, also when it names another part of it", async () => {
    const request = await decide("Decide: the plant sale", question)
    const part = await decide("Decide: the sale's weekend", question, BoardId.make(askedId(request)))
    const next = await decide("Decide: the sale's hours", question, BoardId.make(askedId(part)))
    expect((await read(askedId(request))).message.labels).not.toHaveProperty("part")
    for (const made of [part, next])
      expect((await read(askedId(made))).message.labels).toMatchObject({ part: askedId(request) })
    // The same words for another request are another decision; for the same one, the same.
    const other = await decide("Decide: the bake sale", question)
    const same = await decide("Decide: the sale's hours", question, BoardId.make(askedId(other)))
    expect(askedId(same)).not.toBe(askedId(next))
    expect((await read(askedId(next))).message.labels).toMatchObject({ part: askedId(request) })
    expect(askedId(await decide("Decide: the sale's hours", question, BoardId.make(askedId(request))))).toBe(
      askedId(next)
    )
  })

  test("a decision after the same decision was completed makes a new task", async () => {
    const first = await decide("Decide: ship the redesign", question)
    const old = askedId(first)
    expect((await answered(old, "Done.", { answer: "ship now", complete: "Ship now" })).code).toBe(0)
    const again = await decide("Decide: ship the redesign", { ...question, why: "Again." })
    expect(again.code).toBe(0)
    const id = askedId(again)
    expect(id).not.toBe(old)
    expect((await read(id)).message.task.state).toBe("blocked")
  })
})

/** The same Board reads the app gives its Today projection. */
const today = (id: string) =>
  Effect.gen(function* () {
    const board = yield* Board
    const me = yield* board.me
    const open = yield* board.tasks({ channel, state: "open" })
    const thread = yield* board.thread(id)
    const settled = yield* board.tasks({ channel, state: "completed" })
    return Today.make({
      now: new Date().toISOString(),
      open,
      settled,
      notes: [],
      threads: [thread],
      owner: me.principal
    })
  }).pipe(Effect.provide(Board.layerAs(profile)), Effect.runPromise)

describe("asks on Today", () => {
  test("related questions (owner-question@2) go as one ask: one block, the task held with what they are about", async () => {
    const id = await task()
    const soak = {
      ...question,
      question: "How long does it soak?",
      options: [
        { name: "One week", happens: "It ships a week later.", cost: "One cycle seen." },
        { name: "Two weeks", happens: "It ships two weeks later.", cost: "A week more." }
      ],
      recommend: { option: "One week", because: "One cycle is enough." }
    }
    const result = await ask(id, { about: "The redesign: when, and how long", questions: [question, soak] })
    expect(result.code).toBe(0)
    expect(result.out).toContain("with owner-question@2")
    const thread = await read(id)
    expect(thread.replies).toHaveLength(1)
    expect(thread.replies[0].blocks).toMatchObject([{ schema: "owner-question", version: 2 }])
    expect(thread.message.task.blocked).toEqual({ kind: "decision", reason: "The redesign: when, and how long" })

    const card = (await today(id)).asks.find((ask) => ask.id === id)
    if (!card) throw new Error("missing decision card")
    const structured = Option.getOrThrow(Today.askedIn(card.body))
    expect(structured.questions.map((q) => q.options.map((o) => o.name))).toEqual(
      [question, soak].map((q) => q.options.map((o) => o.name))
    )
  })

  test("The director's answer leaves the ask list, and the lead's reply settles it", async () => {
    const id = await task()
    expect((await ask(id, question)).code).toBe(0)
    const action = Action.Action.cases.Decision.make({ option: "Wait a week", note: null })
    await ownerSays(id, action)
    const pending = await today(id)
    expect(pending.asks).toEqual([])
    expect(pending.pending).toMatchObject([{ id, action }])
    expect((await answered(id, "Waiting a week.")).code).toBe(0)
    expect((await today(id)).pending).toEqual([])
  })

  test("Today settles the director's accepted review when the lead takes it", async () => {
    const id = await task()
    await board.exec("proj-worker", "tasks", "claim", id, "--lease", "5m")
    await board.exec("proj-worker", "tasks", "block", id, "Review the result", "--kind", "review")
    const verdict = { verdict: "The checks passed.", accept: { happens: "Ships today.", cost: "One release." } }
    expect((await ask(id, verdict)).code).toBe(0)
    const action = Action.Action.cases.Accept.make({ option: null, note: null })
    await ownerSays(id, action)
    expect((await today(id)).pending).toMatchObject([{ id, action }])
    expect((await answered(id, "Shipping.", { complete: "Shipped." })).code).toBe(0)
    const after = await today(id)
    expect(after.pending).toEqual([])
    expect(after.completed).toContainEqual(expect.objectContaining({ id, result: Option.some("Shipped.") }))
  })
})

describe("answered", () => {
  const asked = async () => {
    const id = await task()
    expect((await ask(id, question)).code).toBe(0)
    return id
  }

  test("after the director's decision: the reply, ask=owner off, and the task ready; again, nothing new", async () => {
    const id = await asked()
    await ownerSays(id, Action.Action.cases.Decision.make({ option: "Wait a week", note: null }))
    const result = await answered(id, "Waiting a week: watching staging.")
    expect(result.code).toBe(0)
    expect(result.out).toContain("ask=owner off, unblocked")
    const thread = await read(id)
    expect(thread.message.labels.ask).toBeUndefined()
    expect(thread.message.task.state).toBe("ready")
    expect(thread.replies.at(-1)).toMatchObject({ text: "Waiting a week: watching staging." })
    expect((await answered(id, "Waiting a week: watching staging.")).code).toBe(0)
    expect(await replies(id)).toHaveLength(3)
  })

  test("a retry leaves the hold of a worker that submitted since", async () => {
    const id = await asked()
    await ownerSays(id, Action.Action.cases.Decision.make({ option: "Ship now", note: null }))
    expect((await answered(id, "Go: ship it.")).code).toBe(0)
    // The step worked and its response was lost. Meanwhile the worker finishes.
    await claimAndSubmit(id)
    const before = await read(id)
    const again = await answered(id, "Go: ship it.")
    expect(again).toMatchObject({ code: 0, out: expect.stringContaining("left its newer hold (review: Check the PR)") })
    const completing = await answered(id, "Go: ship it.", { complete: "Shipped." })
    expect(completing.code).toBe(1)
    expect(said(completing)).toContain("held again after your reply (review: Check the PR): read it, then accept")
    expect(await read(id)).toEqual(before)
  }, 30_000)

  test("an earlier answer does not settle a new question, rerun or re-asked", async () => {
    const id = await asked()
    await ownerSays(id, Action.Action.cases.Decision.make({ option: "Wait a week", note: null }))
    expect((await answered(id, "Waiting a week.")).code).toBe(0)
    expect((await ask(id, { ...question, question: "Ship to every kitchen?" })).code).toBe(0)
    const rerun = await answered(id, "Waiting a week.")
    expect(rerun.code).toBe(1)
    const { message } = await read(id)
    expect(message.labels.ask).toBe("owner")
    expect(message.task.state).toBe("blocked")

    const again = await asked()
    await ownerSays(again, Action.Action.cases.Decision.make({ option: "Ship now", note: null }))
    expect((await answered(again, "Shipping.")).code).toBe(0)
    const count = (await replies(again)).length
    expect((await ask(again, question)).code).toBe(0)
    expect(await replies(again)).toHaveLength(count + 1)
    expect((await answered(again, "Shipping, again.")).code).toBe(1)
    expect((await read(again)).message.labels.ask).toBe("owner")
  }, 30_000)

  test("answered with complete run again after it completed says so, and writes nothing", async () => {
    const id = await asked()
    const finish = () => answered(id, "Done: waiting.", { answer: "wait a week", complete: "Wait a week" })
    expect((await finish()).code).toBe(0)
    const again = await finish()
    expect(again.code).toBe(0)
    expect(again.out).toContain("completed")
    expect(await replies(id)).toHaveLength(2)
  })

  test("answered, as land runs it, clears the task's checkouts only once it completes the task, and again", async () => {
    const repo = Path.join(dir, "parcels")
    Fs.mkdirSync(repo)
    git(repo, "init", "-q")
    git(repo, "commit", "-q", "--allow-empty", "-m", "first")
    const id = await asked()
    const path = Path.join(dir, "parcels-worktrees", `${id}-fix`)
    git(repo, "worktree", "add", "-q", path)
    expect((await answered(id, "Going on.", { answer: "Ship now" })).code).toBe(0)
    expect(Fs.existsSync(path)).toBe(true)
    await board.exec(profile, "label", id, "ask=owner")
    Fs.writeFileSync(Path.join(path, "notes.md"), "")
    const finish = () => answered(id, "Done.", { answer: "Ship now", complete: "Shipped" })
    const first = await finish()
    expect(first).toMatchObject({ code: 0 })
    expect(first.out).toContain(`${path} stays: it holds`)
    Fs.rmSync(Path.join(path, "notes.md"))
    expect((await finish()).out).toContain(`removed ${path}`)
    expect(Fs.existsSync(path)).toBe(false)
  })

  test("answered with complete retries clearing the ask on a completed task", async () => {
    const id = await asked()
    const finish = () => answered(id, "Done.", { answer: "Ship now", complete: "Shipped" })
    expect((await finish()).code).toBe(0)
    await board.exec(profile, "label", id, "ask=owner")
    expect((await finish()).code).toBe(0)
    expect((await read(id)).message.labels.ask).toBeUndefined()
    expect(await replies(id)).toHaveLength(2)
  })

  test("an answer at the terminal goes on the Board with answer, and complete completes the ask", async () => {
    const id = await asked()
    const words = "Wait a week.\n\nFinish the review first."
    const result = await answered(id, "Done: waiting.", { answer: words, complete: "Wait a week" })
    expect(result.code).toBe(0)
    const thread = await read(id)
    expect(thread.message.task).toMatchObject({ state: "completed", result: "Wait a week" })
    expect(thread.replies.at(-1).text).toBe(
      Today.closureReply(Owner.AskClosure.cases.terminal.make({ words }), "Done: waiting.")
    )
    expect(thread.replies.at(-1).blocks).toEqual([
      { schema: "ask-closure", version: 1, data: { kind: "terminal", words } }
    ])
    expect(thread.replies.at(-1).text).toContain("> Wait a week.\n>\n> Finish the review first.")
  })

  test("answered with complete takes over a follow-up claim before clearing ask=owner", async () => {
    const id = await asked()
    await recordWorker(id)
    await board.exec(profile, "tasks", "unblock", id)
    await board.claim("proj-worker", id)
    const result = await answered(id, "Done.", { answer: "Ship now", complete: "Shipped" })
    expect(result).toMatchObject({ code: 0 })
    const thread = await read(id)
    expect(thread.message.task).toMatchObject({ state: "completed", claim: null, result: "Shipped" })
    expect(thread.message.labels.ask).toBeUndefined()
  })

  test("answered with complete writes nothing when the worker token is missing and can resume", async () => {
    const id = await asked()
    await recordWorker(id)
    await board.exec(profile, "tasks", "unblock", id)
    const workerClaim = await makeBoardClient().as("proj-worker").tasks.claim(id)
    const before = await read(id)
    const finish = () => answered(id, "Done.", { answer: "Ship now", complete: "Shipped" })
    const failed = await finish()
    expect(failed.code).toBe(1)
    expect(said(failed)).toContain("saved claim token missing or stale")
    const partial = await read(id)
    expect(partial.message).toEqual(before.message)
    expect(partial.replies).toEqual(before.replies)
    await workerClaim.release()
    expect((await finish()).code).toBe(0)
    expect((await read(id)).message.labels.ask).toBeUndefined()
    expect((await read(id)).message.task).toMatchObject({ state: "completed", claim: null })
    expect(await replies(id)).toHaveLength(2)
  })

  test("an answer that fits its block but not, twice over, one reply is refused before anything is written", async () => {
    const id = await asked()
    const words = "w".repeat(Owner.wordsLimit - 10)
    const result = await answered(id, "Done.", { answer: words })
    expect(result.code).toBe(1)
    expect(said(result)).toContain("longer than a message")
    expect(await replies(id)).toHaveLength(1)
  })
})

describe("withdraw", () => {
  const asked = async () => {
    const id = await task()
    expect((await ask(id, question)).code).toBe(0)
    return id
  }
  const why = "The accept on the release task named this choice"

  test("replies with why, takes ask=owner off and lifts the hold the ask put on; again, nothing new", async () => {
    const id = await asked()
    const result = await withdraw(id, why)
    expect(result.code).toBe(0)
    expect(result.out).toContain("ask=owner off, unblocked (the hold was the ask's own)")
    const thread = await read(id)
    expect(thread.message.labels.ask).toBeUndefined()
    // Left held with no ask=owner, nobody would answer it.
    expect(thread.message.task.state).toBe("ready")
    expect(thread.replies.at(-1)).toMatchObject({
      text: Today.closureReply(Owner.AskClosure.cases.withdrawn.make({ why })),
      blocks: [{ schema: "ask-closure", version: 1, data: { kind: "withdrawn", why } }],
      by: { profile }
    })
    expect((await withdraw(id, why)).code).toBe(0)
    expect(await replies(id)).toHaveLength(2)
  })

  test("a worker's own hold stays, and unblock lifts it", async () => {
    const id = await task()
    await board.exec("proj-worker", "tasks", "claim", id, "--lease", "5m")
    await board.exec("proj-worker", "tasks", "block", id, "Which API?", "--kind", "question")
    expect((await ask(id, question)).code).toBe(0)
    const result = await withdraw(id, why)
    expect(result.code).toBe(0)
    expect(result.out).toContain("ask=owner off, kept its hold (question: Which API?)")
    expect((await read(id)).message.task.state).toBe("blocked")

    const again = await withdraw(id, why, { unblock: true })
    expect(again.code).toBe(0)
    expect(again.out).toContain("unblocked")
    expect((await read(id)).message.task.state).toBe("ready")
    expect(await replies(id)).toHaveLength(2)
  })

  test("a retry with unblock leaves the hold of a worker that submitted since", async () => {
    const id = await task()
    await board.exec("proj-worker", "tasks", "claim", id, "--lease", "5m")
    await board.exec("proj-worker", "tasks", "block", id, "Which API?", "--kind", "question")
    expect((await ask(id, question)).code).toBe(0)
    expect((await withdraw(id, why, { unblock: true })).code).toBe(0)
    await claimAndSubmit(id)
    const before = await read(id)
    const again = await withdraw(id, why, { unblock: true })
    expect(again).toMatchObject({ code: 0, out: expect.stringContaining("left its newer hold (review: Check the PR)") })
    expect(await read(id)).toEqual(before)
  }, 30_000)

  test("the same reason on a later ask is checked again: their answer to it is not dropped", async () => {
    const id = await asked()
    expect((await withdraw(id, why)).code).toBe(0)
    await board.exec(profile, "label", id, "ask=owner")
    await board.exec(profile, "tasks", "block", id, question.question, "--kind", "decision")
    await ownerSays(id, Action.Action.cases.Decision.make({ option: "Ship now", note: null }))
    const result = await withdraw(id, why)
    expect(result.code).toBe(1)
    expect(said(result)).toContain("take their answer with answered")
    expect((await read(id)).message.labels.ask).toBe("owner")
  })
})

describe("completing a task", () => {
  const client = () => makeBoardClient().as(profile)
  const complete = (connect: () => BoardClient, id: string) =>
    Effect.runPromiseExit(LeadBoard.make(connect, profile).complete(id, "Wait a week", Option.none()))

  test("a run whose claim landed and whose completion did not is finished by the rerun", async () => {
    const id = await task()
    // The claim is written, and the answer is lost on the way back: the task stays claimed by the lead.
    const halfway = () => {
      const c = client()
      const tasks = Object.assign(Object.create(c.tasks), {
        claim: async (...args: Parameters<BoardClient["tasks"]["claim"]>) => {
          await c.tasks.claim(...args)
          throw new Error("connection reset")
        }
      })
      return Object.assign(Object.create(c), { tasks }) as BoardClient
    }
    expect(Exit.isFailure(await complete(halfway, id))).toBe(true)
    expect((await read(id)).message.task.state).toBe("claimed")
    expect(Exit.isSuccess(await complete(client, id))).toBe(true)
    expect((await read(id)).message.task).toMatchObject({ state: "completed", result: "Wait a week" })
    const held = await task("Held by another worker")
    await board.exec("proj-worker", "tasks", "claim", held, "--lease", "5m")
    expect(Exit.isFailure(await complete(client, held))).toBe(true)
    expect((await read(held)).message.task).toMatchObject({
      state: "claimed",
      claim: { actor: `${owner}+proj-worker` }
    })
  })
})

describe("note", () => {
  test("posts the note when there is none, then rewrites it whole in place, labels kept", async () => {
    const first = await run(["note", file("n.json", note("Moving")), "--notes", file("l.md", "Worker: #12")])
    expect(first.code).toBe(0)
    const id = /#(\d+)/.exec(first.out)?.[1] ?? ""
    await board.exec(profile, "label", id, "note=flow")
    const markdown = `${Owner.noteBlock(note("Quiet"))}\n\n## Lead notes\n\nNothing open.`
    const second = await run(["note", file("n.md", markdown), "--base", await revision(id)])
    expect(second.err).toBe("")
    expect(second.code).toBe(0)
    expect(second.out).toContain(`rewrote the state note #${id}`)
    const message = (await read(id)).message
    expect(message.text.trim()).toBe(markdown)
    expect(message.labels).toMatchObject({ state: "current", wake: profile, note: "flow" })
    expect(message.blocks[0].data.next).toBe("Quiet")
  })

  test("a JSON rewrite that would drop the lead's notes is refused, unless --notes says what they are", async () => {
    const first = await run(["note", file("n.json", note("Moving")), "--notes", file("l.md", "Worker: #12")])
    const id = /#(\d+)/.exec(first.out)?.[1] ?? ""
    const dropped = await run(["note", file("n.json", note("Quiet")), "--base", await revision(id)])
    expect(dropped.code).toBe(1)
    expect(dropped.err).toContain("--notes")
    expect((await read(id)).message.text).toContain("Worker: #12")
    expect(
      (
        await run([
          "note",
          file("n.json", note("Quiet")),
          "--notes",
          file("empty.md", ""),
          "--base",
          await revision(id)
        ])
      ).code
    ).toBe(0)
    expect((await read(id)).message.text).not.toContain("Worker: #12")
  })

  test("a rewrite names the revision it was drafted from: none, or an older one, is refused", async () => {
    const first = await run(["note", file("n.json", note("Moving")), "--notes", file("l.md", "Worker: #12")])
    const id = /#(\d+)/.exec(first.out)?.[1] ?? ""
    const drafted = await revision(id)
    const none = await run(["note", file("n.json", note("Quiet")), "--notes", file("l.md", "A")])
    expect(none.code).toBe(1)
    expect(said(none)).toContain(`--base ${drafted}`)
    for (const base of ["", "0", "seven"])
      expect(
        (await run(["note", file("n.json", note("Quiet")), "--notes", file("l.md", "A"), "--base", base])).code
      ).not.toBe(0)
    expect(
      (await run(["note", file("b.json", note("Stuck")), "--notes", file("l.md", "B: handoff"), "--base", drafted]))
        .code
    ).toBe(0)
    const stale = await run(["note", file("n.json", note("Quiet")), "--notes", file("l.md", "A"), "--base", drafted])
    expect(stale.code).toBe(1)
    expect(said(stale)).toContain("changed since")
    const { message } = await read(id)
    expect(message.text).toContain("B: handoff")
    const shown = await run(["note", "--show"])
    expect(shown.code).toBe(0)
    expect(shown.out.trim()).toBe(message.text.trim())
    expect(shown.err).toContain(`--base ${await revision(id)}`)
  })

  test("a note posted again after the old one was retired is a new current note", async () => {
    const first = await run(["note", file("n.json", note("Moving"))])
    const old = /#(\d+)/.exec(first.out)?.[1] ?? ""
    await board.exec(profile, "label", old, "--unset=state")
    const again = await run(["note", file("n.json", note("Moving"))])
    expect(again.code).toBe(0)
    const id = /#(\d+)/.exec(again.out)?.[1] ?? ""
    expect(id).not.toBe(old)
    expect((await read(id)).message.labels.state).toBe("current")
  })

  test("two first notes at once: one is posted, the other refused", async () => {
    const write = (next: string) => run(["note", file(`${next}.json`, note(next))])
    const codes = (await Promise.all([write("Moving"), write("Quiet")])).map((result) => result.code)
    const posted = (await read(channel)).threads as Array<{
      message: { labels: Record<string, string> }
    }>
    expect(posted.filter((thread) => thread.message.labels.state === "current")).toHaveLength(1)
    expect(codes.sort((a, b) => a - b)).toEqual([0, 1])
  })
})

describe("accept", () => {
  /** `accept` with something in the way just before the lead's first completing write. */
  const acceptAfter = (id: string, before: Effect.Effect<unknown, BoardError>) => {
    const writer = LeadBoard.make(() => makeBoardClient().as(profile), profile)
    let first = true
    const complete: typeof writer.complete = (...args) => {
      if (!first) return writer.complete(...args)
      first = false
      return Effect.andThen(before, writer.complete(...args))
    }
    return accept(id, "Done", {
      services: Layer.merge(Board.layerAs(profile), Layer.succeed(LeadBoard, { ...writer, complete }))
    })
  }
  /** A task its worker claimed with the CLI, and that claim. */
  const working = async () => {
    const id = await task()
    await recordWorker(id)
    await board.claim("proj-worker", id)
    const saved = Effect.gen(function* () {
      const claims = yield* ReleaseClaim
      return yield* claims.saved({ task: id, profile: "proj-worker" })
    })
    const services = ReleaseClaim.layer("unused", Option.some(board.url)).pipe(Layer.provide(BunServices.layer))
    const held = Option.getOrThrow(await Effect.runPromise(Effect.provide(saved, services)))
    const { tasks } = makeBoardClient().as("proj-worker")
    return { id, tasks, epoch: held.epoch, claim: tasks.held(id, held) }
  }

  test("completes a worker's live claim in one write, renewed meanwhile, and ends its round", async () => {
    const { id, epoch, claim } = await working()
    const accepted = await acceptAfter(
      id,
      Effect.promise(() => claim.renew())
    )
    expect(said(accepted)).toContain(`accepted #${id}: completed`)
    expect((await read(id)).message.task).toMatchObject({ state: "completed", epoch, claim: null, for: null })
    await expect(claim.renew()).rejects.toMatchObject({ code: "claim_lost" })
  })

  test("a submit that lands just before the lead's write does not stop the accept", async () => {
    const { id, claim } = await working()
    const accepted = await acceptAfter(
      id,
      Effect.promise(() => claim.block("Check it", { kind: "review" }))
    )
    expect(said(accepted)).toContain(`accepted #${id}: its hold lifted (review: Check it), completed`)
    expect((await read(id)).message.task).toMatchObject({ state: "completed", result: "Done" })
  })

  test("a worker that claims again just before the lead's write keeps its task", async () => {
    const { id, tasks, claim } = await working()
    const again = Effect.promise(() => claim.release().then(() => tasks.claim(id)))
    expect(said(await acceptAfter(id, again))).toContain("claimed again")
    expect((await read(id)).message.task).toMatchObject({ state: "claimed", for: null })
  })

  test("a missing token is refused with nothing written; the saved one then completes", async () => {
    const { id } = await working()
    const before = await read(id)
    const refused = await accept(id, "Done", { configHome: dir })
    expect(said(refused)).toContain("saved claim token missing or stale")
    expect(await read(id)).toEqual(before)
    expect((await accept(id, "Done")).code).toBe(0)
  })

  test("refuses a foreign profile's live claim with nothing written", async () => {
    const id = await task()
    await recordWorker(id)
    await board.exec("other-worker", "tasks", "claim", id)
    const before = await read(id)
    expect(said(await accept(id, "Done"))).toContain("outside its recorded worker launch")
    expect(await read(id)).toEqual(before)
  })

  test("a rerun finishes an accept that failed once the task was the lead's", async () => {
    const id = await task()
    await claimAndSubmit(id)
    const failed = await acceptAfter(
      id,
      Effect.fail(new BoardError({ operation: "complete", message: "connection reset" }))
    )
    expect(said(failed)).toContain("connection reset")
    const { task: partial, by } = (await read(id)).message
    expect(partial).toMatchObject({ state: "ready", for: Domain.actorOf(by.principal, profile) })
    expect((await accept(id, "Done")).code).toBe(0)
    expect((await read(id)).message.task).toMatchObject({ state: "completed", result: "Done" })
  })

  test("refuses a task that still needs an open one: unblocked, it would turn waiting", async () => {
    const need = await task("First")
    const id = await task()
    await board.exec(profile, "tasks", "block", id, "the tests pass", "--kind", "review")
    await board.exec(profile, "tasks", "needs", id, need)
    const refused = await accept(id, "Merged")
    expect(refused.code).toBe(1)
    expect(said(refused)).toContain(`still needs #${need}`)
    expect((await read(id)).message.task.state).toBe("blocked")
  })
})

describe("join", () => {
  const SESSION = "0b5e2c1a-0000-4000-8000-000000000001"

  test(
    "stops the profile's running listener, which leaves the hook's to start at the turn's end",
    async () => {
      await task()
      expect((await run(["join"], { CLAUDE_CODE_SESSION_ID: SESSION })).code).toBe(0)
      const hook = Bun.spawn([process.execPath, WAKE, "--hook"], {
        env: { ...ownerEnv(), ...leadEnv({}), BOARD_URL: board.url },
        stdin: new Blob([JSON.stringify({ session_id: SESSION })]),
        stdout: "ignore",
        stderr: "ignore"
      })
      await listening(profile)
      expect((await run(["join"], { CLAUDE_CODE_SESSION_ID: SESSION })).code).toBe(0)
      expect(await hook.exited).toBe(0)
      expect(await reg(profile).listening()).toBe(false)
    },
    LISTENER
  )
})
