/** The Models page's server side: the levels file, and what each CLI lists. */
import * as Allowances from "@orchestration/agents/Allowances"
import { settings } from "@orchestration/agents/Launch"
import * as Levels from "@orchestration/agents/Levels"
import * as Programs from "@orchestration/agents/Programs"
import { BoardError } from "@orchestration/core/BoardError"
import { Runtime } from "@orchestration/core/Ids"
import { Array, Context, DateTime, Effect, Equal, type FileSystem, Layer, Option, Ref, Semaphore } from "effect"
import type { ChildProcessSpawner } from "effect/process"

const refuse = (message: string) => Effect.fail(new BoardError({ operation: "levels", message }))

type Read = Effect.Effect<Levels.Levels, BoardError>

export class Models extends Context.Service<
  Models,
  {
    readonly levels: Read
    readonly save: (save: Levels.Save) => Read
    readonly programs: Effect.Effect<ReadonlyArray<Levels.Program>>
  }
>()("app/server/Models") {
  static readonly live = (readOnly: boolean) =>
    Layer.effect(
      Models,
      Effect.gen(function* () {
        const env = yield* settings
        const context = yield* Effect.context<FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>()
        const levels = Levels.read(env.home).pipe(
          Effect.catch(({ message }) => refuse(message)),
          Effect.provide(context)
        )
        const lock = yield* Semaphore.make(1)
        // One at a time, over the levels its page had read: none is lost, and a file that cannot be read stays as it is.
        const save = ({ read, levels: next }: Levels.Save) =>
          Effect.gen(function* () {
            if (!Equal.equals(yield* levels, read))
              return yield* refuse("they changed after this page read them. Here they are now: try again.")
            yield* Levels.write(env.home, next)
            return next
          }).pipe(
            Effect.catch(({ message }) => refuse(message)),
            Effect.provide(context),
            lock.withPermits(1)
          )
        return Models.of({
          levels,
          save: readOnly ? () => refuse("this copy only reads.") : save,
          programs: Effect.all([Allowances.read(env, Runtime.literals), Programs.list(env)], { concurrency: 2 }).pipe(
            Effect.map(([left, listed]) => {
              const on = Programs.installed(env)
              return listed.map((one) => ({ ...one, allowance: left[one.runtime], installed: on[one.runtime] }))
            }),
            Effect.provide(context)
          )
        })
      })
    )

  /** Sample pages keep their own levels, until the server stops. */
  static readonly sample = Layer.effect(
    Models,
    Effect.gen(function* () {
      const levels = yield* Ref.make(Levels.standingLevels)
      return Models.of({
        levels: Ref.get(levels),
        save: (save) => Ref.updateAndGet(levels, () => save.levels),
        programs: Effect.succeed(samplePrograms)
      })
    })
  )
}

const sampleProgram = (
  runtime: Levels.Program["runtime"],
  names: ReadonlyArray<string>,
  left: number
): Levels.Program => ({
  runtime,
  allowance: Option.some({
    week: { left, ahead: 30, resets: DateTime.makeUnsafe("2026-01-08T09:00:00Z") },
    hours: Option.none()
  }),
  models: Option.some(names.map((name) => ({ id: name.toLowerCase(), name, efforts: Levels.Effort.literals }))),
  standard: Option.map(Array.head(names), (name) => name.toLowerCase()),
  installed: true
})
const samplePrograms = [
  sampleProgram("claude", ["Alder", "Birch", "Cedar", "Elm", "Fir", "Hazel"], 41),
  sampleProgram("codex", ["North", "East", "South", "West", "Zenith"], 90),
  sampleProgram("antigravity", ["Ash", "Beech"], 60)
]
