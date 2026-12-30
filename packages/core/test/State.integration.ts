import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-bun"
import { ConfigProvider, DateTime, Effect, Exit, Layer, Option, Record } from "effect"
import { State } from "../src/State.ts"
import { Key, Said } from "../src/state/Checks.ts"
import { stateVersion, versionOf } from "../src/state/Database.ts"
import type { Kept, Pending } from "../src/state/Follower.ts"
import { steps } from "../src/state/Migrations.ts"
import { repoTestDir } from "./RepoTestDir.ts"

const directories: Array<string> = []
const fixture = () => {
  const xdg = repoTestDir("orchestration-state-")
  directories.push(xdg)
  const file = Path.join(xdg, "orchestration", "state.db")
  const run = <A, E>(effect: Effect.Effect<A, E, State>, migrate = false) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          State.fromConfig(migrate).pipe(
            Layer.provideMerge(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: { XDG_STATE_HOME: xdg, ORCH_DB: file } }))
            )
          )
        )
      )
    )
  return { file, run }
}
/** Migrates `file` as the checkout whose newest migration was `last` did. */
const migrateThrough = (file: string, last: keyof typeof steps) => {
  Fs.mkdirSync(Path.dirname(file), { recursive: true, mode: 0o700 })
  const loader = SqliteMigrator.fromRecord(Record.filter(steps, (_, name) => name <= last))
  return Effect.runPromise(SqliteMigrator.run({ loader }).pipe(Effect.provide(SqliteClient.layer({ filename: file }))))
}
afterEach(() => {
  for (const dir of directories.splice(0)) Fs.rmSync(dir, { recursive: true, force: true })
})

const at = "2026-12-04T16:29:00.000Z"
const item = (key: string, tries = 0): Pending => ({ kind: "reply", to: "7", text: "probe", key, tries })

test("the Stop hook's read waits while another process holds the database", async () => {
  const { file, run } = fixture()
  await run(Effect.void, true)
  const script = `const db = new (require("bun:sqlite").Database)(process.argv[1])
    db.run("PRAGMA locking_mode = EXCLUSIVE")
    db.run("BEGIN EXCLUSIVE")
    console.log("locked")
    setTimeout(() => db.close(), 300)`
  const holder = Bun.spawn([process.execPath, "-e", script, file], { stdout: "pipe" })
  await holder.stdout.getReader().read()
  expect(versionOf(file)).toBe(stateVersion)
  await holder.exited
})

test("keeps the watcher's checks", async () => {
  const { run } = fixture()
  const key = Key.cases.Owner.make({ task: "7", message: "9" })
  const checks = {
    seen: [{ key, at: DateTime.makeUnsafe(at) }],
    alerted: [key],
    panes: [Said.cases.Idle.make({ task: "7" })]
  }
  await run(Effect.void, true)
  await run(State.use((store) => store.saveChecks(checks)))
  expect(await run(State.use((store) => store.readChecks))).toEqual(checks)
})

