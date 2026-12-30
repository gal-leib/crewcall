/** The levels file (core's `Levels`) read and written, and what it gives a launch. */
import * as Path from "node:path"
import { Action, Allowance } from "@orchestration/core"
import type { Runtime } from "@orchestration/core/LaunchRecord"
import { type Entry, type Level, Levels } from "@orchestration/core/Levels"
import { Array, Effect, FileSystem, Option, Schema } from "effect"
import { atomicWriter } from "./AtomicWrite.ts"
import { type Installed, programs } from "./Programs.ts"
import { LeadError, refuse } from "./StepInputs.ts"

export * from "@orchestration/core/Levels"

export const decode = Schema.decodeEffect(Schema.fromJsonString(Levels), { onExcessProperty: "error" })

const fileIn = (home: string) => Path.join(home, ".config/orchestration/levels.json")

/** The levels as the file under `home` has them now: one that does not fit is refused, not half read. */
export const read = Effect.fnUntraced(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const file = fileIn(home)
  return yield* fs.readFileString(file).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")),
    Effect.flatMap(decode),
    Effect.mapError((cause) => new LeadError({ message: `cannot read the levels in ${file}: ${cause.message}`, cause }))
  )
})

export const write = Effect.fnUntraced(function* (home: string, levels: Levels) {
  const fs = yield* FileSystem.FileSystem
  const file = fileIn(home)
  const { "on-demand": onDemand, ...others } = yield* Schema.encodeEffect(Levels)(levels)
  // Left out while it is empty, as a release from before the Models page refuses an empty list.
  const encoded = levels["on-demand"].models.length === 0 ? others : { "on-demand": onDemand, ...others }
  yield* fs.makeDirectory(Path.dirname(file), { recursive: true })
  yield* atomicWriter(fs)(file, `${JSON.stringify(encoded, null, 2)}\n`)
})

/** What the director or the lead named for a worker, before its level's list. */
export interface Named {
  /** The director's pick at Start, which the list does not limit. */
  readonly byDirector: Option.Option<Runtime>
  readonly byLead: Option.Option<Runtime>
  readonly model: Option.Option<string>
}

export const isNamed = ({ byDirector, byLead, model }: Named) => [byDirector, byLead, model].some(Option.isSome)

const missing = (names: ReadonlyArray<Runtime>) => {
  const unique = Array.dedupe(names.map((one) => Action.runtimeName[one]))
  const who = unique.length > 1 ? `${unique.slice(0, -1).join(", ")} and ${unique.at(-1)}` : unique.join("")
  return `${who} ${unique.length === 1 ? "is" : "are"} not installed on this machine: change it in Settings.`
}

/** What a worker at `level` runs with: the entry the allowances put first, or the level's first of the CLI and model named. */
export const choose = Effect.fnUntraced(function* (
  levels: Levels,
  level: Level,
  named: Named,
  allowances: Allowance.Allowances,
  installed: Installed
) {
  const { effort, models: list } = levels[level]
  if (!Array.isReadonlyArrayNonEmpty(list)) return yield* refuse("nothing is on demand")
  const cli = Option.orElse(named.byDirector, () => named.byLead)
  const on = list.filter(({ runtime }) => installed[runtime])
  let models: ReadonlyArray<Entry> = list
  if (!isNamed(named)) {
    if (!Array.isArrayNonEmpty(on)) return yield* refuse(missing(list.map(({ runtime }) => runtime)))
    // One whose own command gives no number may be signed out: any other goes before it.
    const ready = on.filter(
      ({ runtime }) => "folder" in programs[runtime].allowance || Option.isSome(allowances[runtime])
    )
    models = [Allowance.firstOf(Array.isArrayNonEmpty(ready) ? ready : on, allowances)]
  }
  const allowed = models.filter(({ runtime }) => Option.getOrElse(cli, () => runtime) === runtime)
  const runtime = Option.orElse(
    Option.map(Array.head(allowed), (one) => one.runtime),
    () => named.byDirector
  )
  if (Option.isNone(runtime)) {
    const names = Array.dedupe(models.map((one) => Action.runtimeName[one.runtime])).join(" and ")
    return yield* refuse(`${level} work runs on ${names} only, as the director set it`)
  }
  const entry = Array.findFirst(
    allowed,
    ({ model }) => Option.isNone(named.model) || Option.contains(model, named.model.value)
  )
  // None for a model that is not in the list, or the director's CLI that is not.
  const chosen = Option.match(entry, {
    onNone: () => ({ runtime: runtime.value, model: named.model, effort }),
    onSome: (one) => ({ ...one, effort: Option.getOrElse(one.effort, () => effort) })
  })
  if (!installed[chosen.runtime]) return yield* refuse(missing([chosen.runtime]))
  return chosen
})
