/** The director's alert of a usage limit (LimitAlert.ts) against a throwaway local Board, as the watcher's sweeps write it. */
import { afterEach, expect, test } from "bun:test"
import * as Path from "node:path"
import { LeadBoard } from "@orchestration/agents/LeadBoard"
import { Board, Today } from "@orchestration/core"
import { Profile } from "@orchestration/core/Ids"
import { State } from "@orchestration/core/State"
import type { Stopped } from "@orchestration/core/state/Limits"
import { Job } from "@orchestration/core/state/Listeners"
import { DateTime, Effect, Option } from "effect"
import { launchRow } from "../../../packages/core/test/LaunchRows.ts"
import { fileBoard } from "../../../packages/core/test/LocalBoard.ts"
import * as LimitAlert from "../src/LimitAlert.ts"
import { migrate, onState } from "./WakeFiles.ts"

const local = await fileBoard()
const database = Path.join(local.dir, "state.db")
await migrate(database)
const state = onState(database)

const now = DateTime.makeUnsafe("2026-12-12T17:30:00Z")
const after = (hours: number) => DateTime.add(now, { hours })
const lead = Job.cases.Lead.make({ channels: ["proj"] })
const stop = (profile: string, change: Partial<Stopped> = {}) =>
  state(
    State.use(({ limits }) =>
      limits.stop({
        profile: Profile.make(profile),
        job: lead,
        limit: { name: "weekly limit", until: DateTime.make("2026-12-15T09:00:00Z") },
        at: now,
        ...change
      })
    )
  )
const clear = (profile: string) => state(State.use(({ limits }) => limits.clear(Profile.make(profile))))
const unknown = { name: "limit", until: Option.none() }

const lines: Array<string> = []
/** One sweep at `at`: what the app's Today then asks of the director, and the open tasks. */
const sweep = (at: DateTime.Utc = now) =>
  state(
    Effect.gen(function* () {
      const board = yield* Board
      const { limits } = yield* State
      const writes = yield* LeadBoard
      const before = yield* board.tasks({ state: "open" })
      const run = LimitAlert.make(board, writes, limits, "Europe/London", (...words) => lines.push(words.join(" ")))
      yield* run(before, DateTime.toEpochMillis(at))
      const after = yield* board.tasks({ state: "open" })
      return Today.needsOwner(after).map(({ id, channel, title }) => ({ id, channel, title }))
    }).pipe(Effect.provide([Board.layerAs("monitor"), LeadBoard.layerAs("monitor")]))
  )

afterEach(async () => {
  for (const profile of ["proj-lead", "proj-fix", "proj-gone", "shop-lead", "shop-fix"]) await clear(profile)
  expect(await sweep()).toEqual([])
  expect(lines.filter((line) => line.startsWith("ERROR"))).toEqual([])
})

test("three agents that stop on one limit are one alert, which ends with the limit", async () => {
  await stop("proj-lead")
  await stop("proj-fix")
  const [first] = await sweep()
  expect(first).toMatchObject({
    channel: "proj",
    title:
      "Claude's weekly limit is used up until Tue 15 Dec, 09:00. Codex can take new work. Stopped until then: proj-fix, proj-lead"
  })
  await stop("shop-lead", { job: Job.cases.Lead.make({ channels: ["shop"] }) })
  const second = await sweep()
  expect(second).toHaveLength(1)
  expect(second[0]?.id).toBe(first?.id ?? "")
  expect(second[0]?.title).toEndWith("Stopped until then: proj-fix, proj-lead, shop-lead")
  expect(await sweep(after(63))).toHaveLength(1)

  // Past the reset it goes, though no agent ran since; and one that stops on it again makes no other alert.
  expect(await sweep(after(64))).toEqual([])
  expect((await local.exec(undefined, "read", first?.id ?? "")).message.task.state).toBe("completed")
  expect(await sweep()).toEqual([])
})

test("the alert outlives a stopped agent's launch, and another's task with its label is left alone", async () => {
  const { task } = await local.exec("proj-lead", "tasks", "create", "proj", "Raise the limit", "--label", "limit=5")
  await stop("proj-gone", { limit: { name: "session limit", until: Option.some(after(2)) } })
  const [first] = await sweep()
  expect(first?.title).toEndWith("Stopped until then: proj-gone")
  const launch = launchRow({ profile: Profile.make("proj-gone") })
  await state(State.use(({ launches }) => Effect.andThen(launches.open(launch), launches.close(launch.block))))
  expect((await sweep(after(1))).map(({ id }) => id)).toEqual([first?.id ?? ""])
  expect((await local.exec(undefined, "read", String(task.id))).message.task.state).toBe("ready")
})

test("another reset is another alert, and a worker's is in its task's project", async () => {
  const { task } = await local.exec("shop-lead", "tasks", "create", "shop", "Do the job")
  await stop("shop-fix", {
    job: Job.cases.Worker.make({ task: String(task.id) }),
    limit: { name: "session limit", until: Option.some(after(3)) }
  })
  await stop("proj-lead", { limit: { name: "session limit", until: Option.some(after(4)) } })
  expect((await sweep()).map(({ channel }) => channel).sort()).toEqual(["proj", "shop"])
})

test("with no known reset the alert says so, stays while an agent stops again, and can come back", async () => {
  await stop("proj-lead", { limit: unknown })
  const [first] = await sweep()
  expect(first).toMatchObject({
    title:
      "Claude's limit is used up until an unknown time. Codex can take new work. Trying again every 15 minutes: proj-lead"
  })
  await stop("proj-lead", { limit: unknown, at: after(1) })
  expect((await sweep(after(1.5))).map(({ id }) => id)).toEqual([first?.id ?? ""])
  await clear("proj-lead")
  expect(await sweep(after(1.6))).toEqual([])
  await stop("proj-lead", { limit: unknown, at: after(2) })
  const again = await sweep(after(2))
  expect(again).toHaveLength(1)
  expect(again[0]?.id).not.toBe(first?.id)
})