test("opens a private WAL database and changes only the follower rows that differ", async () => {
  const { file, run } = fixture()
  const initial: Kept = {
    prs: { "sample/demo#2": { thread: "12" }, "sample/demo#3": { thread: "13" } },
    owners: { "sample/demo#2": ["7"] },
    told: [],
    outbox: [item("z"), item("a")]
  }
  await run(Effect.void, true)
  await run(State.use((store) => store.saveFollower(initial)))
  const db = new Database(file)
  try {
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" })
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: stateVersion })
    expect(Fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(Fs.statSync(Path.dirname(file)).mode & 0o777).toBe(0o700)
    db.run("CREATE TABLE audit (key TEXT NOT NULL)")
    for (const [op, row] of [
      ["INSERT", "new"],
      ["UPDATE", "new"],
      ["DELETE", "old"]
    ]) {
      db.run(`CREATE TRIGGER audit_${op} AFTER ${op} ON follower_prs BEGIN INSERT INTO audit VALUES (${row}.key); END`)
    }
    await run(
      State.use((store) =>
        store.saveFollower({
          ...initial,
          prs: { ...initial.prs, "sample/demo#2": { thread: "14" } },
          outbox: [item("z", 1), item("a")]
        })
      )
    )
    expect(db.query("SELECT key FROM audit").all()).toEqual([{ key: "sample/demo#2" }])
    expect(Fs.statSync(`${file}-wal`).mode & 0o777).toBe(0o600)
    expect(Fs.statSync(`${file}-shm`).mode & 0o777).toBe(0o600)
    const follower = await run(State.use((store) => store.readFollower))
    expect(follower.outbox).toEqual([item("z", 1), item("a")])

    db.run(`CREATE TRIGGER refuse_outbox BEFORE INSERT ON follower_outbox BEGIN SELECT RAISE(ABORT, 'full'); END`)
    const write = await run(
      State.use((store) =>
        store
          .saveFollower({
            ...follower,
            prs: { "sample/demo#2": { thread: "15" } },
            outbox: [...follower.outbox, item("next")]
          })
          .pipe(Effect.exit)
      )
    )
    expect(Exit.isFailure(write)).toBe(true)
    expect(await run(State.use((store) => store.readFollower))).toEqual(follower)

    db.run(`UPDATE follower_prs SET entry = '{"thread":4}' WHERE key = 'sample/demo#2'`)
    const recovered = await run(State.use((store) => store.readFollower))
    expect(recovered.prs).toEqual({ "sample/demo#3": { thread: "13" } })
    expect(recovered.outbox).toEqual(follower.outbox)

    // A last read of a shape no longer kept costs that read alone: its thread stays, so no new root is posted.
    db.run(
      `UPDATE follower_prs SET entry = '{"thread":"13","green":"abc","last":{"head":1}}' WHERE key = 'sample/demo#3'`
    )
    expect((await run(State.use((store) => store.readFollower))).prs).toEqual({
      "sample/demo#3": { thread: "13", green: "abc" }
    })
  } finally {
    db.close()
  }
})

test("a release kept with its hold as words is dropped by the migration that keeps the Hold", async () => {
  const { file } = fixture()
  // The database as it stood before 0003: migrated by 0001 and 0002 only, with a release whose hold is its words.
  await migrateThrough(file, "0002_wake")
  const db = new Database(file)
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 })
    const insert = "INSERT INTO watcher_releases (task, park, due, tries) VALUES ('7', ?, ?, 1)"
    db.run(insert, ["8", JSON.stringify({ hold: { _tag: "Park", words: "probe" } })])
    db.run(insert, ["9", JSON.stringify({ hold: "park: probe" })])
  } finally {
    db.close()
  }
  await migrateThrough(file, "0003_release_hold")
  const after = new Database(file)
  try {
    expect(after.query("SELECT park FROM watcher_releases").all()).toEqual([{ park: "8" }])
  } finally {
    after.close()
  }
})

test("migrating a version-4 launch records no closing intent and preserves its close time", async () => {
  const { file, run } = fixture()
  await migrateThrough(file, "0004_launches")
  const db = new Database(file)
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 4 })
    db.run(`INSERT INTO launches (block, profile, role, runtime, channel, title, cwd, argv, env, opened_at, closed_at)
      VALUES ('block:old', 'sample-lead', 'lead', 'claude', 'sample', 'Sample', '/tmp',
        '[]', '{}', '2026-12-07T08:00:00.000Z', '2026-12-07T09:00:00.000Z')`)
  } finally {
    db.close()
  }
  const migrated = await run(
    State.use((store) => store.launches.ofPane("block:old")),
    true
  )
  const launch = Option.getOrThrow(migrated)
  expect(launch.closing_at).toEqual(Option.none())
  expect(Option.isSome(launch.closed_at)).toBe(true)
})

