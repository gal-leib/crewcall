import { describe, expect, test } from "bun:test"
import { Launches, Lease } from "@orchestration/agents/Launches"
import { park, ParkInput } from "@orchestration/agents/LeadSteps"
import { type Domain, Owner } from "@orchestration/core"
import { BoardId } from "@orchestration/core/Ids"
import { Effect, Exit, Layer, Option, Schema } from "effect"
import { blocked, task } from "../../../packages/core/test/fixtures.ts"
import { profile, reply, result, root, scenario } from "./LeadScenario.ts"

const untilOf = (until: string) =>
  Schema.decodeOption(ParkInput)({ task: "1", when: "probe", until }).pipe(Option.getOrUndefined)?.until

describe("a time for until", () => {
  test("takes the ISO form or the words form, and no day that does not exist", () => {
    expect(untilOf("2026-12-04T18:45Z")).toBe("2026-12-04T18:45:00Z")
    expect(untilOf("2026-12-04T18:45:30Z")).toBe("2026-12-04T18:45:30Z")
    expect(untilOf("2026-12-04 18:45 UTC")).toBe("2026-12-04T18:45:00Z")
    expect(untilOf("2026-12-04 18:45")).toBeUndefined()
    expect(untilOf("2026-12-04T18:45+02:00")).toBeUndefined()
    expect(untilOf("2026-02-30T10:00Z")).toBeUndefined()
    expect(untilOf("2026-12-04T24:00Z")).toBeUndefined()
  })
})

const decodePark = Schema.decodeUnknownEffect(ParkInput)
const lock = Layer.mock(Launches, { startLock: () => Effect.succeed(Lease.cases.Taken.make({})) })
const id = BoardId.make("1")
const stepA = "9"
const stepB = "10"
const when = "a step lands"
const prior = (after?: string) =>
  reply("2", profile, Owner.block("park", { when, ...(after ? { after: [after] } : {}) }))
const moved = {
  type: "task.unblocked",
  cursor: "3",
  createdAt: "2026-12-01T12:00:00Z",
  message: { id, channel: "proj", re: null }
}

test("a park changes the current wait once and preserves a newer hold on a retry", async () => {
  const rows: ReadonlyArray<
    readonly [
      Domain.Task,
      ReadonlyArray<Domain.Message>,
      ReadonlyArray<Domain.WakeEvent>,
      Partial<typeof ParkInput.Encoded>,
      ReadonlyArray<string>
    ]
  > = [
    [task("ready"), [], [], {}, ["reply", "block"]],
    [blocked("park", when), [prior()], [], { after: [stepA] }, ["needs", "unblock", "reply"]],
    [task("waiting", { needs: [stepA] }), [prior(stepA)], [], { after: [stepB] }, ["needs", "reply"]],
    [task("waiting", { needs: [stepB] }), [prior(stepB)], [], { after: [stepA] }, ["needs", "reply"]],
    [blocked("question", "other hold"), [prior(stepA)], [], { after: [stepA] }, ["needs"]],
    [task("ready"), [prior()], [moved], {}, ["reply", "block"]],
    [
      task("waiting", { needs: [stepA] }),
      [prior(stepA)],
      [],
      { until: "2099-12-01T12:00Z" },
      ["needs", "reply", "block"]
    ]
  ]
  for (const [state, messages, feed, extra, ops] of rows) {
    const board = scenario(root({ task: state, labels: { wake: profile, later: "1" } }), messages, {
      feed,
      others: [root({ id: stepA }), root({ id: stepB })]
    })
    const exit = await Effect.runPromiseExit(
      decodePark({ task: id, when, ...extra }).pipe(Effect.flatMap(park), Effect.provide([board.layer, lock]))
    )
    expect(result(exit)).toContain("parked #1")
    expect(board.writes.map(({ op }) => op)).toEqual([...ops])
    if (extra.after) expect(board.writes[0]?.args).toEqual([id, extra.after])
    if (ops.includes("reply"))
      expect(board.writes.find(({ op }) => op === "reply")?.args[1]).toContain(
        Owner.block("park", {
          when,
          ...(extra.after ? { after: extra.after } : {}),
          ...(extra.until ? { until: "2099-12-01T12:00:00Z" } : {})
        })
      )
  }
})

test("invalid triggers, claimed tasks and holds for the director fail before a park writes", async () => {
  const rows: ReadonlyArray<readonly [Domain.Task, Partial<typeof ParkInput.Encoded>, string]> = [
    [task("ready"), { when: " " }, "when"],
    [task("ready"), { until: "yesterday" }, "a UTC time"],
    [task("ready"), { until: "2020-01-01T00:00Z" }, "not in the future"],
    [task("ready"), { until: "2099-12-01T12:00Z", after: [stepA] }, "not both"],
    [task("ready"), { after: [id] }, "other tasks' IDs"],
    [task("ready"), { after: ["#01"] }, "a Board ID"],
    [task("ready"), { after: [stepA] }, "completed"],
    [task("ready"), { after: [stepB] }, "not a task"],
    [task("claimed"), {}, "a worker holds it"],
    [blocked("question", "which?"), {}, "worker question"],
    [blocked("review", "read it"), {}, "in review"],
    [blocked("decision", "choose"), {}, "held for a decision"]
  ]
  for (const [state, extra, reason] of rows) {
    const board = scenario(root({ task: state }), [], {
      others: [root({ id: stepA, task: task("completed") }), root({ id: "01" })]
    })
    const exit = await Effect.runPromiseExit(
      decodePark({ task: id, when, ...extra }).pipe(Effect.flatMap(park), Effect.provide([board.layer, lock]))
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(result(exit)).toContain(reason)
    expect(board.writes).toEqual([])
  }
})
