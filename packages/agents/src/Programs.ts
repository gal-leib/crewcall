/** Every program, and the models each can run, as it lists them itself, so no model is named in our code. */
import * as Path from "node:path"
import { Runtime } from "@orchestration/core/LaunchRecord"
import type { Program as Listed } from "@orchestration/core/Levels"
import * as Core from "@orchestration/core/Program"
import { Effect, FileSystem, Option, Record } from "effect"
import { ChildProcessSpawner } from "effect/process"
import type { Settings } from "./Launch.ts"
import type { Homes, Program } from "./Program.ts"
import { antigravity } from "./programs/antigravity.ts"
import { claude } from "./programs/claude.ts"
import { codex } from "./programs/codex.ts"
import { runWithError } from "./Run.ts"
import { LeadError } from "./StepInputs.ts"

export const programs: Readonly<Record<Runtime, Program>> = { claude, codex, antigravity }

export type Installed = Readonly<Record<Runtime, boolean>>

// Where they install themselves, first as in a lead's PATH; the app's has none.
const pathOf = (from: Homes & Pick<Settings, "panePath">) => `${Path.join(from.home, ".local/bin")}:${from.panePath}`

export const installed = (from: Homes & Pick<Settings, "panePath">): Installed =>
  Record.map(Core.programs, ({ command }) => Bun.which(command, { PATH: pathOf(from) }) !== null)

/** What a program's own command says, as `args` ask it. */
export const ask = Effect.fnUntraced(function* (
  runtime: Runtime,
  { args, input }: { readonly args: ReadonlyArray<string>; readonly input?: string },
  from: Homes & Pick<Settings, "panePath">
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const PATH = pathOf(from)
  const { out } = yield* runWithError(
    spawner,
    Core.programs[runtime].command,
    args,
    { limit: "20 seconds", checkExit: true, env: { PATH }, extendEnv: true, ...(input && { input }) },
    (failure) => new LeadError(failure)
  )
  return out
})

/** Every CLI's models; one that does not list them has none, and the reason is in the log. */
export const list = Effect.fnUntraced(function* (from: Homes & Pick<Settings, "panePath">) {
  const fs = yield* FileSystem.FileSystem
  return yield* Effect.forEach(
    Runtime.literals,
    Effect.fnUntraced(
      function* (runtime) {
        const { models } = programs[runtime]
        const { settings, parse, read } = models
        const out = yield* ask(runtime, models, from)
        // None too when its settings cannot be read, as the CLI then has its default.
        const set = yield* Effect.fromOption(settings(from)).pipe(
          Effect.flatMap((file) => fs.readFileString(file)),
          Effect.map((text) => Option.flatMap(parse(text), ({ model }) => model)),
          Effect.orElseSucceed(() => Option.none<string>())
        )
        return yield* read(out, set)
      },
      (effect, runtime) =>
        effect.pipe(
          Effect.tapError((error) => Effect.logWarning(`${runtime} did not list its models`, error)),
          Effect.orElseSucceed(() => ({ models: Option.none(), standard: Option.none() })),
          Effect.map((models): Omit<Listed, "allowance" | "installed"> => ({ runtime, ...models }))
        )
    ),
    { concurrency: "unbounded" }
  )
})
