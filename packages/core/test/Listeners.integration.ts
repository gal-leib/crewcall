/** The wake registry's tables in the state database: what each write keeps, and what a replaced listener cannot. */
import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { ConfigProvider, DateTime, Effect, Layer, Option } from "effect"
import { State } from "../src/State.ts"
import { backup, rawClient, restore } from "../src/state/Backup.ts"
import { stateVersion } from "../src/state/Database.ts"
import { Job, type Listener } from "../src/state/Listeners.ts"
import { tempDir } from "./LocalBoard.ts"

const directories: Array<string> = []
const fixture = () => {
  const dir = tempDir("orchestration-wake-")
  directories.push(dir)
  const file = Path.join(dir, "state.db")
  const run = <A, E>(effect: Effect.Effect<A, E, State>, migrate = false) =>
    Effect.runPromise(effect.pipe(Effect.provide(State.layer(file, migrate))))
  const wake = <A, E>(f: (wake: State["Service"]["wake"]) => Effect.Effect<A, E>, migrate = false) =>
    run(
      Effect.flatMap(Effect.service(State), ({ wake }) => f(wake)),
      migrate
    )
  return { dir, file, run, wake }
}
afterEach(() => {
  for (const dir of directories.splice(0)) Fs.rmSync(dir, { recursive: true, force: true })
})

const listener = (profile: string, pid: number, boot = "boot-1"): Listener => ({
  profile,
  pid,
  started: "100",
  boot,
  by_hook: true,
  agent_session: "s-1",
  pane: "block:p",
  cancelled: false,
  registered_at: "2026-12-07T10:00:00.000Z"
})
const onTask = (task: string, cursor: string) => ({ job: Job.cases.Worker.make({ task }), cursor })

test("registering gives the listener it replaced; a row from another boot is dead and gone", async () => {
  const { wake } = fixture()
  expect(await wake((w) => w.register(listener("w", 10)), true)).toEqual(Option.none())
  expect(Option.getOrThrow(await wake((w) => w.register(listener("w", 11)))).pid).toBe(10)
  await wake((w) => w.register(listener("other", 12)))
  // A registration in a new boot forgets every row of the old one.
  expect(await wake((w) => w.register(listener("w", 13, "boot-2")))).toEqual(Option.none())
  expect(await wake((w) => w.listener("other"))).toEqual(Option.none())
})

test("only the registered listener keeps where it stopped, its failing count and its registration", async () => {
  const { wake } = fixture()
  await wake((w) => w.register(listener("w", 10)), true)
  expect(await wake((w) => w.remember("w", 10, onTask("7", "40")))).toBe(true)
  await wake((w) => w.register(listener("w", 11)))
  // The replaced listener's writes are refused.
  expect(await wake((w) => w.remember("w", 10, onTask("7", "99")))).toBe(false)
  await wake((w) => w.setFailing("w", 10, 3))
  await wake((w) => w.unregister("w", 10))
  const point = Option.getOrThrow(await wake((w) => w.wakePoint("w")))
  expect([point.again, point.failing]).toEqual([Option.some(onTask("7", "40")), 0])
  expect(Option.getOrThrow(await wake((w) => w.listener("w"))).pid).toBe(11)
  // The registered one's are kept.
  await wake((w) => w.setFailing("w", 11, 2))
  await wake((w) => w.failed("w", 11))
  await wake((w) => w.failed("w", 10))
  expect(Option.getOrThrow(await wake((w) => w.wakePoint("w"))).failing).toBe(3)
  // A hand-over writes whoever listens.
  await wake((w) => w.handOver("w", onTask("8", "50")))
  expect(Option.getOrThrow(await wake((w) => w.wakePoint("w"))).again).toEqual(Option.some(onTask("8", "50")))
})

test("a failing count alone is a wake point with no cursor", async () => {
  const { wake } = fixture()
  await wake((w) => w.register(listener("w", 10)), true)
  await wake((w) => w.setFailing("w", 10, 1))
  const point = Option.getOrThrow(await wake((w) => w.wakePoint("w")))
  expect([point.again, point.failing]).toEqual([Option.none(), 1])
})

