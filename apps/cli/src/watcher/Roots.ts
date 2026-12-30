/**
 * The watcher's index of the Board: each thread's root as last read, the worker pane each task names, the lead each
 * channel's state note names, and the channel watched. `note` and `start` fill it; the rest of the watcher reads it.
 */

import { Launches } from "@orchestration/agents/Launches"
import { Board, Labels as Label } from "@orchestration/core"
import { type Labels, profileOf, type Task } from "@orchestration/core/Domain"
import { Effect, Option, Schedule } from "effect"
import type { WatcherOptions } from "../Watcher.ts"

/** A thread's root as the watcher keeps it: who wrote it, its labels and its task. */
export interface Root {
  readonly id: string
  readonly channel: string
  readonly labels: Labels
  readonly principal: string | undefined
  readonly task: Task | null | undefined
}

export const rootOfMessage = (message: {
  readonly id: string
  readonly channel: string
  readonly labels?: Labels | undefined
  readonly by?: { readonly principal: string } | undefined
  readonly task?: Task | null | undefined
}): Root => ({
  id: message.id,
  channel: message.channel,
  labels: message.labels ?? {},
  principal: message.by?.principal,
  task: message.task
})

const unknownRoot = (id: string): Root => ({ id, channel: "", labels: {}, principal: undefined, task: undefined })

export const make = Effect.fnUntraced(function* (options: Pick<WatcherOptions, "log">) {
  const board = yield* Board
  const launches = yield* Launches
  const { log } = options

  const roots = new Map<string, Root>()
  const workers = new Map<string, string>() // pane -> task
  const leadOfChannel = new Map<string, string>() // channel -> the lead its state note names
  let only: string | undefined // the one channel watched, if one

  // A task's pane= names its worker (and no other pane works on it).
  const note = (root: Root) => {
    roots.set(root.id, root)
    const named = Label.wake(root.labels)
    if (Label.isStateCurrent(root.labels) && named !== undefined) leadOfChannel.set(root.channel, named)
    const pane = Label.pane(root.labels)
    for (const [known, task] of workers)
      if (task === root.id && known !== pane) {
        workers.delete(known)
      }
    if (pane !== undefined && root.task) workers.set(pane, root.id)
  }

  // A thread as it stands now; a read that keeps failing fails, and nothing is cached from it.
  const read = (id: string) =>
    board.thread(id).pipe(
      Effect.map((thread) => rootOfMessage(thread.message)),
      Effect.retry({ times: 3, schedule: Schedule.exponential("200 millis") })
    )

  const root = Effect.fnUntraced(function* (id: string) {
    const known = roots.get(id)
    if (known !== undefined) return known
    const fresh = yield* read(id).pipe(Effect.option)
    if (fresh._tag === "None") {
      log("ERROR", `cannot read thread #${id}: not cached, read again at its next event`)
      return unknownRoot(id)
    }
    note(fresh.value)
    return fresh.value
  })

  // A thread's lead: its wake= label, else the one its channel's state note names.
  const leadOf = (root: { readonly labels: Labels; readonly channel: string }) =>
    Label.wake(root.labels) ?? leadOfChannel.get(root.channel)

  // The pane's launch, else the current claim; the launch's runtime, else the app the pane reports.
  const launchOf = (root: Root) => launches.record(Label.paneOf(root.labels))
  const workerProfile = Effect.fnUntraced(function* (root: Root) {
    const launch = yield* launchOf(root)
    return Option.match(launch, {
      onNone: () => profileOf(root.task?.claim?.actor),
      onSome: ({ profile }) => profile
    })
  })
  // The open tasks, as the sweep and `tend` read them each minute.
  const openTasks = Effect.suspend(() =>
    board.tasks({ ...(only === undefined ? {} : { channel: only }), state: "open" })
  )

  /** Rebuilds the index from the open tasks and the state notes. */
  const start = Effect.fnUntraced(function* (channel?: string) {
    only = channel
    const tasks = yield* board.tasks({ ...(channel === undefined ? {} : { channel }), state: "open" })
    for (const task of tasks) note(rootOfMessage(task.message))
    const notes = yield* board.stateNotes(channel)
    for (const stateNote of notes) note(rootOfMessage(stateNote))
  })

  return {
    roots,
    workers,
    note,
    read,
    root,
    leadOf,
    workerProfile,
    openTasks,
    start,
    channel: () => only
  }
})

export type Roots = Effect.Success<ReturnType<typeof make>>
