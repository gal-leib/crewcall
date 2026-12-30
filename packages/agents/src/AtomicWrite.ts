import * as Crypto from "node:crypto"
import { Effect, type FileSystem } from "effect"

/** Writes a file of its own, then renames it over: a reader, or another write at once, never sees half of it. */
export const atomicWriter = (fs: FileSystem.FileSystem) => (file: string, text: string, mode?: number) => {
  const tmp = `${file}.${Crypto.randomUUID()}.tmp`
  return fs.writeFileString(tmp, text, mode === undefined ? {} : { mode }).pipe(
    Effect.andThen(fs.rename(tmp, file)),
    Effect.tapError(() => fs.remove(tmp, { force: true }).pipe(Effect.ignore))
  )
}
