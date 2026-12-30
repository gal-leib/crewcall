/**
 * What the process table says about the agents a run started: a process's environment and arguments (its MCP token
 * is in its environment, launch.sh's settings in its arguments), its children, and the sweep that ends every process
 * started for a run, found by its state folder or private Rex socket in the environment.
 */
import * as Path from "node:path"
import { Array, type Duration, Effect, FileSystem, Option, Schedule } from "effect"
import { Unavailable } from "./Errors.ts"
import * as Run from "./Run.ts"

/** A NUL-separated /proc file of `pid`, as its parts: `Unavailable` for a process gone or not this user's. */
const partsOf = (pid: number, file: "environ" | "cmdline") =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(Path.join("/proc", String(pid), file)).pipe(
      Effect.map((text) => text.split("\0").slice(0, -1)),
      Effect.mapError((error) => new Unavailable({ what: `process ${pid}`, cause: error.message }))
    )
  )

/** `NAME=value` as its pair; none for a part with no name. */
const pairOf = (part: string): Option.Option<readonly [string, string]> => {
  const at = part.indexOf("=")
  return at > 0 ? Option.some([part.slice(0, at), part.slice(at + 1)] as const) : Option.none()
}

/** `pid`'s environment, by name. */
export const envOf = (pid: number) =>
  Effect.map(partsOf(pid, "environ"), (parts) => new Map(Array.getSomes(Array.map(parts, pairOf))))

/** `pid`'s arguments, its program first. */
export const argvOf = (pid: number) => partsOf(pid, "cmdline")

/** The value of `name` in `pid`'s environment; none when it has none or is gone. */
export const envVar = (pid: number, name: string) =>
  envOf(pid).pipe(
    Effect.map((env) => Option.fromUndefinedOr(env.get(name))),
    Effect.orElseSucceed(() => Option.none<string>())
  )

/** `pid`'s children (of all its threads); none for a process gone. */
export const childrenOf = (pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = Path.join("/proc", String(pid), "task")
    const tasks = yield* fs.readDirectory(dir)
    const lists = yield* Effect.forEach(tasks, (task) => fs.readFileString(Path.join(dir, task, "children")))
    return Array.flatMap(lists, (list) =>
      Array.map(
        Array.filter(list.split(" "), (part) => part !== ""),
        Number
      )
    )
  }).pipe(Effect.orElseSucceed(() => Array.empty<number>()))

const pids = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.readDirectory("/proc").pipe(
    Effect.map((names) =>
      Array.filter(Array.map(names, Number), (pid) => Number.isInteger(pid) && pid !== process.pid)
    ),
    Effect.mapError((error) => new Unavailable({ what: "/proc", cause: error.message }))
  )
)

/**
 * The run's agents, their Stop hooks and listeners, and panes without agent state that inherited the Rex socket.
 */
export const startedUnder = (root: string) =>
  Effect.flatMap(pids, (all) =>
    Effect.filter(all, (pid) =>
      Effect.map(
        Effect.option(envOf(pid)),
        Option.exists(
          (env) =>
            env.get("XDG_STATE_HOME")?.startsWith(`${root}/`) === true ||
            env.get("REX_SERVER")?.startsWith(`unix://${root}/`) === true
        )
      )
    )
  )

const signal = (pid: number, name: NodeJS.Signals) =>
  Effect.ignore(Effect.try({ try: () => process.kill(pid, name), catch: () => "gone already" }))

/** Ends every process `startedUnder(root)`: SIGTERM, then SIGKILL for any still there a second later. */
export const sweep = (root: string) =>
  Effect.gen(function* () {
    const found = yield* startedUnder(root)
    if (found.length === 0) return 0
    yield* Effect.forEach(found, (pid) => signal(pid, "SIGTERM"), { discard: true })
    yield* Effect.sleep("1 second")
    yield* Effect.forEach(yield* startedUnder(root), (pid) => signal(pid, "SIGKILL"), { discard: true })
    return found.length
  })

/** Every process of this user with an argument under `root` (the run's Board serves from a folder there). */
export const mentioning = (root: string) =>
  Effect.flatMap(pids, (all) =>
    Effect.filter(all, (pid) =>
      Effect.map(Effect.option(argvOf(pid)), Option.exists(Array.some((arg) => arg.startsWith(`${root}/`))))
    )
  )

const alive = (pid: number) =>
  Effect.try({ try: () => process.kill(pid, 0), catch: () => "gone" }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false)
  )

/**
 * `command args` as a daemon until the scope closes: forked by `setsid --fork`, so init is its parent and nothing it
 * starts descends from the agent running the suite. A hook under that agent would count it as an outer session and
 * name no Board agent (apps/cli/src/Sessions.ts `sessionsAbove`). Its output goes to `log`. The scope's end sends it
 * SIGTERM and waits `grace` for it to end before a SIGKILL.
 */
export const daemon = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly env: Readonly<Record<string, string>>; readonly log: string; readonly grace: Duration.Input }
) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const pidFile = `${options.log}.pid`
      yield* fs.remove(pidFile, { force: true }).pipe(Effect.ignore)
      yield* Run.runOk(
        "/usr/bin/setsid",
        [
          "--fork",
          "bash",
          "-c",
          'echo $$ >"$0.pid"; exec >>"$0" 2>&1 </dev/null; exec "$@"',
          options.log,
          command,
          ...args
        ],
        { env: options.env, limit: "10 seconds" }
      )
      // The fork writes its pid as it starts: an empty or missing file is read again.
      const text = yield* fs.readFileString(pidFile).pipe(
        Effect.map((text) => text.trim()),
        Effect.filterOrFail(
          (text) => text !== "",
          () => new Unavailable({ what: pidFile, cause: "empty" })
        ),
        Effect.mapError((error) => new Unavailable({ what: `${command}'s pid in ${pidFile}`, cause: error.message })),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 })
      )
      return Number(text)
    }),
    (pid) =>
      Effect.gen(function* () {
        yield* signal(pid, "SIGTERM")
        const ended = yield* alive(pid).pipe(
          Effect.repeat({ while: (running) => running, schedule: Schedule.spaced("200 millis") }),
          Effect.timeoutOption(options.grace)
        )
        if (Option.isNone(ended)) yield* signal(pid, "SIGKILL")
      })
  )
