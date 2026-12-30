import { expect, test } from "bun:test"
import { LaunchError } from "@orchestration/agents/Launch"
import { Launches, Lease } from "@orchestration/agents/Launches"
import * as Lead from "@orchestration/agents/LeadSteps"
import * as Levels from "@orchestration/agents/Levels"
import { Action, type Domain } from "@orchestration/core"
import type { Allowances } from "@orchestration/core/Allowance"
import { Channel } from "@orchestration/core/Ids"
import { DateTime, Effect, Exit, Layer, Option, Schema } from "effect"
import { blocked, task } from "../../../packages/core/test/fixtures.ts"
import { by, principal, profile, reply, result, root, scenario } from "./LeadScenario.ts"

const park = blocked("park", "start after review")
const parked = { wake: profile, later: "1" }
const ownerSays = (id: string, action: Action.Action) =>
  reply(id, null, Action.format({ action, mention: `${principal}+${profile}` }))
const start = (runtime: Action.Runtime | null = null) =>
  ownerSays("2", Action.Action.cases.Start.make({ runtime, note: "Go." }))
/** The director's answer to a decision asked on the later task itself, and the lead's `answered` after it. */
const decided = [
  ownerSays("2", Action.Action.cases.Decision.make({ option: "Start it", note: null })),
  reply("3", profile, "Starting it.")
]
const submitted = (
  state: Domain.Task,
  labels: Domain.Labels,
  messages: ReadonlyArray<Domain.Message>,
  runtime?: Action.Runtime,
  launch: Effect.Effect<void, LaunchError> = Effect.void,
  partOf = "none",
  allowances: Allowances = { claude: Option.none(), codex: Option.none(), antigravity: Option.none() }
) => {
  const board = scenario(root({ task: state, labels }), messages, {
    others: [
      root({ id: "9" }),
      root({ id: "8", labels: { wake: profile, part: "7" } }),
      root({ id: "6", channel: "other" }),
      root({ id: "5", task: null }),
      root({ id: "7", task: null, by: by(null) })
    ]
  })
  const launches: Array<string> = []
  const clis: Array<ReadonlyArray<string>> = []
  const layer = Layer.merge(
    board.layer,
    Layer.mock(Launches, {
      startLock: () => Effect.succeed(Lease.cases.Taken.make({})),
      record: () => Effect.succeedNone
    })
  )
  const input = Schema.decodeSync(Lead.StartInput)({
    task: "1",
    profile: "proj-worker",
    part_of: partOf,
    level: "hard",
    brief: "Count the expiries first.",
    cli: ["--strict-mcp-config"],
    ...(runtime === undefined ? {} : { runtime })
  })
  const step = Lead.start(input, {
    channel: Channel.make("proj"),
    levels: Levels.decode("{}").pipe(Effect.orDie),
    allowances: () => Effect.succeed(allowances),
    installed: Effect.succeed({ claude: true, codex: true, antigravity: true }),
    inspect: () => Effect.succeedNone,
    follows: () => Effect.die("no follow-up"),
    launch: (worker) =>
      Effect.andThen(
        launch,
        Effect.sync(() => {
          launches.push(worker.runtime)
          clis.push(worker.cli)
        })
      )
  })
  return Effect.runPromiseExit(step.pipe(Effect.provide(layer))).then((exit) => ({
    exit,
    launches,
    clis,
    writes: board.writes
  }))
}

test("start validates the task, its lead and the current action before making changes", async () => {
  const rows: ReadonlyArray<
    readonly [Domain.Task, Domain.Labels, ReadonlyArray<Domain.Message>, Action.Runtime | undefined, string]
  > = [
    [park, parked, [], undefined, "The director has not started"],
    [task("ready"), parked, decided, undefined, "An answer to a decision, on this task or another, is no Start"],
    [park, parked, [start("codex")], "claude", "The director chose Codex"],
    [task("ready"), { ...parked, repeat: "monday" }, [], undefined, "#1 repeats: its work is a new task"],
    [park, { wake: "other-lead" }, [start()], undefined, "other-lead"],
    [task("waiting", { needs: ["9"] }), { wake: profile }, [start()], undefined, "waits on #9"],
    [
      park,
      { ...parked, ask: "owner" },
      [start()],
      undefined,
      "#1 waits on the director (ask=owner): take their answer or withdraw the ask first"
    ],
    [
      task("claimed", { claim: { actor: `${principal}+proj-other` } }),
      parked,
      [start()],
      undefined,
      "#1 is claimed by a different worker"
    ],
    // A later label left on a task held for something else does not release that hold.
    [blocked("manual", "check the sample"), parked, [start()], undefined, "is held"],
    [
      park,
      parked,
      [start(), ownerSays("3", Action.Action.cases.SendBack.make({ text: "Not yet." }))],
      undefined,
      "has not started"
    ],
    [park, parked, [start(), reply("3", null, "Wait.")], undefined, "Read the director's newer input #3"]
  ]
  for (const [state, labels, messages, runtime, expected] of rows) {
    const { exit, launches, writes } = await submitted(state, labels, messages, runtime)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(result(exit)).toContain(expected)
    expect([launches, writes]).toEqual([[], []])
  }
})

