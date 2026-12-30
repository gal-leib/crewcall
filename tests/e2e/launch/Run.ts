/**
 * The suite's one way to run a command to its end: the CLI's (`@orchestration/agents/Run`), with the environment the
 * caller gives and never the suite's own (it runs inside an agent's pane, whose state is live).
 */
import * as Cli from "@orchestration/agents/Run"
import { Cause, Duration, Effect } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { CommandFailed, TimedOut, Unavailable } from "./Errors.ts"

export type { Ran } from "@orchestration/agents/Run"

/** What a run printed, for evidence: both streams, trimmed. */
export const printed = (ran: { readonly out: string; readonly err: string }) =>
  [ran.out.trim(), ran.err.trim()].filter((part) => part !== "").join("\n") || "(nothing)"

export interface RunOptions {
  /** The child's whole environment. */
  readonly env: Readonly<Record<string, string>>
  /** How long the whole run may take, the child's exit included. */
  readonly limit?: Duration.Input
  /** false: in this process's group, for launch.sh (its `rex` may start a lasting process). */
  readonly detached?: false
}

/**
 * Runs `command args` with no stdin. A non-zero exit is a result for the caller to read; a run that cannot start is
 * `Unavailable`, one that overruns `TimedOut`.
 */
export const run = (command: string, args: ReadonlyArray<string>, options: RunOptions) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) => {
    const limit = options.limit ?? "2 minutes"
    return Cli.run(spawner, command, args, {
      limit,
      env: { ...options.env },
      ...(options.detached === false ? { detached: false } : {})
    }).pipe(
      Effect.mapError((error) =>
        Cause.isTimeoutError(error)
          ? new TimedOut({
              what: `${command} ${args.join(" ")}`,
              limit: Duration.format(Duration.fromInputUnsafe(limit)),
              last: "still running"
            })
          : new Unavailable({ what: command, cause: error.message })
      )
    )
  })

/** `run`, which must exit 0: its output, else `CommandFailed` with what it printed. */
export const runOk = (command: string, args: ReadonlyArray<string>, options: RunOptions) =>
  Effect.flatMap(run(command, args, options), (ran) =>
    ran.code === 0
      ? Effect.succeed(ran.out)
      : Effect.fail(new CommandFailed({ command: `${command} ${args.join(" ")}`, code: ran.code, said: printed(ran) }))
  )
