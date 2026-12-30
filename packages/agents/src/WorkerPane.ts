import { Board, Domain, Labels } from "@orchestration/core"
import { RexSessionId } from "@orchestration/core/Ids"
import { Pane } from "@orchestration/core/Pane"
import { State } from "@orchestration/core/State"
import { Launch, type TokenWhere } from "@orchestration/core/state/Launches"
import { Array, Effect, Option, Schema } from "effect"
import type { WorkerLaunch } from "./Launch.ts"
import { LeadBoard } from "./LeadBoard.ts"
import { BoardId, fromBoard, LeadError, refuse, WorkerProfile } from "./StepInputs.ts"

const target = {
  task: BoardId.annotate({ description: "your worker's task ID" }),
  pane: Pane.annotate({ description: "the exact pane= on the task you read, including block:" })
}
export const ResumeInput = Schema.Struct({
  ...target,
  session: Schema.OptionFromOptionalKey(RexSessionId).pipe(
    Schema.annotateEncoded({
      description:
        "full destination Rex session ID from rex ls --json --short=false. Omit to reuse the recorded session"
    })
  )
}).annotate({
  description:
    "Resume a crashed worker with its saved context. Leave held tasks alone until released. Never replaces a running pane."
})
export const CloseInput = Schema.Struct(target).annotate({
  description:
    "Close a finished task's worker at rest. Never closes a replacement. On a completed task it then removes the clean " +
    "checkouts accept left, and says which stay and why."
})

const unreadable = (cause: unknown) => new LeadError({ message: "cannot verify the worker's launch", cause })

/** A launch may already be recorded when the Board label write fails. Check by task as well as by profile. */
export const inspect = Effect.fnUntraced(function* (caller: TokenWhere, root: Domain.Message, worker: WorkerLaunch) {
  const { launches } = yield* State
  const open = yield* launches.openForTask(worker.task).pipe(Effect.mapError(unreadable))
  const sameBoard = open.filter((row) => row.env.BOARD_URL === caller.board)
  const labelled = Option.fromUndefinedOr(Labels.pane(root.labels))
  const existing = Array.head(sameBoard)
  if (Option.isSome(existing)) {
    const row = existing.value
    if (
      sameBoard.length !== 1 ||
      row.profile !== worker.profile ||
      row.channel !== caller.channel ||
      row.runtime !== worker.runtime ||
      Option.exists(labelled, (pane) => pane !== row.block)
    )
      return yield* refuse(`#${worker.task} already has a different worker. Read its pane before recovering it`)
    return Option.some(row.block)
  }
  if (Option.isSome(labelled))
    return yield* refuse(`#${worker.task} has a pane. Check it before starting another worker`)
  const other = yield* launches.openOf(worker.profile).pipe(Effect.mapError(unreadable))
  if (Option.isSome(other)) return yield* refuse(`${worker.profile} already has an open launch`)
  return Option.none<Pane>()
})

/**
 * The launch a follow-up resumes: the newest worker launch of the finished task `earlier` on the caller's Board,
 * closed, with a saved session, of `profile`, and no open launch of that session in our records.
 */
export const follows = Effect.fnUntraced(function* (
  caller: TokenWhere,
  earlier: BoardId,
  next: BoardId,
  profile: WorkerProfile
) {
  const { launches } = yield* State
  const workers = yield* launches.workersOfTask(earlier).pipe(Effect.mapError(unreadable))
  const prior = yield* Option.match(
    Array.findFirst(workers, (row) => row.env.BOARD_URL === caller.board),
    { onNone: () => refuse(`#${earlier} has no worker launch on record`), onSome: Effect.succeed }
  )
  if (Option.isNone(prior.closed_at))
    return yield* refuse(`#${earlier}'s worker in ${prior.block} is still open: close it first`)
  if (Option.isNone(prior.agent_session))
    return yield* refuse(`#${earlier}'s worker in ${prior.block} has no saved session: launch a new worker`)
  if (prior.profile !== profile) return yield* refuse(`a follow-up of #${earlier} runs as its worker ${prior.profile}`)
  const session = prior.agent_session.value
  const open = yield* launches.openOfSession(session).pipe(Effect.mapError(unreadable))
  // The follow-up's own launch, recorded by an earlier try of this start, is left to `inspect`.
  const own = Option.exists(
    open,
    (row) =>
      Launch.guards.worker(row) && row.task === next && row.profile === profile && row.env.BOARD_URL === caller.board
  )
  if (Option.isSome(open) && !own)
    return yield* refuse(`session ${session} of #${earlier} is open in ${open.value.block}`)
  return prior
})