test("a start without a chosen runtime uses the requested worker runtime or Claude; a ready task can start", async () => {
  for (const [state, labels, runtime, chosen, ops] of [
    [park, parked, "codex", "codex", ["unblock", "label", "reply"]],
    [task("ready"), { wake: profile }, undefined, "claude", ["reply"]]
  ] as const) {
    const { exit, launches, writes } = await submitted(state, labels, [start()], runtime)
    expect(result(exit)).toContain("started #1")
    expect(launches).toEqual([chosen])
    expect(writes.at(-1)?.args[1]).toEndWith(
      `on ${Action.runtimeName[chosen]}, hard: default model, high effort.\n\nCount the expiries first.`
    )
    expect(writes.filter(({ op }) => op === "label").map(({ args }) => args)).toEqual(
      state === park ? [["1", { unset: ["later"] }]] : []
    )
    expect(writes.map(({ op }) => op)).toEqual([...ops])
  }
})

test("a failed launch says why, what was done before it and to call again, and posts no reply", async () => {
  const failed = Effect.fail(new LaunchError({ message: "rex is away", notes: [] }))
  const { exit, writes } = await submitted(park, parked, [start()], undefined, failed)
  expect(result(exit)).toContain("launching proj-worker on Claude failed: rex is away. Done before it: unblocked")
  expect(result(exit)).toContain("call launch_worker again")
  expect(writes.map(({ op }) => op)).toEqual(["unblock", "label"])
})

test("a start labels the task with the request it serves; naming a part gives its request", async () => {
  const labelled = async (partOf: string, labels: Domain.Labels = {}) => {
    const { exit, writes } = await submitted(
      task("ready"),
      { wake: profile, ...labels },
      [],
      undefined,
      undefined,
      partOf
    )
    expect(result(exit)).toContain("started #1")
    return writes.filter(({ op }) => op === "label").map(({ args }) => args[1])
  }
  expect(await labelled("9")).toEqual([{ set: { part: "9" } }])
  expect(await labelled("7")).toEqual([{ set: { part: "7" } }])
  expect(await labelled("8")).toEqual([{ set: { part: "7" } }])
  expect(await labelled("8", { part: "7" })).toEqual([])
  expect(await labelled("none", { part: "7" })).toEqual([])
  // The request's own task, named by itself.
  expect(await labelled("1")).toEqual([])
})

test("a start refuses a request in another channel, or an agent's note, before any write", async () => {
  for (const [partOf, why] of [
    ["6", "#6 is no task in proj"],
    ["5", "#5 is no task in proj"]
  ] as const) {
    const { exit, launches, writes } = await submitted(park, parked, [start()], undefined, undefined, partOf)
    expect(result(exit)).toContain(why)
    expect([launches, writes]).toEqual([[], []])
  }
})

test("a start takes the program whose allowance would go to waste and says so; one named for a review or by the director wins", async () => {
  const allowance = (left: number) =>
    Option.some({
      week: { left, ahead: 30, resets: DateTime.makeUnsafe("2026-01-08T09:00:00Z") },
      hours: Option.none()
    })
  const wasting = { claude: allowance(40), codex: allowance(90), antigravity: Option.none() }
  const started = async (by: ReadonlyArray<Domain.Message>, runtime?: Action.Runtime) => {
    const { clis, writes } = await submitted(task("ready"), { wake: profile }, by, runtime, undefined, "none", wasting)
    return [writes.at(-1)?.args[1]?.toString().split("\n")[0], clis[0]]
  }
  const { writes } = await submitted(task("ready"), { wake: profile }, [], undefined, undefined, "none", {
    claude: allowance(8.4),
    codex: allowance(30),
    antigravity: Option.none()
  })
  expect(writes.at(-1)?.args[1]).toContain("high effort. Claude has 8% left.\n")
  // Claude's own switch does not reach Codex, which would exit on it.
  expect(await started([])).toEqual([
    "Started: proj-worker on Codex, hard: default model, high effort. Codex first: more of its week would go to waste.",
    ["-c", "model_reasoning_effort=high"]
  ])
  const onClaude = [
    "Started: proj-worker on Claude, hard: default model, high effort.",
    ["--strict-mcp-config", "--effort", "high"]
  ]
  expect(await started([], "claude")).toEqual(onClaude)
  expect(await started([start("claude")])).toEqual(onClaude)
})
