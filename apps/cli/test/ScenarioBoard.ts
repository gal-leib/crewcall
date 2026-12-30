import { Board, BoardError } from "@orchestration/core"
import type { Message, TaskEvent, Thread, ThreadSummary, WakeEvent } from "@orchestration/core/Domain"
import { Effect, Layer } from "effect"
import { message } from "../../../packages/core/test/fixtures.ts"

/** Board state shared by the lead, listener and watcher scenarios. */
export const scenarioBoard = (
  profile: string,
  options: {
    now?: number
    threads?: ReadonlyArray<Thread>
    events?: ReadonlyArray<WakeEvent>
    recipients?: Readonly<Record<string, ReadonlyArray<string>>>
    notes?: ReadonlyArray<Message>
    open?: ReadonlyArray<ThreadSummary>
  } = {}
) => {
  const threads = new Map(options.threads?.map((t) => [t.message.id, t]))
  const notes = [...(options.notes ?? [])]
  const events = options.events ?? []
  const now = new Date(options.now ?? Date.UTC(2026, 11, 1, 12)).toISOString()
  const matching = (after: string, filters: Parameters<Board["Service"]["poll"]>[0]) =>
    events.filter((event) => {
      if (Number(event.cursor) <= Number(after)) return false
      if (filters.mentions) {
        const recipient = filters.mentions === "me" ? profile : filters.mentions.split("+").at(-1)
        return recipient !== undefined && options.recipients?.[event.cursor]?.includes(recipient)
      }
      if (filters.re) return (event.message?.re ?? event.message?.id) === filters.re
      return !filters.channel || event.message?.channel === filters.channel
    })
  const refusedReads = new Set<string>()
  const refusedWrites = new Set<string>()
  const taskEvents = new Map<string, ReadonlyArray<TaskEvent>>()
  const mentions = new Map<string, ReadonlyArray<TaskEvent>>()
  const attempts: Array<string> = []
  const keys = new Set<string>()
  const post = (id: string, profile: string | null, text: string, createdAt: string) => {
    const found = threads.get(id)
    if (!found) throw new Error(`Unknown test thread #${id}`)
    const principal = found.message.by.principal
    const reply = message({
      channel: found.message.channel,
      re: id,
      text,
      createdAt,
      by: { principal, profile, actor: profile === null ? principal : `${principal}+${profile}` }
    })
    threads.set(id, { ...found, replies: [...found.replies, reply] })
    return reply
  }
  const service = {
    me: Effect.succeed({ principal: "local:user:dev", actor: `local:user:dev+${profile}`, profile }),
    head: Effect.succeed(events.at(-1)?.cursor ?? "0"),
    poll: (filters, after) =>
      Effect.succeed({ events: matching(after, filters), cursor: events.at(-1)?.cursor ?? after }),
    wait: (filters, { after }) => {
      const [next] = matching(after, filters)
      if (next) return Effect.succeed(next)
      return Effect.never
    },
    posted: () => Effect.succeed(null),
    threadEvents: (id, options) =>
      Effect.succeed((options?.mentions ? mentions.get(`${id} ${options.mentions}`) : taskEvents.get(id)) ?? []),
    stateNotes: () => Effect.succeed(notes),
    tasks: () =>
      Effect.sync(
        () =>
          options.open ??
          [...threads.values()].map(({ message, replies }) => ({
            message,
            replies: replies.length,
            last: replies.at(-1) ?? null
          }))
      ),
    thread: (id) =>
      Effect.suspend(() => {
        if (refusedReads.has(id)) return Effect.fail(new BoardError({ operation: "thread", message: `refused #${id}` }))
        const found = threads.get(id)
        if (found) return Effect.succeed(found)
        return Effect.fail(new BoardError({ operation: "thread", code: "message_not_found", message: id }))
      }),
    reply: (_channel, id, text, options) =>
      Effect.suspend(() => {
        attempts.push(id)
        if (refusedWrites.has(id)) return Effect.fail(new BoardError({ operation: "reply", message: `refused #${id}` }))
        const key = options?.id
        if (key && keys.has(key))
          return Effect.fail(new BoardError({ operation: "reply", code: "duplicate_id", message: key }))
        if (key) keys.add(key)
        return Effect.succeed(post(id, profile, text, now))
      })
  } satisfies Partial<Board["Service"]>
  return {
    threads,
    notes,
    post,
    service,
    layer: Layer.mock(Board, service),
    attempts,
    refusedReads,
    refusedWrites,
    mentions,
    taskEvents
  }
}