export type Operation = ["resume", typeof ResumeInput.Type] | ["close", typeof CloseInput.Type]

export const resolve = Effect.fn("WorkerPane.resolve")(function* (caller: TokenWhere, [operation, input]: Operation) {
  const board = yield* Board
  const { launches } = yield* State
  const { message: root } = yield* board.thread(input.task)
  const task = root.task
  if (
    !task ||
    root.deleted ||
    root.re !== null ||
    root.channel !== caller.channel ||
    Labels.leadOf(root.channel, root.labels) !== caller.profile
  )
    return yield* refuse(`#${input.task} is not your task in ${caller.channel}`)
  if (Labels.pane(root.labels) !== input.pane)
    return yield* refuse(`#${input.task}'s pane changed. Read the task again`)
  const record = yield* launches
    .ofPane(input.pane)
    .pipe(Effect.mapError(unreadable), Effect.map(Option.filter(Launch.guards.worker)))
  if (
    Option.isNone(record) ||
    !Schema.is(WorkerProfile)(record.value.profile) ||
    record.value.task !== input.task ||
    record.value.channel !== caller.channel ||
    record.value.env.BOARD_URL !== caller.board
  )
    return yield* refuse(`${input.pane} is not the recorded worker for #${input.task} on this Board`)
  const worker = record.value
  if (operation === "close") {
    if (Domain.openTaskStates.has(task.state)) return yield* refuse("finish the task before closing its worker")
    return Option.some(worker)
  }
  const { principal } = yield* board.me
  if (
    Option.exists(Option.fromNullOr(task.for), (actor) => actor !== Domain.actorOf(principal, worker.profile)) ||
    Labels.isLater(root.labels) ||
    Labels.isAskOwner(root.labels) ||
    !(
      Domain.isReady(task) ||
      (Domain.isClaimed(task) && task.claim?.actor === Domain.actorOf(principal, worker.profile))
    )
  )
    return yield* refuse(`#${input.task} is ${task.state}. Leave its context intact and resume after release`)
  const open = yield* launches.openForTask(input.task).pipe(Effect.mapError(unreadable))
  const sameBoard = open.filter((row) => row.env.BOARD_URL === caller.board)
  const replacement = Option.filter(Array.head(sameBoard), (row) => row.block !== worker.block)
  if (sameBoard.length > 1) return yield* refuse("several workers are open on this task")
  if (Option.isSome(replacement)) {
    const current = replacement.value
    // A resume can commit the replacement and lose its label write. Repair only the same bound session.
    if (
      Option.isNone(worker.closed_at) ||
      current.channel !== worker.channel ||
      current.profile !== worker.profile ||
      !Option.exists(worker.agent_session, (id) => Option.contains(current.agent_session, id))
    )
      return yield* refuse("another worker is open on this task")
    const lead = yield* LeadBoard
    yield* lead.label(input.task, { set: { pane: current.block }, if: { pane: input.pane } })
    return Option.none<typeof worker>()
  }
  const newest = yield* launches.newestOf(worker.profile).pipe(Effect.mapError(unreadable))
  if (!Option.exists(newest, (row) => row.block === input.pane))
    return yield* refuse("a newer launch exists for this profile. Check its pane before resuming")
  return Option.some(worker)
}, fromBoard)