test("migrating version-5 launches keeps each one's model, from before its --, and binds no session", async () => {
  const { file, run } = fixture()
  await migrateThrough(file, "0005_launch_closing")
  const rows: ReadonlyArray<readonly [string, string, string]> = [
    // A Codex launch closed with a saved command: its session stays unbound, and its resume is refused.
    ["block:saved", "codex", '["codex","-m","gpt-x","-a","never","go"]'],
    [
      "block:claude",
      "claude",
      '["claude","--session-id","00000000-0000-4000-8000-00000000000b","--model","opus","--","go"]'
    ],
    // A model after the `--` is the prompt's, not the launch's.
    ["block:prompt", "claude", '["claude","--session-id","00000000-0000-4000-8000-00000000000d","--","--model","opus"]']
  ]
  const db = new Database(file)
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 5 })
    for (const [block, runtime, argv] of rows)
      db.run(
        `INSERT INTO launches (block, profile, role, runtime, channel, title, cwd, argv, env, opened_at, closed_at,
          resume)
        VALUES (?, ?, 'lead', ?, 'sample', 'Sample', '/tmp', ?, '{}', '2026-12-07T08:00:00.000Z',
          '2026-12-07T09:00:00.000Z', '["codex","resume","019a0000-0000-7000-8000-00000000000a"]')`,
        [block, `sample-${block.slice(6)}`, runtime, argv]
      )
  } finally {
    db.close()
  }
  const read = (block: `block:${string}`) =>
    run(
      State.use((store) => store.launches.ofPane(block).pipe(Effect.map(Option.getOrThrow))),
      true
    )
  const saved = await read("block:saved")
  expect(saved.agent_session).toEqual(Option.none())
  expect(saved.model).toEqual(Option.some("gpt-x"))
  expect(saved.cli).toEqual([])
  expect(saved.profile_version).toEqual(Option.none())
  expect((await read("block:claude")).model).toEqual(Option.some("opus"))
  expect((await read("block:prompt")).model).toEqual(Option.none())
})

test("services check the schema version", async () => {
  const { file, run } = fixture()
  const unopened = await Effect.runPromiseExit(Effect.void.pipe(Effect.provide(State.layer(file))))
  expect(Exit.isFailure(unopened)).toBe(true)
  expect(Fs.existsSync(file)).toBe(false)
  await run(Effect.void, true)
  const db = new Database(file)
  try {
    db.run(`PRAGMA user_version = ${stateVersion + 1}`)
    const mismatched = await Effect.runPromiseExit(Effect.void.pipe(Effect.provide(State.layer(file))))
    expect(Exit.isFailure(mismatched)).toBe(true)
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: stateVersion + 1 })
  } finally {
    db.close()
  }
})

test("0009 keeps the launches and what guards them, and takes any program's name", async () => {
  const { file } = fixture()
  await migrateThrough(file, "0008_drop_unused")
  const insert = (db: Database, block: string, runtime: string) =>
    db.run(
      `INSERT INTO launches (block, profile, role, runtime, channel, task, title, cwd, argv, env, opened_at)
      VALUES (?, 'sample-fix', 'worker', ?, 'sample', '17', 'Sample', '/tmp', '[]', '{}', '2026-12-07T08:00:00.000Z')`,
      [block, runtime]
    )
  const shape = (db: Database) => ({
    columns: db.query("PRAGMA table_info(launches)").all(),
    keys: db.query("PRAGMA foreign_key_list(launches)").all(),
    indexes: db.query("SELECT name, sql FROM sqlite_master WHERE tbl_name = 'launches' AND type = 'index'").all()
  })
  const earlier = new Database(file)
  expect(() => insert(earlier, "block:a", "antigravity")).toThrow("CHECK")
  insert(earlier, "block:b", "codex")
  const rows = earlier.query("SELECT * FROM launches").all()
  const was = shape(earlier)
  earlier.close()

  await migrateThrough(file, "0009_any_program")
  using db = new Database(file)
  expect(db.query("SELECT * FROM launches").all()).toEqual(rows)
  expect(shape(db)).toEqual(was)
  // One open launch a profile, still.
  expect(() => insert(db, "block:a", "antigravity")).toThrow("UNIQUE")
  db.run("UPDATE launches SET closed_at = '2026-12-07T09:00:00.000Z'")
  insert(db, "block:a", "a-later-program")
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([])
})
