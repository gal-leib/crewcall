import { BunServices } from "@effect/platform-bun"
import { WorkDir } from "@orchestration/agents/Checkouts"
import { LeadBoard } from "@orchestration/agents/LeadBoard"
import type { Domain } from "@orchestration/core"
import { Cause, Effect, Exit, Layer } from "effect"
import { message, stored, task } from "../../../packages/core/test/fixtures.ts"
import { scenarioBoard } from "./ScenarioBoard.ts"

/** A work folder with no checkouts. */
export const noCheckouts = Layer.merge(Layer.succeed(WorkDir, import.meta.dir), BunServices.layer)

export const principal = "local:user:dev"
export const profile = "proj-lead"
export const by = (name: string | null) => ({
  principal,
  profile: name,
  actor: name ? `${principal}+${name}` : principal
})
export const root = (overrides: Partial<Domain.Message> = {}) =>
  message({ id: "1", channel: "proj", labels: { wake: profile }, by: by(profile), task: task("ready"), ...overrides })
export const reply = (id: string, name: string | null, text: string) =>
  message({
    id,
    re: "1",
    channel: "proj",
    by: by(name),
    createdAt: new Date(Date.UTC(2026, 11, 1, 11, Number(id))).toISOString(),
    ...stored(text)
  })

/** A snapshot read by a lead step. Record its mutations in order without applying them to the next snapshot. */
export const scenario = (
  initial: Domain.Message,
  replies: ReadonlyArray<Domain.Message> = [],
  options: {
    others?: ReadonlyArray<Domain.Message>
    events?: ReadonlyArray<Domain.TaskEvent>
    feed?: ReadonlyArray<Domain.WakeEvent>
    notes?: ReadonlyArray<Domain.Message>
    open?: ReadonlyArray<Domain.ThreadSummary>
  } = {}
) => {
  const writes: Array<{ op: string; args: ReadonlyArray<unknown> }> = []
  const write = (op: string, ...args: ReadonlyArray<unknown>) =>
    Effect.sync(() => {
      writes.push({ op, args })
    })
  const post = (op: string, target: string, text: string, ...args: ReadonlyArray<unknown>) =>
    write(op, target, text, ...args).pipe(Effect.as(message({ re: target, ...stored(text) })))
  const board = scenarioBoard(profile, {
    threads: [{ message: initial, replies }, ...(options.others ?? []).map((message) => ({ message, replies: [] }))],
    open: options.open ?? [],
    notes: options.notes ?? [],
    events: options.feed ?? []
  })
  board.taskEvents.set(initial.id, options.events ?? [])
  const lead = Layer.mock(LeadBoard, {
    profile,
    label: (id, change) => write("label", id, change),
    reply: (id, text) => post("reply", id, text),
    block: (id, hold) => write("block", id, hold),
    unblock: (id) => write("unblock", id),
    needs: (id, needs) => write("needs", id, needs),
    complete: (id, result) => write("complete", id, result),
    edit: (id, text) => write("edit", id, text),
    post: (channel, text, labels) => post("post", channel, text, labels)
  })
  return { writes, layer: Layer.merge(board.layer, lead) }
}

export const result = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? exit.value : Cause.pretty(exit.cause))
