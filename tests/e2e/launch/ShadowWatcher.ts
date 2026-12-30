/**
 * The tested checkout's watcher (`apps/cli/src/watch.ts --no-follow`), as a profile of the run's, on one channel of
 * the run's Board alone, on the run's state, through the proxy for parks and directly for alerts. It writes for real, as
 * its profile: its alerts and releases are what the checks look for.
 */
import * as Path from "node:path"
import { Array, Effect, FileSystem, Option, type Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { poll } from "./Agents.ts"
import { type E2eError, TimedOut, Unavailable } from "./Errors.ts"
import { World } from "./World.ts"

export interface ShadowWatcher {
  /** Who it writes as. */
  readonly profile: string
  /** Its log: its own lines (`HH:MM:SS WORD …`) and Effect's. */
  readonly log: string
  /** Its log lines whose word is `word` (RELEASE, SKIP, ALERT, ERROR) and that name `task`. */
  readonly said: (word: string, task: string) => Effect.Effect<ReadonlyArray<string>>
}

/** Whether a log line is `word`'s (its first word after the time) and names `task`, when one is given. */
const says = (line: string, word: string, task: Option.Option<string>) => {
  const words = line.split(" ")
  return (
    Option.contains(Array.get(words, 1), word) &&
    Option.match(task, { onNone: () => true, onSome: (id) => words.includes(id) })
  )
}

/**
 * The watcher as `profile` on `channel`, at `url` with the Board's `token`, until the scope closes: up once it
 * logged START.
 */
export const start = (
  url: string,
  token: string,
  profile: string,
  channel: string
): Effect.Effect<
  ShadowWatcher,
  E2eError,
  World | FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> =>
  Effect.gen(function* () {
    const world = yield* World
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const log = Path.join(world.root, `watcher-${profile}.log`)
    // Its own log, new with the run's folder: every line in it is this watcher's.
    const lines = Effect.map(
      // No log yet is no lines; a log that cannot be read is empty too, and the wait for START says what it ended with.
      Effect.flatMap(
        Effect.orElseSucceed(fs.exists(log), () => false),
        (there) => (there ? Effect.orElseSucceed(fs.readFileString(log), () => "") : Effect.succeed(""))
      ),
      (text) => text.split("\n")
    )
    const watcher = yield* spawner
      .spawn(
        ChildProcess.make(
          process.execPath,
          [Path.join(world.checkout, "apps", "cli", "src", "watch.ts"), "--no-follow"],
          {
            cwd: world.checkout,
            env: {
              ...world.env,
              BOARD_URL: url,
              BOARD_TOKEN: token,
              WATCH_PREFIX: channel,
              WATCH_PROFILE: profile
            },
            stdin: "ignore",
            forceKillAfter: "5 seconds"
          }
        )
      )
      .pipe(Effect.mapError((error) => new Unavailable({ what: "the shadow watcher", cause: error.message })))
    // Both streams into the log as they come: a full pipe would block the watcher.
    yield* watcher.all.pipe(Stream.run(fs.sink(log, { flag: "a" })), Effect.ignore, Effect.forkScoped)
    yield* poll(
      "the shadow watcher's START",
      "1 minute",
      Effect.map(lines, (all) => Array.findFirst(all, (line) => says(line, "START", Option.none())))
    ).pipe(
      Effect.catchTag("TimedOut", (error) =>
        Effect.flatMap(lines, (all) =>
          Effect.fail(
            new TimedOut({ what: error.what, limit: error.limit, last: `its log ends: ${all.slice(-15).join("\n")}` })
          )
        )
      )
    )
    return {
      profile,
      log,
      said: (word, task) =>
        Effect.map(
          lines,
          Array.filter((line) => says(line, word, Option.some(task)))
        )
    } satisfies ShadowWatcher
  })