test("one session per profile, and one profile per session: the newer binding takes over", async () => {
  const { wake } = fixture()
  await wake((w) => w.bind("s-1", "lead-a"), true)
  await wake((w) => w.bind("s-2", "lead-a"))
  const pairs = async () =>
    (await wake((w) => w.bindings)).map(({ agent_session, profile }) => [agent_session, profile])
  expect(await pairs()).toEqual([["s-2", "lead-a"]])
  await wake((w) => w.bind("s-2", "lead-b"))
  expect(await pairs()).toEqual([["s-2", "lead-b"]])
  await wake((w) => w.unbind("s-2"))
  expect(await pairs()).toEqual([])
})

test("the log keeps a profile's lines in order, and pruning drops the old ones", async () => {
  const { wake } = fixture()
  await wake((w) => w.note("w", 10, "listening: task #7 after 40"), true)
  await wake((w) => w.note("w", 10, "woke: WAKE message.posted"))
  await wake((w) => w.note("other", 11, "theirs"))
  expect((await wake((w) => w.log("w"))).map(({ line }) => line)).toEqual([
    "listening: task #7 after 40",
    "woke: WAKE message.posted"
  ])
  await wake((w) => w.prune(DateTime.add(DateTime.nowUnsafe(), { minutes: 1 })))
  expect(await wake((w) => w.log("w"))).toEqual([])
})

test("the Stop hook's raw read: bindings and the version, read only", async () => {
  const { file, wake } = fixture()
  await wake((w) => w.bind("s-1", "lead-a"), true)
  const db = new Database(file, { readonly: true })
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: stateVersion })
    expect(db.query("SELECT profile FROM bindings WHERE agent_session = ?").get("s-1")).toEqual({ profile: "lead-a" })
  } finally {
    db.close()
  }
})

test("a backup is taken only before a migration that raises the version, private, and restores in place", async () => {
  const { dir, file } = fixture()
  const config = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ORCH_DB: file } }))
  const raw = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect.pipe(Effect.provide(config)))
  // No database yet: nothing to copy.
  const missing = await Effect.runPromise(
    backup.pipe(
      Effect.provide(Layer.provide(rawClient, config)),
      Effect.catchTag("NoDatabase", () => Effect.succeed("none"))
    )
  )
  expect(missing).toBe("none")
  // A database at version 1, as PR A's migration left it.
  const old = new Database(file)
  old.run("CREATE TABLE last_looked (channel TEXT PRIMARY KEY, at TEXT NOT NULL) STRICT")
  old.run("INSERT INTO last_looked VALUES ('proj', '2026-12-07T10:00:00.000Z')")
  old.run("PRAGMA user_version = 1")
  old.close()
  const copied = await raw(backup.pipe(Effect.provide(rawClient)))
  const target = Option.getOrThrow(copied)
  expect(target).toBe(`${file}.v1.bak`)
  expect(Fs.statSync(target).mode & 0o777).toBe(0o600)
  // Raised now, so a second backup has nothing to copy.
  const raised = new Database(file)
  raised.run(`PRAGMA user_version = ${stateVersion}`)
  raised.close()
  expect(await raw(backup.pipe(Effect.provide(rawClient)))).toEqual(Option.none())
  // Restored: the version and rows of the copy, no WAL beside it.
  expect(await raw(restore(target))).toBe(file)
  const back = new Database(file, { readonly: true })
  expect(back.query("PRAGMA user_version").get()).toEqual({ user_version: 1 })
  expect(back.query("SELECT channel FROM last_looked").all()).toEqual([{ channel: "proj" }])
  back.close()
  expect(Fs.statSync(file).mode & 0o777).toBe(0o600)
  expect(Fs.readdirSync(dir).filter((name) => name.includes(".restore."))).toEqual([])
})
