/**
 * The director's alert that a CLI's usage limit is reached: one task per limit, waiting on them, which the watcher's sweep
 * keeps in step with the agents that stopped on it. It has no `wake=`: the leads are stopped too. Only Claude's hooks
 * say that a turn failed on a limit.
 */
import type { LeadBoard } from "@orchestration/agents/LeadBoard"
import { Action, type Board, Labels, Time, Wake } from "@orchestration/core"
import type { ThreadSummary } from "@orchestration/core/Domain"
import { keysOf } from "@orchestration/core/PostKey"
import type { State } from "@orchestration/core/State"
import type { Stopped } from "@orchestration/core/state/Limits"
import { Job } from "@orchestration/core/state/Listeners"
import { Array, DateTime, Duration, Effect, Option, Record } from "effect"
import { retryEvery } from "./UsageLimit.ts"
import type { WatcherOptions } from "./Watcher.ts"
import { logged } from "./watcher/Told.ts"

const key = keysOf("monitor")
const { claude, codex } = Action.runtimeName

/** Whether the limit still stands: to its reset, or for an hour when unknown: its agent has tried again by then. */
const stands = ({ limit, at }: Stopped, now: DateTime.Utc) =>
  DateTime.isGreaterThan(
    Option.getOrElse(limit.until, () => DateTime.addDuration(at, Duration.hours(1))),
    now
  )

/** The limit as the alert's `limit=` label names it. */
const nameOf = ({ limit: { name, until } }: Stopped) =>
  `${name}, ${Option.match(until, { onNone: () => "reset unknown", onSome: DateTime.formatIso })}`

/** The whole alert in its title, the one text of it that Today shows and an edit can bring in step. */
const textOf = (agents: Array.NonEmptyReadonlyArray<Stopped>, zone: string) => {
  const { name, until } = agents[0].limit
  const { time, retries } = Option.match(Option.map(until, DateTime.formatIso), {
    onNone: () => ({
      time: "an unknown time",
      retries: `Trying again every ${Duration.toMinutes(retryEvery)} minutes`
    }),
    onSome: (at) => ({ time: `${Time.dayOf(at, zone)}, ${Time.timeOf(at, zone)}`, retries: "Stopped until then" })
  })
  const names = agents.map(({ profile }) => profile).join(", ")
  return `${claude}'s ${name} is used up until ${time}. ${codex} can take new work. ${retries}: ${names}`
}

export const make = (
  board: Pick<Board["Service"], "thread">,
  writes: Pick<LeadBoard["Service"], "profile" | "createTask" | "edit" | "complete">,
  limits: State["Service"]["limits"],
  zone: string,
  log: WatcherOptions["log"]
) => {
  const channelOf = Job.match({
    Lead: ({ channels }) => Effect.fromOption(Array.head(channels)),
    Worker: ({ task }) => Effect.map(board.thread(task), ({ message }) => message.channel)
  })

  const post = Effect.fnUntraced(function* (name: string, { job, limit }: Stopped, text: string, now: DateTime.Utc) {
    const channel = yield* channelOf(job)
    const labels = { ask: "owner", limit: name, ...Labels.taskFormat }
    // The same reset is the same alert, even once closed. With none known, a stop in another hour is another.
    const episode = Option.isSome(limit.until) ? "" : DateTime.formatIso(DateTime.startOf(now, "hour"))
    const { id, task } = yield* writes.createTask(channel, text, labels, key("limit", channel, name, episode))
    // One the director closed is there still.
    if (task && !Wake.finished(task.state)) log("ALERT", "LIMIT", id, text)
  })

  /** A sweep on the open tasks it read. What fails is due again on the next one. */
  return (open: ReadonlyArray<ThreadSummary>, millis: number) =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe(millis)
      const stopped = yield* limits.stopped
      const standing = Array.groupBy(
        stopped.filter((one) => stands(one, now)),
        nameOf
      )
      const alerts = new Map(
        open
          .filter(({ message }) => message.by.profile === writes.profile)
          .flatMap(({ message }) =>
            Option.toArray(Option.map(Labels.limitOf(message.labels), (name) => [name, message] as const))
          )
      )
      for (const [name, message] of alerts)
        if (Option.isNone(Record.get(standing, name)))
          yield* logged(log)(name, writes.complete(message.id, "No agent waits for it any more.", Option.none()))
      for (const [name, agents] of Object.entries(standing)) {
        const text = textOf(agents, zone)
        const raised = Option.fromUndefinedOr(alerts.get(name))
        if (Option.isNone(raised)) yield* logged(log)(name, post(name, agents[0], text, now))
        else if (raised.value.text !== text) yield* logged(log)(name, writes.edit(raised.value.id, text))
      }
    }).pipe((sweep) => logged(log)("the usage limits", sweep))
}
