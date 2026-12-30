import { Board } from "@orchestration/core"
import type { State } from "@orchestration/core/State"
import { CheckSnapshot, Said } from "@orchestration/core/state/Checks"
import { Cause, Effect, Match, MutableHashSet, Option, type Predicate, Schema, Semaphore } from "effect"
import type { WatcherOptions } from "../Watcher.ts"
import type { Roots } from "./Roots.ts"

export { Said }

const encodeState = Schema.encodeSync(CheckSnapshot)

const isAlert = Said.isAnyOf(["Owner", "Blocked", "Crashed"])
type Alert = Predicate.Refinement.Out<typeof isAlert>

const kindOf = Match.type<Alert>().pipe(
  Match.tagsExhaustive({ Owner: () => "NO PROFILE", Blocked: () => "BLOCKED", Crashed: () => "CRASHED" })
)

export type CheckStore = Pick<State["Service"], "readChecks" | "saveChecks">

/** Logs what fails in `effect` and goes on: one task's failure does not stop the others. */
export const logged =
  (log: WatcherOptions["log"]) =>
  <E>(what: string, effect: Effect.Effect<void, E>) =>
    effect.pipe(
      Effect.catchCause((cause) => Effect.sync(() => log("ERROR", `${what}: ${String(Cause.squash(cause))}`)))
    )

export const make = Effect.fnUntraced(function* (options: Pick<WatcherOptions, "log" | "state">, index: Roots) {
  const board = yield* Board
  const { log, state } = options
  const { roots, leadOf } = index
  const alerted = MutableHashSet.empty<Alert>()
  const loaded: typeof CheckSnapshot.Type =
    state === undefined ? { seen: [], alerted: [], panes: [] } : yield* state.readChecks.pipe(Effect.orDie)
  for (const said of loaded.panes) if (Said.guards.Blocked(said)) MutableHashSet.add(alerted, said)
  const lock = yield* Semaphore.make(1)
  let saved = JSON.stringify(encodeState(loaded))
  const remember = lock.withPermits(1)(
    Effect.gen(function* () {
      if (state === undefined) return
      const snapshot = {
        seen: [],
        alerted: [],
        panes: Array.from(alerted).filter(Said.guards.Blocked)
      }
      const text = JSON.stringify(encodeState(snapshot))
      if (text === saved) return
      yield* state.saveChecks(snapshot)
      saved = text
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => log("ERROR", `the checks' memory: ${String(Cause.squash(cause))}`))
      )
    )
  )

  // Marked as sent once posted: an alert the Board refused is written again on the next event that raises it. It
  // mentions the thread's lead (its wake= label, else the one its channel's note names); with none, it is logged.
  const alert = Effect.fnUntraced(function* (said: Alert, detail: string) {
    if (MutableHashSet.has(alerted, said)) return
    const task = said.task
    const kind = kindOf(said)
    const known = roots.get(task)
    const lead = known === undefined ? undefined : leadOf(known)
    if (known === undefined || lead === undefined) {
      log("ERROR", `no lead to tell of ${kind} on #${task}`)
      return
    }
    const text = `@[${known.principal}+${lead}] ${kind}: ${detail}`
    const options = Said.guards.Crashed(said)
      ? Option.match(said.launch, { onNone: () => ({}), onSome: (id) => ({ id }) })
      : {}
    yield* board.reply(known.channel, task, text, options)
    MutableHashSet.add(alerted, said)
    log("ALERT", kind, task, detail)
  })

  return { alerted, remember, alert, logged: logged(log) }
})

export type Told = Effect.Success<ReturnType<typeof make>>
