import * as Path from "node:path"
import type { Profile, SessionId } from "@orchestration/core/Ids"
import { isPane, Pane, Runtime } from "@orchestration/core/LaunchRecord"
import * as Core from "@orchestration/core/Program"
import type { Launch } from "@orchestration/core/state/Launches"
import { Array, Effect, type FileSystem, Option, type PlatformError, Schema } from "effect"
import { programs } from "./Programs.ts"
import { WorkerProfile } from "./StepInputs.ts"

/** A process's id, as the process table names its folder. */
const Pid = Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u))
const isPid = Schema.is(Pid)

/** A process running the agent: in a Rex pane, or outside Rex. */
export const Copy = Schema.TaggedUnion({ InRex: { pane: Pane }, Outside: { pid: Pid } })
type Copy = typeof Copy.Type

const isWorker = Schema.is(WorkerProfile)
const sessionPrefixes = Runtime.literals.flatMap((runtime) => [
  ...programs[runtime].sessionFlags.map((name) => `${name}=`),
  `${Core.programs[runtime].session}=`
])
const namesSession = (word: string, id: SessionId) => {
  const same = (value: string) => value.length === id.length && value.toLowerCase() === id.toLowerCase()
  return same(word) || sessionPrefixes.some((prefix) => word.startsWith(prefix) && same(word.slice(prefix.length)))
}

/** Whether its token ends with its process: it was read once, by the agent its recorded command line names. */
export const endsWithToken = ({ runtime, profile, env, argv, agent_session }: typeof Launch.cases.worker.Type) =>
  Core.programs[runtime].readsTokenOnce &&
  env.BOARD_PROFILE === profile &&
  isWorker(profile) &&
  argv[0] === Core.programs[runtime].command &&
  Option.exists(
    programs[runtime].launched(argv),
    (line) =>
      line.profile === profile &&
      Option.match(line.session, { onNone: () => true, onSome: (id) => Option.contains(agent_session, id) })
  )

// Launch skips unreadable entries. The watcher distinguishes an incomplete scan from no match.
export const processCopies = (fs: FileSystem.FileSystem, proc: string, mode: "launch" | Runtime) => {
  /** Each agent's process that names the session or runs as the profile, from the process table. */
  const copiesOf = Effect.fnUntraced(function* (session: Option.Option<SessionId>, profile: Profile) {
    const entries = yield* fs.readDirectory(proc)
    const errors: Array<PlatformError.PlatformError> = []
    // Only a demonstrably unrelated environment may be denied. Still scan every command:
    // a visible session or profile match takes precedence over an incomplete scan.
    const words = (file: string, unrelated = false) =>
      nulSeparated(file).pipe(
        Effect.catchReason("PlatformError", "PermissionDenied", (_, error) =>
          unrelated ? Effect.succeed([]) : Effect.fail(error)
        ),
        Effect.catch((error) =>
          Effect.sync(() => {
            errors.push(error)
            return []
          })
        )
      )
    const pids = entries.filter(isPid)
    const copies: Array<Copy> = []
    for (const pid of pids) {
      const argv = yield* words(Path.join(proc, pid, "cmdline")) // gone since the listing: none
      const command = Path.basename(argv[0] ?? "")
      const runtime = Array.findFirst(Runtime.literals, (name) => Core.programs[name].command === command)
      if ((mode === "launch" && argv.length < 2) || Option.isNone(runtime)) continue
      const { launched, names } = programs[runtime.value]
      const line = launched(argv)
      const unrelated =
        mode !== "launch" &&
        Core.programs[mode].readsTokenOnce &&
        (runtime.value !== mode || Option.exists(line, (other) => other.profile !== profile))
      const environ = yield* words(Path.join(proc, pid, "environ"), unrelated)
      const said = [...(Option.isSome(session) ? argv.slice(1) : []), ...environ]
      // A command line without a session still names its agent when the environment is unreadable.
      const byProfile = names(argv, profile, mode === "launch")
      const named =
        byProfile ||
        said.some(
          (word) =>
            Option.exists(session, (id) =>
              mode === "launch" ? word === id || word === `--resume=${id}` : namesSession(word, id)
            ) || word === `BOARD_PROFILE=${profile}`
        )
      if (!named) continue
      const pane = Array.findFirst(environ, (word) => word.startsWith("REX_BLOCK=")).pipe(
        Option.map((word) => word.slice("REX_BLOCK=".length)),
        Option.filter(isPane)
      )
      copies.push(
        Option.match(pane, {
          onNone: () => Copy.cases.Outside.make({ pid }),
          onSome: (pane) => Copy.cases.InRex.make({ pane })
        })
      )
    }
    const first = Array.head(errors)
    if (mode !== "launch" && !copies.length && Option.isSome(first)) return yield* first.value
    return copies
  })

  /** A `/proc` file's words; none for a vanished process. */
  const nulSeparated = (file: string) =>
    fs.readFile(file).pipe(
      Effect.map((bytes) =>
        new TextDecoder()
          .decode(bytes)
          .split("\0")
          .filter((word, at, all) => word !== "" || at < all.length - 1)
      ),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([]))
    )

  return copiesOf
}
