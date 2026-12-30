/** Reads what is left of each program's allowance, from the files its own use keeps fresh here or from its command. */
import * as Path from "node:path"
import type { Allowance } from "@orchestration/core/Allowance"
import type { Runtime } from "@orchestration/core/Ids"
import { Array, DateTime, Duration, Effect, FileSystem, Option, Order, Record, Stream } from "effect"
import type { Settings } from "./Launch.ts"
import { type Homes, hours, type Reader, week } from "./Program.ts"
import { ask, programs } from "./Programs.ts"

/** The bytes read from the end of a file: a Codex log grows to many megabytes, and its last number is near the end. */
const TAIL = 1024 * 1024

const newest = Effect.fnUntraced(function* (folder: string, file: RegExp) {
  const fs = yield* FileSystem.FileSystem
  const names = yield* fs.readDirectory(folder, { recursive: true })
  const files = yield* Effect.forEach(
    names.filter((name) => file.test(name)).map((name) => Path.join(folder, name)),
    (path) => Effect.map(fs.stat(path), ({ mtime, size }) => ({ path, mtime, size })),
    { concurrency: 16 }
  )
  const { path, size } = yield* Effect.fromOption(
    Array.last(Array.sortWith(files, ({ mtime }) => mtime, Option.makeOrder(Order.Date)))
  )
  const end = fs.stream(path, { offset: Math.max(0, Number(size) - TAIL), bytesToRead: TAIL })
  return yield* Stream.mkString(Stream.decodeText(end))
})

type From = Homes & Pick<Settings, "panePath">

const readOne = Effect.fnUntraced(function* (runtime: Runtime, from: From, now: DateTime.Utc) {
  const reader: Reader = programs[runtime].allowance
  const text = yield* "args" in reader ? ask(runtime, reader, from) : newest(reader.folder(from), reader.file)
  const used = reader.parse(text)
  const windowOf = (span: Duration.Duration) =>
    Option.flatMap(
      Array.findFirst(used, (one) => Duration.equals(one.span, span)),
      ({ percent, resets }) => {
        const length = Duration.toMillis(span)
        const toCome = DateTime.toEpochMillis(resets) - DateTime.toEpochMillis(now)
        // A full window may begin only as its program answers, just after `now`.
        if (toCome > length + 60_000) return Option.none()
        // A window that has reset since the program last ran is full, and its next reset is whole windows later.
        const passed = Math.max(0, Math.floor(-toCome / length) + 1)
        return Option.some({
          left: passed > 0 ? 100 : 100 - percent,
          ahead: (toCome / length + passed) * 100,
          resets: DateTime.add(resets, { milliseconds: passed * length })
        })
      }
    )
  return Option.map(windowOf(week), (one): Allowance => ({ week: one, hours: windowOf(hours) }))
})

/** A program's allowance, none when its number is missing or unreadable. */
export const known = (runtime: Runtime, from: From, now: DateTime.Utc) =>
  readOne(runtime, from, now).pipe(Effect.orElseSucceed(() => Option.none<Allowance>()))

/** The allowance now of each program in `of`: Antigravity's takes seconds to read. */
export const read = Effect.fnUntraced(function* (from: From, of: ReadonlyArray<Runtime>) {
  // One time for all, so that reading one later does not move it past another.
  const now = yield* DateTime.now
  return yield* Effect.all(
    Record.map(programs, (_, runtime) => (of.includes(runtime) ? known(runtime, from, now) : Effect.succeedNone))
  )
})
