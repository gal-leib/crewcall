import { endsWithToken } from "@orchestration/agents/Copies"
import { Launches } from "@orchestration/agents/Launches"
import { type EndState, isEnded, type ProcessState, processStateOf, Rex, RexEvent } from "@orchestration/agents/Rex"
import { Board, Labels as Label } from "@orchestration/core"
import { actorOf, isClaimed, isReady, profileOf, type ThreadSummary } from "@orchestration/core/Domain"
import type { RexSessionId } from "@orchestration/core/Ids"
import { isPane, type Pane } from "@orchestration/core/LaunchRecord"
import { keysOf } from "@orchestration/core/PostKey"
import { deliberateExit, Launch } from "@orchestration/core/state/Launches"
import { DateTime, Duration, Effect, Equal, MutableHashMap, MutableHashSet, Option } from "effect"
import { Leases } from "../Leases.ts"
import type { WatcherOptions } from "../Watcher.ts"
import { type Root, rootOfMessage, type Roots } from "./Roots.ts"
import { Said, type Told } from "./Told.ts"

export const make = Effect.fnUntraced(function* (
  options: Pick<WatcherOptions, "log" | "lease" | "boardUrl" | "hasCopy" | "credentials">,
  index: Roots,
  said: Told
) {
  const rex = yield* Rex
  const launches = yield* Launches
  const leases = yield* Leases
  const { log } = options
  const lease = Duration.fromInputUnsafe(options.lease ?? "15 minutes")
  const { roots, workers, note, read, workerProfile, openTasks } = index
  const { alerted, remember, alert, logged } = said

  // The pane's task as it stands now, when it still names the pane: one it moved off is not its worker any more.
  const current = Effect.fnUntraced(function* (taskId: string, pane: string) {
    const fresh = Option.getOrUndefined(yield* read(taskId).pipe(Effect.option))
    if (fresh !== undefined) note(fresh)
    const task = fresh ?? roots.get(taskId)
    return task !== undefined && Label.pane(task.labels) === pane ? task : undefined
  })

  const pastPrompt = (task: string) => MutableHashSet.remove(alerted, Said.cases.Blocked.make({ task }))

  // The root record's state a worker pane reported (a child's says nothing more).
  const onState = Effect.fnUntraced(function* (taskId: string, pane: string, state: string) {
    if ((yield* current(taskId, pane)) === undefined) return
    if (state !== "blocked") return pastPrompt(taskId)
    yield* alert(
      Said.cases.Blocked.make({ task: taskId }),
      `worker pane ${pane} is at a prompt; it is the director's to answer`
    )
  })

  const board = yield* Board
  const key = keysOf("monitor")
  const unanswered = new Set<string>()
  const probe = (pane: string) =>
    processStateOf(rex, pane).pipe(
      Effect.tap(() => Effect.sync(() => unanswered.delete(pane))),
      Effect.catch((error) =>
        Effect.sync((): ProcessState => {
          if (!unanswered.has(pane))
            log("ERROR", `rex did not answer for ${pane}: ${error.message.slice(-200)}; its lease is left as it is`)
          unanswered.add(pane)
          return "unknown"
        })
      )
    )
  // Rex can report a close in the source session while moving a block to another session.
  const missing = (pane: Pane) =>
    rex.sessionOf(pane).pipe(
      Effect.timeout("2 seconds"),
      Effect.as(false),
      Effect.catchReason("RexError", "NotFound", () => Effect.succeed(true))
    )

  const checkExit = Effect.fnUntraced(function* (
    id: string,
    pane: string,
    seenAt: DateTime.Utc,
    result: typeof EndState.Type | "shell"
  ) {
    // An exit is reported only when the watcher and the launch name the same Board.
    if (Option.isNone(options.boardUrl)) return
    const boardUrl = options.boardUrl.value
    const record = yield* launches.record(Option.liftPredicate(pane, isPane))
    if (Option.isNone(record) || !Launch.guards.worker(record.value)) return
    const worker = record.value
    if (worker.task !== id || worker.env.BOARD_URL !== boardUrl || deliberateExit(seenAt)(worker)) return
    const launch = key("exit", boardUrl, id, pane, DateTime.formatIso(worker.opened_at))
    const notice = Said.cases.Crashed.make({ task: id, launch: Option.some(launch) })
    // A notice can already have landed while the process scan was inconclusive.
    const candidate = Option.all({
      store: options.credentials,
      hash: worker.token_hash,
      session: worker.rex_session
    }).pipe(Option.filter(() => result === "stopped" && endsWithToken(worker)))
    const sent = MutableHashSet.has(alerted, notice)
    if (sent && Option.isNone(candidate)) return
    if (result === "absent") {
      const gone = yield* missing(worker.block)
      if (!gone) return
      yield* Effect.sleep("1 second")
      const stillGone = yield* missing(worker.block)
      if (!stillGone) return
    }
    const { principal } = yield* board.me
    const { message } = yield* board.thread(id)
    note(rootOfMessage(message))
    const task = message.task
    const actor = actorOf(principal, worker.profile)
    if (
      message.deleted ||
      message.id !== id ||
      message.channel !== worker.channel ||
      Label.pane(message.labels) !== pane ||
      Label.isLater(message.labels) ||
      Label.isAskOwner(message.labels) ||
      !task ||
      Option.exists(Option.fromNullOr(task.for), (reserved) => reserved !== actor) ||
      !(isReady(task) || (isClaimed(task) && task.claim?.actor === actor))
    )
      return
    const token = yield* Option.match(candidate, {
      onNone: () => Effect.succeedNone,
      onSome: ({ store, hash }) =>
        store.token(hash).pipe(
          Effect.tapError(() => Effect.sync(() => log("ERROR", `cannot read token for #${id} ${pane}`))),
          Effect.orElseSucceed(Option.none)
        )
    })
    const copy = yield* options.hasCopy(worker).pipe(Effect.option)
    if (Option.contains(copy, true)) return
    // The worker may be suspended in its shell.
    if (result === "shell" && Option.isNone(copy)) return
    if (!sent && Option.isNone(copy)) log("WARN", `cannot rule out another process for #${id} ${pane}`)
    const last = yield* probe(pane)
    if (last !== result) return
    let session = Option.none<RexSessionId>()
    if (Option.isSome(token) && Option.contains(copy, false))
      session = yield* rex.sessionOf(worker.block).pipe(Effect.timeout("2 seconds"), Effect.option)
    // The scan and final Rex probe can outlive a hold, assignment or pane change.
    const fresh = yield* board.thread(id)
    note(rootOfMessage(fresh.message))
    if (!Equal.equals(message, fresh.message)) return
    const open = yield* launches.openForTask(worker.task)
    const same = open.filter((row) => row.env.BOARD_URL === boardUrl)
    const [current] = same
    const now = yield* DateTime.now
    if (same.length !== 1 || !current || !Equal.equals(worker, current) || deliberateExit(now)(current)) return
    if (Option.isSome(candidate) && Option.isSome(token) && Option.contains(session, candidate.value.session)) {
      yield* logged(
        `retire #${id} ${pane}`,
        Effect.gen(function* () {
          const done = yield* candidate.value.store.retireWorkerToken(worker, token.value)
          if (done) log("RETIRED", id, pane)
        })
      )
    }
    if (sent) return
    pastPrompt(id)
    yield* alert(
      notice,
      `worker pane ${pane} exited. Inspect #${id} and verify no worker is still running before any resume or relaunch. If uncertain, ask the director`
    )
  })

  const inspect = Effect.fnUntraced(function* (id: string, pane: string, seenAt: DateTime.Utc) {
    const result = yield* probe(pane)
    if (isEnded(result)) yield* checkExit(id, pane, seenAt, result)
    return result
  })

  /** One Rex event: a worker pane's program changing state, exiting, or its pane closing. */
  const onRex = Effect.fnUntraced(function* (event: RexEvent, received: Option.Option<DateTime.Utc> = Option.none()) {
    const taskId = RexEvent.guards.Other(event) ? undefined : workers.get(event.block)
    if (taskId === undefined) return
    const at = yield* DateTime.now
    yield* RexEvent.match(event, {
      Other: () => Effect.void,
      StatusChanged: ({ block, id, record }) => (id ? Effect.void : onState(taskId, block, record.state)),
      Ended: ({ block }) =>
        Effect.asVoid(
          inspect(
            taskId,
            block,
            Option.getOrElse(received, () => at)
          )
        )
    })
  })

  // A live worker's claim is renewed, as the worker, once a third of the lease has passed. A claim read with no time
  // runs, as far as the watcher knows, a lease from its last renew here (`renewed`).
  // A claim, its task and actor -> when the watcher last renewed it.
  const renewed = MutableHashMap.empty<{ readonly task: string; readonly actor: string }, number>()
  const renew = Effect.fnUntraced(function* (root: Root, pane: string, now: number) {
    const claim = root.task?.claim
    const profile = profileOf(claim?.actor)
    if (claim == null || profile === undefined) return
    // Only the worker's own claim: a lead's moment's claim to complete it is not the pane's.
    if (profile === Label.wake(root.labels)) return
    const worker = yield* workerProfile(root)
    if (profile !== worker) return
    const held = { task: root.id, actor: claim.actor }
    const span = Duration.toMillis(lease)
    const until =
      claim.until === undefined
        ? Option.getOrElse(MutableHashMap.get(renewed, held), () => 0) + span
        : Date.parse(claim.until)
    if (until - now > (span * 2) / 3) return
    const done = yield* leases.renew(root.id, profile, lease)
    if (!done.ok) return log("ERROR", `renew #${root.id} as ${profile}: ${done.stderr.slice(-200)}`)
    MutableHashMap.set(renewed, held, now)
    log("RENEW", root.id, profile, pane, Duration.format(lease))
  })

  /** When each pane was first found at a shell, in millis: Rex may still be resuming the worker from it. */
  const shells = new Map<string, number>()

  const tendOne = Effect.fnUntraced(function* (root: Root, pane: string, now: number) {
    if (!root.task || !(isReady(root.task) || isClaimed(root.task))) return void shells.delete(pane)
    const status = yield* inspect(root.id, pane, DateTime.makeUnsafe(now))
    if (status === "alive" && isClaimed(root.task)) yield* renew(root, pane, now)
    if (status !== "shell") return void shells.delete(pane)
    const since = shells.get(pane) ?? now
    shells.set(pane, since)
    if (now - since >= Duration.toMillis("30 seconds"))
      yield* checkExit(root.id, pane, DateTime.makeUnsafe(now), status)
  })

  const tend = Effect.fnUntraced(function* (now: number, listed?: ReadonlyArray<ThreadSummary>) {
    const open = listed ?? (yield* openTasks)
    const ids = new Set(open.map((task) => task.message.id))
    yield* Effect.forEach(
      open,
      (task) => {
        const root = rootOfMessage(task.message)
        note(root)
        const pane = Label.pane(root.labels)
        return pane === undefined ? Effect.void : logged(`tend #${root.id}`, tendOne(root, pane, now))
      },
      { concurrency: 4, discard: true }
    )
    for (const said of Array.from(alerted)) if (!ids.has(said.task)) MutableHashSet.remove(alerted, said)
    for (const held of Array.from(MutableHashMap.keys(renewed)))
      if (!ids.has(held.task)) MutableHashMap.remove(renewed, held)
    yield* remember
  })

  return { onRex, tend }
})

export type PaneWatch = Effect.Success<ReturnType<typeof make>>
