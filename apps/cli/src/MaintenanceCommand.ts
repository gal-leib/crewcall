import { type Ran, run, type RunOptions } from "@orchestration/agents/Run"
import { Console, Effect, Runtime, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"

export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", {
  message: Schema.String,
  code: Schema.Int,
  output: Schema.String
}) {}

export class Stopped extends Schema.TaggedError<Stopped>()("Stopped", { code: Schema.Int }) {
  override get [Runtime.errorExitCode]() {
    return this.code
  }
}

export const commands = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return (
    cwd: string,
    bin: string,
    args: ReadonlyArray<string>,
    {
      combined,
      ...settings
    }: Partial<Pick<RunOptions, "limit" | "detached" | "env" | "extendEnv">> & { readonly combined?: true } = {}
  ) => {
    const cmd = combined ? "/bin/sh" : bin
    // Match the scripts' 2>&1 ordering for the steps whose output is tailed.
    const argv = combined ? ["-c", 'exec "$@" 2>&1', "orch", bin, ...args] : args
    const failed = (code: number, output: string) =>
      new CommandFailed({ message: `${bin} ${args.join(" ")}`, code, output })
    const result = run(spawner, cmd, argv, { cwd, limit: "30 minutes", ...settings }).pipe(
      Effect.mapError((error) => failed(3, String(error)))
    )
    return {
      result,
      required: result.pipe(
        Effect.filterOrFail(
          (ran) => ran.code === 0,
          (ran) => failed(ran.code, output(ran))
        )
      )
    }
  }
})

export const output = ({ out, err }: Ran) => out + err
// Like tail and head, only LF ends a row.
export const lines = (text: string) => (text ? (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n") : [])
export const indent = (rows: ReadonlyArray<string>) =>
  Effect.forEach(rows, (row) => Console.log(`  ${row}`), { discard: true })
