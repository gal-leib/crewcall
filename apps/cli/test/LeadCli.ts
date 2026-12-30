import { dirname } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { type Needs, WorkDir } from "@orchestration/agents/Checkouts"
import { BOARD_CLI, ReleaseClaim } from "@orchestration/agents/Claims"
import { GitHub } from "@orchestration/agents/GitHub"
import { Launches } from "@orchestration/agents/Launches"
import { layerAs, type LeadBoard } from "@orchestration/agents/LeadBoard"
import * as Lead from "@orchestration/agents/LeadSteps"
import type { Board } from "@orchestration/core"
import { State } from "@orchestration/core/State"
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect"
import { TestConsole } from "effect/testing"
import { program } from "../src/lead.ts"

/** `lead.sh ARGS` as the lead, in this process: its exit status and what it printed, through Effect's test services. */
export const runCli = (
  args: ReadonlyArray<string>,
  env: Record<string, string>,
  services?: Parameters<typeof program>[1]
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const code = yield* program(args, services)
      const out = (yield* TestConsole.logLines).join("\n")
      const err = (yield* TestConsole.errorLines).join("\n")
      return { code, out, err }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(BunServices.layer, TestConsole.layer, ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))
      )
    )
  )

/** A lead step as its MCP tool runs it on the Board at BOARD_URL: code 0 and its line, or 1 and why it was refused. */
export const runStep = <E>(
  step: Effect.Effect<string, E, Board | LeadBoard | Launches | ReleaseClaim | GitHub | Needs>,
  lead: {
    readonly profile: string
    readonly database: string
    /** Where the board CLI's saved claims are, when not the user's. */
    readonly configHome?: string
  },
  services = layerAs(lead.profile)
) => {
  const env = {
    BOARD_URL: process.env.BOARD_URL ?? "",
    XDG_CONFIG_HOME: lead.configHome ?? process.env.XDG_CONFIG_HOME ?? ""
  }
  const layer = Layer.mergeAll(
    services,
    Launches.layer.pipe(Layer.provide(State.layer(lead.database))),
    ReleaseClaim.layer(BOARD_CLI, Option.none()),
    Layer.mock(GitHub, {}),
    Layer.succeed(WorkDir, dirname(lead.database))
  ).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))), Layer.provideMerge(BunServices.layer))
  return Effect.runPromise(
    step.pipe(
      Effect.match({
        onSuccess: (out) => ({ code: 0, out, err: "" }),
        onFailure: (error) => ({ code: 1, out: "", err: String(error) })
      }),
      Effect.provide(layer)
    )
  )
}

/** A park as the park tool decodes it. */
export const park = (input: typeof Lead.ParkInput.Encoded, lead: Parameters<typeof runStep>[1]) =>
  runStep(Effect.flatMap(Schema.decodeEffect(Lead.ParkInput)(input), Lead.park), lead)
