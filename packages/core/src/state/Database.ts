/**
 * Where the state database is, the schema version this checkout's migrations reach, and the database's own version.
 * Free of Effect: the Stop hook's entry reads the database with `bun:sqlite` before it loads Effect (apps/cli's
 * `wake.ts` and `Sessions.ts`); `State` reads the same rule through Config.
 */
import { Database } from "bun:sqlite"
import * as Fs from "node:fs"
import { homedir } from "node:os"
import * as Path from "node:path"

/** `PRAGMA user_version` after this checkout's last migration. */
export const stateVersion = 9

type Env = Readonly<Record<string, string | undefined>>

/** `$XDG_STATE_HOME/orchestration` (an empty one is unset, as launch.sh reads it). */
const stateDir = (env: Env) => Path.join(env.XDG_STATE_HOME || Path.join(homedir(), ".local", "state"), "orchestration")

/** `ORCH_DB`, else `state.db` in `stateDir`. */
export const databaseFile = (env: Env = process.env) =>
  Path.resolve(env.ORCH_DB || Path.join(stateDir(env), "state.db"))

/**
 * Runs `read` on the database opened read only; throws when it is missing or cannot be read. It waits for a lock as
 * `State`'s client does: another process closing the database holds one briefly, and a Stop hook that cannot read whose
 * session it is ends without a listener.
 */
export const readOnly = <A>(database: string, read: (db: Database) => A): A => {
  const db = new Database(database, { readonly: true })
  try {
    db.run("PRAGMA busy_timeout = 5000")
    return read(db)
  } finally {
    db.close()
  }
}

/** A column of the one row a query gives, checked by hand. */
export const field = (row: unknown, name: string): unknown =>
  typeof row === "object" && row !== null && name in row ? Reflect.get(row, name) : undefined

/** The database's schema version (`PRAGMA user_version`): 0 when there is no database yet. Throws when unreadable. */
export const versionOf = (database: string): number => {
  if (!Fs.existsSync(database)) return 0
  const version = readOnly(database, (db) => field(db.prepare("PRAGMA user_version").get(), "user_version"))
  return typeof version === "number" ? version : 0
}
