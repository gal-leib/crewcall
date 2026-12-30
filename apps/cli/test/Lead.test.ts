import { expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Needs } from "@orchestration/agents/Checkouts"
import { ReleaseClaim } from "@orchestration/agents/Claims"
import { GitHub } from "@orchestration/agents/GitHub"
import { Launches, Lease } from "@orchestration/agents/Launches"
import type { LeadBoard } from "@orchestration/agents/LeadBoard"
import * as Lead from "@orchestration/agents/LeadSteps"
import { Action, type Board, type Domain, Owner } from "@orchestration/core"
import { BoardId, Channel, Profile } from "@orchestration/core/Ids"
import { Effect, Exit, Layer, Schema } from "effect"
import { blocked, task } from "../../../packages/core/test/fixtures.ts"
import { migrate } from "../../../packages/core/test/LaunchRows.ts"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"
import { joinFrom } from "../src/lead.ts"
import { Job } from "../src/Registry.ts"
import { runCli } from "./LeadCli.ts"
import { noCheckouts, principal, profile, reply, result, root, scenario } from "./LeadScenario.ts"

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

const id = BoardId.make("1")
const channel = Channel.make("proj")
const held = root({ labels: { wake: profile, ask: "owner" }, task: blocked("decision", question.question) })
const asked = (n: string) => reply(n, profile, Owner.block("owner-question", question))
const ownerSays = (n: string, action: Action.Action) =>
  reply(n, null, Action.format({ action, mention: `${principal}+${profile}` }))
const decided = ownerSays("4", Action.Action.cases.Decision.make({ option: "Ship now", note: null }))
const asking = ownerSays("4", Action.Action.cases.QuestionFirst.make({ text: "Why?" }))
const noted = (n: string) => ownerSays(n, Action.Action.cases.NoteFromOwner.make({ text: "Ship now." }))
/** An ask as the MCP endpoint decodes it. */
const decodeAsk = Schema.decodeUnknownEffect(Schema.toCodecJson(Lead.AskInput), { onExcessProperty: "error" })
const run = <A, E>(
  board: ReturnType<typeof scenario>,
  step: Effect.Effect<A, E, Board | LeadBoard | Launches | ReleaseClaim | GitHub | Needs>
) =>
  Effect.runPromiseExit(
    step.pipe(
      Effect.provide(
        Layer.mergeAll(
          board.layer,
          Layer.mock(Launches, {
            startLock: () => Effect.succeed(Lease.cases.Taken.make({})),
            record: () => Effect.succeedNone
          }),
          Layer.mock(ReleaseClaim, {}),
          noCheckouts,
          Layer.mock(GitHub, {})
        )
      )
    )
  )

test("ask checks the option, format, submitter and assignee before writing", async () => {
  const verdict = { verdict: "Ready." }
  const accept = { happens: "Ship now.", cost: "One release." }
  const choice = {
    about: "the release",
    options: [
      { name: "Ship", ...accept },
      { name: "Send it back to the worker", ...accept }
    ],
    recommend: { option: "Ship", because: "Ready." }
  }
  const review = blocked("review", "review the result")
  const multiline = (name: string) => ({
    ...question,
    options: [
      { name, ...accept },
      { name: "Wait a week", ...accept }
    ]
  })
  const badPick = { ...question, recommend: { option: "Later", because: "x" } }
  const rows: ReadonlyArray<readonly [Domain.Message, unknown, string]> = [
    [root(), multiline("Ship\nnow"), "one line"],
    [root(), { about: "Ship", questions: [question, multiline("Ship\rnow")] }, "one line"],
    [
      root({ task: review }),
      { ...verdict, choice: { ...choice, options: multiline("Ship\nnow").options, recommend: question.recommend } },
      "one line"
    ],
    [root(), badPick, "recommends"],
    [root(), { about: "Ship", questions: [question, badPick] }, "recommends"],
    [root(), { ...question, question: "x".repeat(91) }, "question"],
    [root({ labels: { wake: "other-lead" } }), question, "other-lead"],
    [held, verdict, "submitted for review"],
    [root(), verdict, "submitted for review"],
    [root({ task: review }), question, "owner-review@2"],
    [root({ task: review }), { ...verdict, choice }, "Send back"],
    [root({ task: review }), { ...verdict, choice, accept }, "accept or choice"]
  ]
  for (const [initial, data, reason] of rows) {
    const board = scenario(initial)
    const exit = await run(
      board,
      decodeAsk({ task: id, data }).pipe(Effect.flatMap((input) => Lead.ask({ channel, ...input })))
    )
    expect(result(exit)).toContain(reason)
    expect(board.writes).toEqual([])
  }
  const board = scenario(root({ task: review }))
  expect(result(await run(board, Lead.ask({ task: id, channel, data: { ...verdict, accept } })))).toContain(
    "owner-review@2"
  )
  expect(board.writes.find(({ op }) => op === "reply")?.args[1]).toContain(
    Owner.block("owner-review", { ...verdict, accept }, 2)
  )
})

