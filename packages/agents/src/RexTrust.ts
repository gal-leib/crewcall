/**
 * The block `launch.sh trust-rex` (which deploy.sh runs) keeps in Rex's init.lua. Rex restores a pane after a restart
 * only when its resume rule for the pane's program trusts every flag of its command line, and its built-in rule for
 * claude does not trust `--append-system-prompt-file`, which a launched Claude agent's standing lines come in.
 */
import * as Path from "node:path"
import { Effect, FileSystem, Schema } from "effect"
import { LaunchError } from "./Launch.ts"
import { Rex } from "./Rex.ts"

const BEGIN = "-- >>> orchestration >>>"
const END = "-- <<< orchestration <<<"

export const block = [
  BEGIN,
  "-- Managed by orchestration's launch.sh trust-rex: Rex restores a launched Claude pane after a restart.",
  'rex.set("resume.trust.claude.flags.--append-system-prompt-file", { "keep", values = 1 })',
  END
].join("\n")

/** What putting the block in a file's text comes to. */
export const Edit = Schema.TaggedUnion({
  Same: {},
  Changed: { text: Schema.String },
  /** Its first line with no last line after it: what is the block's cannot be told, so the file is left alone. */
  Unclosed: {}
})
export type Edit = typeof Edit.Type

/** `text` with the block in it: where it was, or after the rest. */
export const withBlock = (text: string): Edit => {
  const begin = text.indexOf(BEGIN)
  if (begin === -1) {
    const before = text === "" ? "" : `${text.endsWith("\n") ? text : `${text}\n`}\n`
    return Edit.cases.Changed.make({ text: `${before}${block}\n` })
  }
  const end = text.indexOf(END, begin)
  if (end === -1) return Edit.cases.Unclosed.make({})
  const after = end + END.length
  if (text.slice(begin, after) === block) return Edit.cases.Same.make({})
  return Edit.cases.Changed.make({ text: `${text.slice(0, begin)}${block}${text.slice(after)}` })
}

/**
 * Puts the block in the init.lua Rex reads (`rex config check`) and has the server read it again, changed or not (a
 * reload an earlier run could not do is done now): the file, and whether it changed.
 */
export const keep = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const rex = yield* Rex
  const failure = (message: string) => () => new LaunchError({ message, notes: [] })
  const file = yield* rex.configFile.pipe(Effect.mapError(failure("could not ask Rex for its init.lua")))
  const text = yield* fs.readFileString(file).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")),
    Effect.mapError(failure(`could not read ${file}`))
  )
  const changed = yield* Edit.match(withBlock(text), {
    Same: () => Effect.succeed(false),
    Unclosed: () => Effect.fail(failure(`${file} has the block's first line with no last line after it`)()),
    Changed: ({ text }) =>
      Effect.gen(function* () {
        // In place: an init.lua that is a link stays one.
        yield* fs
          .makeDirectory(Path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, text)), Effect.mapError(failure(`could not write ${file}`)))
        return true
      })
  })
  yield* rex.reloadConfig.pipe(Effect.mapError(failure(`Rex did not read ${file} again: rex config reload`)))
  return { file, changed }
})
