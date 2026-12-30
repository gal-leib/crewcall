/** The environment of a launch the app makes. */
import { homeVariables } from "@orchestration/core/Program"
import { ConfigProvider, Effect, Layer, Option } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { settings } from "./Launch.ts"
import { Rex } from "./Rex.ts"

/**
 * What a launch, and a Rex server its `rex` may start, may take from the service's own environment: who and where
 * the user is, and its PATH, nothing of the app's.
 */
const launchEnv = (): Record<string, string | undefined> => ({
  ...Object.fromEntries(kept.map((name) => [name, process.env[name]])),
  PATH: process.env.PATH
})

const kept = [
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "XDG_RUNTIME_DIR",
  "XDG_STATE_HOME",
  "XDG_CONFIG_HOME",
  "TMPDIR",
  ...homeVariables
]

export const launchSettings = (vars: Readonly<Record<string, string>>) =>
  settings.parse(ConfigProvider.fromEnvRecord({ ...launchEnv(), ...vars }))

/**
 * A new lead's PATH: `BOARD_PANE_PATH`, else the user's login shell's, as the app's own may lack the folders the
 * agents' programs are in.
 */
export const newPanePath = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const login = spawner
    .string(ChildProcess.make(process.env.SHELL ?? "/bin/sh", ["-l", "-c", "env"], { env: launchEnv() }))
    .pipe(
      Effect.timeout("10 seconds"),
      Effect.map((out) => Option.fromUndefinedOr(/^PATH=(.+)$/m.exec(out)?.[1])),
      Effect.orElseSucceed(() => Option.none<string>())
    )
  const set = Option.fromUndefinedOr(process.env.BOARD_PANE_PATH)
  const found = Option.isSome(set) ? set : yield* login
  return Option.getOrElse(found, () => process.env.PATH ?? "")
})

export const launchRex = Layer.suspend(() =>
  Rex.layerWith({ command: "/usr/bin/rex", args: [], autostart: true, env: launchEnv() })
)