test("an answer belongs to the current ask, and must fit the closure", async () => {
  const step = { task: id, did: "Done." }
  const rows: ReadonlyArray<readonly [ReadonlyArray<Domain.Message>, Partial<typeof Lead.AnsweredInput.Type>, string]> =
    [
      [[asked("3")], {}, "has not answered"],
      [[asked("3"), asking], {}, "question before deciding"],
      [[asked("3"), decided, asked("5")], {}, "new question"],
      [[noted("2"), asked("3")], {}, "has not answered"],
      [[noted("2")], {}, "has not answered"],
      [[], { answer: "word ".repeat(Owner.wordsLimit) }, "does not fit"]
    ]
  for (const [messages, extra, reason] of rows) {
    const board = scenario(held, messages)
    expect(result(await run(board, Lead.answered({ ...step, ...extra })))).toContain(reason)
    expect(board.writes).toEqual([])
  }
  const events = [
    {
      type: "labels.changed",
      cursor: "6",
      createdAt: reply("6", profile, "changed").createdAt,
      payload: { unset: ["ask"] }
    }
  ]
  const reopened = scenario(held, [asked("3"), decided], { events })
  expect(result(await run(reopened, Lead.answered(step)))).toContain("new question")
  expect(reopened.writes).toEqual([])
  const board = scenario(held, [asked("3"), noted("5")])
  expect(result(await run(board, Lead.answered(step)))).toContain("unblocked")
  expect(board.writes[0]?.args[1]).toContain(Owner.block("ask-closure", { kind: "note", note: "5" }))
})

test("withdraw lifts a decision hold, preserves questions before deciding and refuses foreign or settled asks", async () => {
  for (const [initial, replies, why, reason] of [
    [root(), [], "Changed.", "not labelled"],
    [root({ task: blocked("decision", question.question) }), [], "Changed.", `board tasks unblock ${id}`],
    [held, [asked("3"), decided], "Changed.", "The director answered"],
    [root({ labels: { wake: "other-lead" } }), [], "Changed.", "other-lead"]
  ] as const) {
    const board = scenario(initial, replies)
    expect(result(await run(board, Lead.withdraw({ task: id, why })))).toContain(reason)
    expect(board.writes).toEqual([])
  }
})

test("accept refuses another lead's task or another claim", async () => {
  for (const [initial, outcome, reason] of [
    [root({ labels: { wake: "other-lead" } }), "done", "other-lead"],
    [
      root({ task: task("claimed", { claim: { actor: "local:user:dev+worker" } }) }),
      "done",
      "outside its recorded worker launch"
    ]
  ] as const) {
    const current = scenario(initial)
    expect(result(await run(current, Lead.accept({ task: id, result: outcome })))).toContain(reason)
    expect(current.writes).toEqual([])
  }
})

