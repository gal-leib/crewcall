/**
 * The one way the CLI runs a command to its end: its exit code and what it printed, within a hard time limit.
 */
import { type Duration, Effect, Option, Stream } from "effect"
import { ChildProcess, type ChildProcessSpawner } from "effect/process"

export interface Ran {
  readonly code: number
  readonly out: string
  readonly err: string
}

export interface RunOptions {
  /** How long the whole run may take, the child's exit included. */
  readonly limit: Duration.Input
  /** Grace between TERM and KILL on timeout. Defaults to two seconds. */
  readonly forceKillAfter?: Duration.Input
  /** The directory it runs in; the parent's when left out. */
  readonly cwd?: string
  /** The child's whole environment (it replaces the parent's); the parent's when left out. */
  readonly env?: Record<string, string | undefined>
  /** true: `env` changes the parent's environment instead (a variable set to undefined is removed). */
  readonly extendEnv?: true
  /** "ignore": its output is not read (`out` is ""), for a child that may leave a helper holding stdout open. */
  readonly stdout?: "ignore"
  /**
   * false: the child stays in this process's group. By default it leads a group of its own, which gets SIGTERM when
   * the run ends, even after a clean exit: right for gh or rex, wrong for a child that may start a lasting process
   * (launch.sh, whose `rex` can start the Rex server).
   */
  readonly detached?: false
  readonly input?: string
}

const text = <E>(stream: Stream.Stream<Uint8Array, E>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/**
 * Runs `command args` with optional UTF-8 stdin. At `limit` the run is interrupted and the child gets SIGTERM, then SIGKILL
 * after the grace period: `Effect.timeout` alone waits for the scope to close, and closing it waits for the child to exit
 * with no limit, so a child that ignores SIGTERM would hold the caller for ever. Fails with the spawner's error or
 * the timeout; a non-zero exit is a success, for the caller to read.
 */
export const run = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions
) =>
  Effect.gen(function* () {
    const { limit: _, input, ...spawn } = options
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, [...args], {
        stdin: Option.match(Option.fromUndefinedOr(input), {
          onNone: () => "ignore" as const,
          onSome: (text) => Stream.encodeText(Stream.make(text))
        }),
        forceKillAfter: "2 seconds",
        ...spawn
      })
    )
    const [out, err] = yield* Effect.all(
      [options.stdout === "ignore" ? Effect.succeed("") : text(handle.stdout), text(handle.stderr)],
      { concurrency: 2 }
    )
    const code = yield* handle.exitCode
    return { code: Number(code), out, err } satisfies Ran
  }).pipe(Effect.scoped, Effect.timeout(options.limit))

export const runWithError = <E>(
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  command: string,
  args: ReadonlyArray<string>,
  { checkExit, ...options }: RunOptions & { readonly checkExit?: true },
  error: (failure: { readonly message: string; readonly cause?: unknown }) => E
) =>
  run(spawner, command, args, options).pipe(
    Effect.mapError((cause) => error({ message: `${command} ${args.slice(0, 2).join(" ")} did not run`, cause })),
    Effect.filterOrFail(
      (ran) => !checkExit || ran.code === 0,
      (ran) => error({ message: `${command} ${args.join(" ")}: ${`${ran.err}${ran.out}`.trim().slice(-500)}` })
    )
  )
