import type { EventType, Message, WakeEvent } from "@orchestration/core/Domain"
import { message, stored, task } from "../../../packages/core/test/fixtures.ts"
import { scenarioBoard } from "./ScenarioBoard.ts"

/** Named recipients are supplied by the Board's mention subscription, independently of the event text. */
export const event = (
  cursor: string,
  type: EventType,
  thread: string,
  by: string | null,
  text = "",
  channel = "proj"
): WakeEvent => ({
  cursor,
  type,
  createdAt: new Date(Date.UTC(2026, 11, 4, 10, Number(cursor))).toISOString(),
  payload: { by: { profile: by } },
  message: { id: cursor, channel, re: thread, labels: {}, ...stored(text) }
})
export const feedRoot = (id: string, state: "ready" | "blocked" | "completed" = "ready", channel = "proj") =>
  message({ id, channel, task: task(state), labels: { wake: `${channel}-lead` } })
export const feed = (
  events: ReadonlyArray<WakeEvent>,
  roots: ReadonlyArray<Message>,
  mentions: Readonly<Record<string, ReadonlyArray<string>>> = {},
  profile = "proj-worker"
) =>
  scenarioBoard(profile, { events, threads: roots.map((message) => ({ message, replies: [] })), recipients: mentions })
    .layer
