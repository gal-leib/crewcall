/** Which running agents `launch.sh restart` reopens on the installed CLI. */
import type { Profile } from "@orchestration/core/Ids"
import { programs } from "@orchestration/core/Program"
import { State } from "@orchestration/core/State"
import type { Launch } from "@orchestration/core/state/Launches"
import { Array, DateTime, Effect, FileSystem, Option, Record } from "effect"
import { failedOn, refuse, type Settings } from "./Launch.ts"
import { isEnded, processStateOf, Rex } from "./Rex.ts"

/** The `named` agents, all of them running, or with no names every one launched before its CLI was installed. */
export const toRestart = Effect.fnUntraced(function* (named: ReadonlyArray<Profile>, { panePath }: Settings) {
  const { launches } = yield* State
  const rex = yield* Rex
  const fs = yield* FileSystem.FileSystem
  const installedAt = ({ command }: { readonly command: string }) =>
    Effect.fromNullishOr(Bun.which(command, { PATH: panePath })).pipe(
      Effect.flatMap((command) => fs.stat(command)),
      Effect.map(({ birthtime }) => Option.map(birthtime, DateTime.fromDateUnsafe)),
      Effect.orElseSucceed(() => Option.none<DateTime.Utc>())
    )
  const installed = yield* Effect.all(Record.map(programs, installedAt))
  const isWanted = ({ opened_at, profile, runtime }: Launch) =>
    named.length > 0 ? named.includes(profile) : Option.exists(installed[runtime], DateTime.isGreaterThan(opened_at))
  const runs = ({ block }: Launch) => Effect.map(processStateOf(rex, block), (state) => !isEnded(state))
  const running = yield* launches.all.pipe(
    Effect.map(Array.filter((launch) => Option.isNone(launch.closed_at) && isWanted(launch))),
    Effect.flatMap(Effect.filter(runs, { concurrency: 8 })),
    Effect.mapError(failedOn("cannot tell which agents run"))
  )
  const missing = named.filter((profile) => !running.some((launch) => launch.profile === profile))
  if (missing.length > 0) return yield* refuse(`not running: ${missing.join(", ")}`)
  return running
})
