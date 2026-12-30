import { Database } from "bun:sqlite"
import * as Crypto from "node:crypto"
import type { BoardId, TokenHash } from "@orchestration/core/Ids"
import { tokenHash } from "@orchestration/core/LaunchRecord"
import { Token, type TokenWhere } from "@orchestration/core/state/Launches"
import { DateTime, Schema } from "effect"

/** A lead's token on its channel, for its hash. */
export const leadToken =
  (where: TokenWhere) =>
  (hash: TokenHash): Token =>
    Token.cases.lead.make({ ...where, role: "lead", hash, created_at: DateTime.nowUnsafe() })

/** A worker's token on `task`, for its hash. */
export const workerToken =
  (where: TokenWhere, task: BoardId) =>
  (hash: TokenHash): Token =>
    Token.cases.worker.make({ ...where, role: "worker", task, hash, created_at: DateTime.nowUnsafe() })

/**
 * What launch.sh keeps for a launch the MCP endpoint serves: a new token's row in the state database `database`
 * (migrated), as it writes it before the pane opens. The token, and its hash.
 */
export const putToken = (database: string, tokenOf: (hash: TokenHash) => Token) => {
  const raw = Crypto.randomBytes(32).toString("base64url")
  const hash = tokenHash(raw)
  const row = Schema.encodeSync(Token)(tokenOf(hash))
  const columns = Object.keys(row)
  const db = new Database(database)
  try {
    db.run("PRAGMA busy_timeout = 5000")
    db.prepare(`INSERT INTO tokens (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(
      ...Object.values(row)
    )
  } finally {
    db.close()
  }
  return { token: raw, hash }
}
