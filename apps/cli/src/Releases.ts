/** The release folders on disk: built whole or not there, linked by a rename, deleted once nothing runs from them. */
import * as Path from "node:path"
import { Array, Effect, FileSystem, Option, Order } from "effect"
import { type Commit, commitOf } from "./DeployUnits.ts"
import { commands } from "./MaintenanceCommand.ts"

/** Releases kept for going back. */
const KEEP = 5

/** Points `link` at `target` in one rename: whoever opens it finds the old target or the new one. */
export const point = Effect.fnUntraced(function* (link: string, target: string) {
  const fs = yield* FileSystem.FileSystem
  const current = yield* fs.readLink(link).pipe(Effect.option)
  if (Option.contains(current, target)) return
  const next = `${link}.next`
  yield* fs.makeDirectory(Path.dirname(link), { recursive: true })
  yield* fs.remove(next, { force: true })
  yield* fs.symlink(target, next)
  yield* fs.rename(next, link)
})

/** Builds `commit` beside its final folder and renames it into place once it typechecks and the Board has its schemas:
 * going back to it needs no Board. */
export const build = Effect.fnUntraced(function* (repo: string, releases: string, commit: Commit) {
  const fs = yield* FileSystem.FileSystem
  const run = yield* commands
  const folder = Path.join(releases, commit)
  // Each build has its own folder: a killed deploy's orphans can go on writing to theirs.
  const staging = yield* fs.makeTempDirectoryScoped({ directory: releases, prefix: ".building-" })
  const next = Path.join(staging, "release")
  yield* fs.makeDirectory(next)
  const unpack = 'git archive "$1" | tar -x -C "$2"'
  yield* run(repo, "bash", ["-o", "pipefail", "-c", unpack, "unpack", commit, next]).required
  const bun = (...args: ReadonlyArray<string>) => run(next, "bun", args, { combined: true }).required
  yield* bun("install", "--frozen-lockfile", "--ignore-scripts")
  yield* bun("run", "typecheck")
  yield* run(next, "bun", ["run", "board:schemas", "register"], {
    combined: true,
    env: { BOARD_PROFILE: undefined, BOARD_URL: "http://127.0.0.1:4100/api/board" },
    extendEnv: true
  }).required
  yield* fs.rename(next, folder)
}, Effect.scoped)

/** Deletes what killed deploys left and the releases past `KEEP`, but not `live` nor one a process still runs from. */
export const prune = Effect.fnUntraced(function* (releases: string, live: Commit) {
  const fs = yield* FileSystem.FileSystem
  const names = yield* fs.readDirectory(releases)
  const commits = Array.getSomes(names.map((name) => commitOf(name)))
  const dated = yield* Effect.forEach(commits, (commit) =>
    Effect.map(fs.stat(Path.join(releases, commit)), ({ mtime }) => ({ commit, at: mtime }))
  )
  const newest = Array.sortWith(dated, ({ at }) => at, Order.flip(Option.makeOrder(Order.Date))).slice(0, KEEP)
  const kept: ReadonlyArray<string> = [live, ...newest.map(({ commit }) => commit)]
  const entries = yield* fs.readDirectory("/proc")
  const processes = entries.filter((name) => /^\d+$/.test(name))
  const uses = yield* Effect.forEach(
    processes,
    (pid) =>
      Effect.all([
        fs.readLink(`/proc/${pid}/cwd`).pipe(Effect.option),
        fs.readFileString(`/proc/${pid}/cmdline`).pipe(Effect.option)
      ]),
    { concurrency: 16 }
  )
  const used = Array.getSomes(uses.flat())
  for (const name of names) {
    const folder = Path.join(releases, name)
    if (kept.includes(name) || used.some((text) => text.includes(folder))) continue
    // Renamed first: a delete cut short must not leave part of a release under its commit's name.
    const old = Path.join(releases, `.old-${name}`)
    yield* fs.rename(folder, old)
    yield* fs.remove(old, { recursive: true, force: true })
  }
})