test("the CLI refuses an unset or worker profile, and a note it cannot put, without writing", async () => {
  const badNote = Owner.block("owner-note", note(), Owner.noteVersion)
  const board = scenario(root())
  for (const [who, args, expected, status] of [
    ["", ["note", "missing"], "BOARD_PROFILE", 2],
    ["proj-worker", ["note", "missing"], "BOARD_PROFILE", 2],
    [profile, ["join"], "CLAUDE_CODE_SESSION_ID", 1]
  ] as const) {
    const output = await runCli(args, { BOARD_PROFILE: who }, () => board.layer)
    expect(output.code).toBe(status)
    expect(output.err + output.out).toContain(expected)
  }
  const dir = repoTestDir("lead-note-")
  try {
    const path = join(dir, "note.md")
    for (const [file, reason] of [
      ["# No block", "this one has 0"],
      [badNote + "\n\n" + badNote, "this one has 2"]
    ] as const) {
      writeFileSync(path, file)
      const exit = await runCli(["note", path], { BOARD_PROFILE: profile }, () => board.layer)
      expect(exit.code).toBe(1)
      expect(exit.err).toContain(reason)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  expect(board.writes).toEqual([])
})

test("land --undoable is refused unless the director turned the standing go on in the app's settings", async () => {
  const home = repoTestDir("lead-standing-")
  const settings = join(home, ".config/orchestration")
  const database = join(home, "state.db")
  mkdirSync(settings, { recursive: true })
  await migrate(database)
  // Past the setting, `land` refuses this task for its open ask.
  const board = scenario(held, [asked("3")])
  const undoable = ["--undoable", "The old limit is back.", "--reviewed", "acme/shop#1=aaaaaaa"]
  const land = (go: ReadonlyArray<string> = undoable) =>
    runCli(["land", "1", ...go], { BOARD_PROFILE: profile, HOME: home, ORCH_DB: database }, () => board.layer)
  const off = "STANDING_GO=on in ~/.config/orchestration/board-app.env"
  try {
    expect((await land()).err).toContain(off)
    // An accept needs no setting: this task has none yet.
    expect((await land([])).err).toContain("has not answered #1 in the app")
    for (const [text, says] of [
      ["OWNER_NAME=Sam\n", off],
      ["#STANDING_GO=on\n", off],
      ["STANDING_GO=off\n", off],
      ["OWNER_NAME=Sam\nSTANDING_GO=on\n", "waits on the director (ask=owner)"]
    ] as const) {
      writeFileSync(join(settings, "board-app.env"), text)
      const exit = await land()
      expect(exit.code).toBe(1)
      expect(exit.err).toContain(says)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  expect(board.writes).toEqual([])
})

test("joining listens to the requested channels at the last lead cursor, or the head", async () => {
  const last = { job: Job.cases.Lead.make({ channels: ["old"] }), cursor: "41" }
  for (const [channels, before, expected, at] of [
    [[], undefined, [channel], "50"],
    [[channel, "other"], last, [channel, "other"], "41"],
    [[], last, [channel], "41"]
  ] as const) {
    const head = Effect.sync(() => {
      if (before !== undefined) throw new Error("read head despite saved cursor")
      return "50"
    })
    expect(await Effect.runPromise(joinFrom(Profile.make(profile), channel, channels, before, head))).toEqual({
      job: Job.cases.Lead.make({ channels: expected }),
      cursor: at
    })
  }
})

test("a blank new decision fails before creating a task", async () => {
  const board = scenario(root())
  const exit = await run(
    board,
    decodeAsk({ decision: "  ", part_of: "none", data: question }).pipe(
      Effect.flatMap((input) => Lead.ask({ channel, ...input }))
    )
  )
  expect(result(exit)).toContain("decision")
  expect(board.writes).toEqual([])
})

test("ask takes each owner block and rejects unknown fields", async () => {
  const { options, recommend } = question
  const choice = { about: "Ship", options, recommend }
  const verdict = "Ready."
  const accept = { happens: "Ship now.", cost: "One release." }
  const grouped = { about: "Release", questions: [question] }
  const valid = [question, grouped, { verdict }, { verdict, accept }, { verdict, choice }]
  const invalid = [
    { verdict, questions: [] },
    { ...question, extra: true },
    { ...grouped, questions: [{ ...question, recommend: { ...recommend, extra: true } }] },
    { verdict, choice: { ...choice, options: options.map((option) => ({ ...option, extra: true })) } },
    { verdict, accept: { ...accept, extra: true } }
  ]
  for (const [cases, accepted] of [
    [valid, true],
    [invalid, false]
  ] as const) {
    for (const data of cases)
      expect(Exit.isSuccess(await Effect.runPromiseExit(decodeAsk({ task: id, data })))).toBe(accepted)
  }
})
