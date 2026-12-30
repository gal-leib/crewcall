/**
 * The environments the suite gives the commands it runs: an allow-list of the suite's own (the suite runs inside an
 * agent's pane, whose BOARD_*, XDG_STATE_HOME and REX_BLOCK are live, and none of those may reach a tested command),
 * with the tested checkout's `scripts` first on PATH.
 */
import * as Path from "node:path"
import { Array, Option, Record } from "effect"

/** What a command may take from the suite's environment. */
const ALLOWED = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "BOARD_NODE"
] as const

/** The suite's own PATH, less a lead's `rex` wrapper (`board-launch/lead-bin`). */
const suitePath = () =>
  Array.filter(
    (process.env.PATH ?? "/usr/bin:/bin").split(":"),
    (dir) => dir !== "" && !(Path.basename(dir) === "lead-bin" && Path.basename(Path.dirname(dir)) === "board-launch")
  )

/** The allowed part of the suite's environment, and PATH. */
export const base = (): Record<string, string> => ({
  ...Record.fromEntries(
    Array.getSomes(
      Array.map(ALLOWED, (name) =>
        Option.map(Option.fromUndefinedOr(process.env[name]), (value) => [name, value] as const)
      )
    )
  ),
  PATH: suitePath().join(":")
})

/** `base`, with `checkout`'s scripts (its `board`, `wake.sh`, `lead.sh`) first on PATH. */
export const forCheckout = (checkout: string): Record<string, string> => ({
  ...base(),
  PATH: [Path.join(checkout, "scripts"), ...suitePath()].join(":")
})

/** `word` as one shell word. */
export const quoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`
