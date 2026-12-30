/**
 * A park against a throwaway local Board with the block schemas registered: the park@1 reply, then the hold
 * (a time, or words alone) or the Board's own needs (tasks), each replacing what the task waited on before.
 */

import { describe, expect, test } from "bun:test"
import * as Path from "node:path"
import type * as Lead from "@orchestration/agents/LeadSteps"
import { fileBoard } from "../../../packages/core/test/LocalBoard.ts"
import * as LeadCli from "./LeadCli.ts"
import { migrate } from "./WakeFiles.ts"

const channel = "proj"
const profile = "proj-lead"
// A minute a day from now: `2026-12-05T20:12`, given to until with a `Z`.
const minute = new Date(Date.now() + 86_400_000).toISOString().slice(0, 16)
const future = `${minute}Z`

const board = await fileBoard()
const database = Path.join(board.dir, "state.db")
await migrate(database)

const park = (id: string, input: Omit<typeof Lead.ParkInput.Encoded, "task">) =>
  LeadCli.park({ task: id, ...input }, { profile, database })

const read = (id: string) => board.exec(undefined, "read", id)
type Reply = { text: string; by: { profile: string | null }; blocks?: Array<{ schema: string; data: unknown }> }
const replies = async (id: string) => (await read(id)).replies as Array<Reply>
const task = async (text = "Later: read the probe", labels: ReadonlyArray<string> = ["later=1"]) =>
  String(
    (
      await board.exec(
        profile,
        "tasks",
        "create",
        channel,
        text,
        "--label",
        `wake=${profile}`,
        ...labels.flatMap((label) => ["--label", label])
      )
    ).task.id
  )

describe("park", () => {
  test("until: the park@1 reply, a hold that says it in words, later=1 and wake=; again, nothing new", async () => {
    const created = await board.exec(profile, "tasks", "create", channel, "Later: read the probe")
    const id = String(created.task.id)
    const first = await park(id, { when: "oven check", until: future })
    expect(first.out).toContain(`parked #${id}: later=1, wake=${profile}, reply #`)
    expect(first.code).toBe(0)
    const thread = await read(id)
    const words = `oven check, until ${minute.slice(0, 10)} ${minute.slice(11, 16)} UTC`
    expect(thread.message.task.state).toBe("blocked")
    expect(thread.message.task.blocked).toEqual({ kind: "park", reason: words })
    expect(thread.message.labels).toMatchObject({ later: "1", wake: profile })
    const reply = (await replies(id)).at(-1)
    expect(reply?.by.profile).toBe(profile)
    expect(reply?.text.split("\n")[0]).toBe(`Parked: ${words}`)
    expect(reply?.blocks?.[0]).toMatchObject({
      schema: "park",
      data: { when: "oven check", until: `${minute}:00Z` }
    })

    const again = await park(id, { when: "oven check", until: future })
    expect(again.code).toBe(0)
    expect(await replies(id)).toHaveLength(1)
    expect((await read(id)).message.task.state).toBe("blocked")
  })

  test("after: the Board's needs, no hold; it turns ready when they complete", async () => {
    const step = await task("Later: step 2")
    const id = await task("Later: step 3")
    const result = await park(id, { when: "step 2 lands", after: [`#${step}`] })
    expect(result.out).toContain(`waits on #${step}`)
    expect((await read(id)).message.task).toMatchObject({ state: "waiting", needs: [step], blocked: null })
    expect((await replies(id)).at(-1)?.blocks?.[0]?.data).toEqual({ when: "step 2 lands", after: [step] })
    await board.exec(profile, "tasks", "claim", step)
    await board.exec(profile, "tasks", "complete", step, "done")
    expect((await read(id)).message.task.state).toBe("ready")
  })

  test("a wait the Board refuses (each would wait for the other) leaves the task as it was", async () => {
    const id = await task()
    await park(id, { when: "the director says start" })
    const other = await task("Later: the other")
    await board.exec(profile, "tasks", "needs", other, id)
    const result = await park(id, { when: "the other lands", after: [other] })
    expect(result.code).toBe(1)
    expect((await read(id)).message.task).toMatchObject({
      state: "blocked",
      needs: [],
      blocked: { kind: "park", reason: "the director says start" }
    })
    expect(await replies(id)).toHaveLength(1)
  })

  test("a refused wait on a task that waits on another leaves it as it was: not later, so a start keeps its need", async () => {
    const need = await task("Task: the need", [])
    const id = await task("Task: after the need", [])
    await board.exec(profile, "tasks", "needs", id, need)
    const other = await task("Later: the other")
    await board.exec(profile, "tasks", "needs", other, id)
    expect((await park(id, { when: "the other lands", after: [other] })).code).toBe(1)
    expect((await read(id)).message.task).toMatchObject({ state: "waiting", needs: [need] })
    expect((await read(id)).message.labels.later).toBeUndefined()
    expect(await replies(id)).toHaveLength(0)
  })
})
