import { SqliteMigrator } from "@effect/sql-sqlite-bun"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

/** Each migration by name, in order: a test builds an older database from the first of them. */
export const steps = {
  "0001_services": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE watcher_findings (
      key TEXT PRIMARY KEY CHECK (json_valid(key)), task TEXT NOT NULL,
      seen_at INTEGER NOT NULL, alerted INTEGER NOT NULL DEFAULT 0 CHECK (alerted IN (0, 1))
    ) STRICT`
    yield* sql`CREATE INDEX watcher_findings_task ON watcher_findings (task)`
    yield* sql`CREATE TABLE watcher_said (
      key TEXT PRIMARY KEY CHECK (json_valid(key)), task TEXT NOT NULL
    ) STRICT`
    yield* sql`CREATE INDEX watcher_said_task ON watcher_said (task)`
    yield* sql`CREATE TABLE watcher_releases (
      task TEXT NOT NULL, park TEXT NOT NULL, due TEXT NOT NULL CHECK (json_valid(due)),
      tries INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (task, park)
    ) STRICT`
    yield* sql`CREATE TABLE follower_prs (key TEXT PRIMARY KEY, entry TEXT NOT NULL CHECK (json_valid(entry))) STRICT`
    yield* sql`CREATE TABLE follower_tags (key TEXT PRIMARY KEY, entry TEXT NOT NULL CHECK (json_valid(entry))) STRICT`
    yield* sql`CREATE TABLE follower_owners (key TEXT PRIMARY KEY, tasks TEXT NOT NULL CHECK (json_valid(tasks))) STRICT`
    yield* sql`CREATE TABLE follower_subscriptions (
      key TEXT PRIMARY KEY, sub TEXT NOT NULL CHECK (json_valid(sub))
    ) STRICT`
    yield* sql`CREATE TABLE follower_told (key TEXT PRIMARY KEY) STRICT`
    yield* sql`CREATE TABLE follower_outbox (
      seq INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind = 'reply'),
      to_id TEXT NOT NULL, text TEXT NOT NULL,
      tries INTEGER NOT NULL DEFAULT 0
    ) STRICT`
    yield* sql`CREATE TABLE last_looked (channel TEXT PRIMARY KEY, at TEXT NOT NULL) STRICT`
    yield* sql`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`
    yield* sql`PRAGMA user_version = 1`
  }),
  "0002_wake": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // The profile's newest listener: a row from another boot, or whose pid now names another process, is dead.
    yield* sql`CREATE TABLE listeners (
      profile TEXT PRIMARY KEY,
      pid INTEGER NOT NULL CHECK (pid > 0),
      started TEXT NOT NULL,
      boot TEXT NOT NULL,
      by_hook INTEGER NOT NULL CHECK (by_hook IN (0, 1)),
      agent_session TEXT,
      pane TEXT,
      cancelled INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1)),
      registered_at TEXT NOT NULL
    ) STRICT`
    yield* sql`CREATE TABLE wake_points (
      profile TEXT PRIMARY KEY,
      job TEXT CHECK (job IS NULL OR json_valid(job)),
      cursor TEXT,
      failing INTEGER NOT NULL DEFAULT 0 CHECK (failing >= 0),
      at TEXT NOT NULL,
      CHECK ((job IS NULL) = (cursor IS NULL))
    ) STRICT`
    yield* sql`CREATE TABLE bindings (
      agent_session TEXT PRIMARY KEY CHECK (length(agent_session) BETWEEN 1 AND 128),
      profile TEXT NOT NULL UNIQUE,
      bound_at TEXT NOT NULL
    ) STRICT`
    yield* sql`CREATE TABLE wake_log (
      id INTEGER PRIMARY KEY,
      profile TEXT NOT NULL, pid INTEGER NOT NULL, at TEXT NOT NULL, line TEXT NOT NULL
    ) STRICT`
    yield* sql`CREATE INDEX wake_log_profile_at ON wake_log (profile, at)`
    yield* sql`CREATE INDEX wake_log_at ON wake_log (at)`
    yield* sql`PRAGMA user_version = 2`
  }),
  "0003_release_hold": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // A release kept its hold as words (`kind: reason`) before it kept the `Hold`: words read the same for two holds,
    // so one is not made back into a hold. A release is kept only for the minute before its reply is settled.
    yield* sql`DELETE FROM watcher_releases WHERE json_type(due, '$.hold') = 'text'`
    yield* sql`PRAGMA user_version = 3`
  }),
  "0004_launches": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE tokens (
      hash TEXT PRIMARY KEY CHECK (length(hash) = 64),
      profile TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('lead', 'worker')),
      channel TEXT NOT NULL,
      task TEXT,
      cwd TEXT NOT NULL,
      path TEXT NOT NULL,
      board TEXT NOT NULL,
      rex_session TEXT,
      created_at TEXT NOT NULL,
      CHECK ((role = 'worker') = (task IS NOT NULL))
    ) STRICT`
    yield* sql`CREATE TABLE launches (
      block TEXT PRIMARY KEY,
      profile TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('lead', 'worker')),
      runtime TEXT NOT NULL CHECK (runtime IN ('claude', 'codex')),
      channel TEXT NOT NULL,
      task TEXT,
      rex_session TEXT,
      agent_session TEXT,
      title TEXT NOT NULL,
      cwd TEXT NOT NULL,
      argv TEXT NOT NULL CHECK (json_valid(argv)),
      env TEXT NOT NULL CHECK (json_valid(env)),
      cursor TEXT,
      token_hash TEXT REFERENCES tokens (hash) ON DELETE SET NULL,
      resume TEXT CHECK (resume IS NULL OR json_valid(resume)),
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      CHECK ((role = 'worker') = (task IS NOT NULL))
    ) STRICT`
    // One open launch per profile: a second copy of an agent answers each wake twice.
    yield* sql`CREATE UNIQUE INDEX launches_open_profile ON launches (profile) WHERE closed_at IS NULL`
    yield* sql`CREATE INDEX launches_profile_opened ON launches (profile, opened_at)`
    yield* sql`CREATE INDEX launches_token ON launches (token_hash)`
    yield* sql`CREATE TABLE starts (
      task TEXT PRIMARY KEY,
      holder TEXT NOT NULL,
      pid INTEGER NOT NULL CHECK (pid > 0),
      started TEXT,
      boot TEXT NOT NULL,
      ns TEXT NOT NULL,
      at TEXT NOT NULL
    ) STRICT`
    yield* sql`PRAGMA user_version = 4`
  }),
  "0005_launch_closing": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE launches ADD COLUMN closing_at TEXT`
    yield* sql`PRAGMA user_version = 5`
  }),
  "0006_launch_profile": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // How a launch ran, as data a resume starts from: its model, its own CLI arguments and its runtime profile's
    // version. A launch before this keeps its model, read from its command line before its `--`, so its resume keeps
    // it; its CLI arguments are not told apart from launch's own, so they are none.
    yield* sql`ALTER TABLE launches ADD COLUMN model TEXT`
    yield* sql`ALTER TABLE launches ADD COLUMN cli TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(cli))`
    yield* sql`ALTER TABLE launches ADD COLUMN profile_version INTEGER`
    yield* sql`UPDATE launches SET model = (
      SELECT name.value FROM json_each(launches.argv) AS flag, json_each(launches.argv) AS name
      WHERE name.key = flag.key + 1 AND flag.value IN ('--model', '-m')
        AND NOT EXISTS (SELECT 1 FROM json_each(launches.argv) AS dash WHERE dash.value = '--' AND dash.key < flag.key)
      ORDER BY flag.key LIMIT 1)`
    yield* sql`PRAGMA user_version = 6`
  }),
  "0007_web_push": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      keys TEXT NOT NULL CHECK (json_valid(keys)),
      enrolled_at INTEGER NOT NULL
    )`
    yield* sql`CREATE TABLE push_deliveries (
      endpoint TEXT NOT NULL REFERENCES push_subscriptions(endpoint) ON DELETE CASCADE,
      alert TEXT NOT NULL,
      PRIMARY KEY (endpoint, alert)
    )`
    yield* sql`PRAGMA user_version = 7`
  }),
  "0008_drop_unused": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`DROP TABLE push_deliveries`
    yield* sql`DROP TABLE push_subscriptions`
    yield* sql`DROP TABLE follower_tags`
    yield* sql`DROP TABLE follower_subscriptions`
    yield* sql`DROP TABLE watcher_releases`
    yield* sql`PRAGMA user_version = 8`
  }),
  // The programs are checked where a row is decoded (`Runtime`), so that a new one needs no migration.
  "0009_any_program": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE launches RENAME TO previous_launches`
    yield* sql`CREATE TABLE launches (
      block TEXT PRIMARY KEY,
      profile TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('lead', 'worker')),
      runtime TEXT NOT NULL,
      channel TEXT NOT NULL,
      task TEXT,
      rex_session TEXT,
      agent_session TEXT,
      title TEXT NOT NULL,
      cwd TEXT NOT NULL,
      argv TEXT NOT NULL CHECK (json_valid(argv)),
      env TEXT NOT NULL CHECK (json_valid(env)),
      cursor TEXT,
      token_hash TEXT REFERENCES tokens (hash) ON DELETE SET NULL,
      resume TEXT CHECK (resume IS NULL OR json_valid(resume)),
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      closing_at TEXT,
      model TEXT,
      cli TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(cli)),
      profile_version INTEGER,
      CHECK ((role = 'worker') = (task IS NOT NULL))
    ) STRICT`
    yield* sql`INSERT INTO launches SELECT * FROM previous_launches`
    yield* sql`DROP TABLE previous_launches`
    yield* sql`CREATE UNIQUE INDEX launches_open_profile ON launches (profile) WHERE closed_at IS NULL`
    yield* sql`CREATE INDEX launches_profile_opened ON launches (profile, opened_at)`
    yield* sql`CREATE INDEX launches_token ON launches (token_hash)`
    yield* sql`PRAGMA user_version = 9`
  })
}

export const migrations = SqliteMigrator.fromRecord(steps)
