/**
 * The watcher's and lead.sh's settings from the environment (watch.ts lists the watcher's), each as one `Config`: read and checked once at
 * start, and given by a test as a `ConfigProvider` rather than by assigning to `process.env`. An empty variable is
 * an unset one, as before. `standingGo` and `timeZone` are read from the app's file.
 */
import * as Path from "node:path"
import { Time } from "@orchestration/core"
import { Config, ConfigProvider, Duration, Effect, Option, Schema } from "effect"
import * as Harness from "./Harness.ts"

const parse = Schema.decodeUnknownOption(Schema.DurationFromString)

/**
 * A duration setting, `fallback` when unset: one that does not parse, or is not longer than zero and finite, is
 * refused with the one message that names it and a value it takes.
 */
const duration = (name: string, fallback: string) =>
  Config.String(name).pipe(
    Config.withDefault(fallback),
    Config.mapEffect((text) => {
      const value = Option.getOrUndefined(parse(text))
      return value !== undefined && Duration.isFinite(value) && Duration.isGreaterThan(value, Duration.zero)
        ? Effect.succeed(value)
        : Effect.fail(
            new Config.ConfigError(
              new ConfigProvider.SourceError({
                message: `${name} must be a duration longer than zero, like "${fallback}" (it is "${text}")`
              })
            )
          )
    })
  )

export const watch = Config.all({
  boardUrl: Config.option(Config.NonEmptyString("BOARD_URL")),
  profile: Config.String("WATCH_PROFILE").pipe(Config.withDefault("monitor")),
  /** The one channel watched; every channel when unset. */
  channel: Config.option(Config.NonEmptyString("WATCH_PREFIX")),
  // Longer than zero: "0 seconds" would renew a lease every second.
  lease: duration("WATCH_LEASE", "60 minutes")
})

/** lead.sh's settings from the environment: its profile and its session. */
export const lead = Config.all({
  profile: Config.String("BOARD_PROFILE").pipe(Config.withDefault("")),
  /** The session lead.sh runs in: what `join` binds to the profile for the Stop hook. */
  session: Harness.session
})
export type Lead = Config.Success<typeof lead>

/** The app's settings file, under the home folder. */
export const appSettings = ".config/orchestration/board-app.env"

/** One of the app's settings, read from the file: lead.sh and the watcher do not run with them. */
const ofApp = Effect.fnUntraced(function* <A>(setting: Config.Config<A>) {
  const home = yield* Config.NonEmptyString("HOME")
  const settings = yield* ConfigProvider.fromDotEnv({ path: Path.join(home, appSettings) })
  return yield* setting.parse(settings)
})

/** Whether the director turned their standing go on: `STANDING_GO=on`. One that cannot be read is off. */
export const standingGo = ofApp(Config.Boolean("STANDING_GO")).pipe(Effect.orElseSucceed(() => false))

/** The zone the director reads times in. */
export const timeZone = ofApp(Time.boardTimeZone).pipe(Effect.orElseSucceed(() => Time.defaultTimeZone))
