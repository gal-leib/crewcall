/**
 * The shared orchestration database's commands (`bun run state <command>`): deploy's migration (with its backup),
 * restore, and the wake log.
 */
import { BunRuntime } from "@effect/platform-bun"
import { isRunning } from "@orchestration/core/Proc"
import { io, State, StateError } from "@orchestration/core/State"
import { backup, rawClient, restore } from "@orchestration/core/state/Backup"
import { makeListeners } from "@orchestration/core/state/Listeners"
import { Console, Effect, Option } from "effect"
import { SqlClient } from "effect/sql"

const onState = State.fromConfig()

/**
 * Copies the database when this checkout's migrations would raise its schema version (printing the copy's path; a
 * database as it is, whatever its version), then migrates it.
 */
const migrate = backup.pipe(
  Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: (file) => Console.log(file) })),
  Effect.provide(rawClient),
  Effect.catchTag("NoDatabase", () => Effect.void),
  Effect.andThen(Effect.provide(Effect.void, State.fromConfig(true)))
)

/** Before restoring a backup, drain the listeners writing to the database being replaced. */
const stopListeners = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const tables = yield* sql`SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'listeners'`
  if (tables.length === 0) return
  const { listeners } = makeListeners(sql)
  while (true) {
    const rows = yield* listeners
    const live = rows.filter((listener) => isRunning(listener))
    if (live.length === 0) return
    for (const listener of live) {
      yield* io(`could not stop listener ${listener.pid} for ${listener.profile}`, () => {
        if (isRunning(listener)) process.kill(listener.pid, "SIGTERM")
      }).pipe(Effect.catch((error) => (isRunning(listener) ? Effect.fail(error) : Effect.void)))
    }
    // A listener can unregister while its process is still closing the database.
    while (live.some((listener) => isRunning(listener))) yield* Effect.sleep("100 millis")
  }
}).pipe(
  Effect.provide(rawClient),
  Effect.catchTag("NoDatabase", () => Effect.void),
  Effect.timeoutOrElse({
    duration: "10 seconds",
    orElse: () => Effect.fail(new StateError({ message: "listeners did not stop within 10 seconds", cause: null }))
  })
)

/** Each command, by the arguments it takes. */
const commands = {
  migrate: { args: 0, run: () => migrate },
  /** What a profile's listeners did. */
  log: {
    args: 1,
    run: (profile: string) =>
      Effect.provide(
        Effect.gen(function* () {
          const { wake } = yield* State
          const entries = yield* wake.log(profile)
          yield* Effect.forEach(entries, ({ at, pid, line }) => Console.log(`${at} ${pid} ${line}`), { discard: true })
        }),
        onState
      )
  },
  "stop-listeners": { args: 0, run: () => stopListeners },
  /** Puts a backup in the database's place: run with the app, the watcher and every listener stopped. */
  restore: {
    args: 1,
    run: (file: string) => Effect.flatMap(restore(file), (database) => Console.log(`restored ${file} to ${database}`))
  }
}

const isCommand = (word: string): word is keyof typeof commands => Object.hasOwn(commands, word)

const [name = "", ...args] = process.argv.slice(2)
if (isCommand(name) && args.length === commands[name].args) BunRuntime.runMain(commands[name].run(args[0] ?? ""))
else {
  const usage = Object.entries(commands).map(([word, { args }]) => (args === 0 ? word : `${word} ARG`))
  process.stderr.write(`usage: bun run state ${usage.join(" | ")}\n`)
  process.exit(2)
}
