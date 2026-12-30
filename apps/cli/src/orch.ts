import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, Layer, Match, Runtime } from "effect"
import { CliOutput, Command } from "effect/cli"
import { deploy } from "./Deploy.ts"
import { Stopped } from "./MaintenanceCommand.ts"
import { trial } from "./TrialMerge.ts"

const orch = Command.make("orch").pipe(Command.withSubcommands([trial, deploy]))
const presenter = CliOutput.layerPresenter({
  present: Match.type<CliOutput.Presenter.Event>().pipe(
    Match.when({ reason: "Implicit" }, () => Effect.void),
    Match.orElse(CliOutput.defaultPresenter.present)
  )
})
const refuse = (message: string, code = 3) => Console.error(message).pipe(Effect.andThen(new Stopped({ code })))

const main = (args: ReadonlyArray<string>) => {
  const program = Command.runWith(orch, { version: "1", renderErrors: false })(args).pipe(
    Effect.catchTags({
      ShowHelp: () => {
        const usage = Match.value(args[0]).pipe(
          Match.when("trial-merge", () => "trial-merge.sh [--test PATH]... PR..."),
          Match.when("deploy", () => "deploy.sh [--dry-run] [--to COMMIT]"),
          Match.orElse(() => "orch <trial-merge|deploy>")
        )
        return refuse(`usage: ${usage}`, 2)
      },
      CommandFailed: (error) => refuse(error.output.trimEnd() || error.message, error.code),
      ConfigError: (error) => refuse(error.message),
      PlatformError: (error) => refuse(error.message)
    }),
    Effect.provide(Layer.merge(presenter, BunServices.layer))
  )
  let terminated = false
  process.once("SIGTERM", () => {
    terminated = true
  })
  BunRuntime.runMain(program, {
    disableErrorReporting: true,
    teardown: (exit, finish) => Runtime.defaultTeardown(exit, (code) => finish(terminated && code === 130 ? 143 : code))
  })
}

main(process.argv.slice(2))
