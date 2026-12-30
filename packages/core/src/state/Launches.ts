/**
 * The launches' tables: `launches` (each pane a launch opened: who runs in it, how, and whether it was closed),
 * `tokens` (each live MCP token's SHA-256 and who it names: the Board app's endpoint looks a caller up here) and
 * `starts` (who is starting a task now). One row Schema each; the rules are constraints: one open launch per profile
 * (a partial UNIQUE index), a worker's launch and token name its task and a lead's none, and a launch's token is
 * forgotten with the token's row. packages/agents' `Launch` writes them; the Stop hook reads `launches` raw (apps/cli's
 * `Agent.ts`).
 */
import { DateTime, Effect, Equal, Option, Schema } from "effect"
import { type SqlClient, type SqlError, SqlSchema } from "effect/sql"
import { BoardId, Profile, RexSessionId, SessionId, TokenHash } from "../Ids.ts"
import { agentOf, launchedFields, LaunchEnv, leadFields, Pane, Runtime, workerFields } from "../LaunchRecord.ts"
import { programs } from "../Program.ts"

export { TokenHash }

const Argv = Schema.fromJsonString(Schema.Array(Schema.String))

/** A time as the tables keep it: ISO 8601, to the millisecond. */
const At = Schema.DateTimeUtcFromString

const launchFields = {
  /** The pane: `block:<id>`. */
  block: Pane,
  runtime: Runtime,
  /** The Rex session the pane is in, when Rex said. */
  rex_session: Schema.OptionFromNullOr(RexSessionId),
  /** The tab's and pane's name for the director. */
  title: Schema.String,
  cwd: Schema.String,
  /** The agent's command line, as the pane's program ran it (after `env` and the token's wrapper). */
  argv: Argv,
  env: Schema.fromJsonString(LaunchEnv),
  /** The pane's MCP token, while it has one. */
  token_hash: Schema.OptionFromNullOr(TokenHash),
  /**
   * The command older code's `close` saved: a resume with no bound session prints it; a resume starts from
   * `agent_session`.
   */
  resume: Schema.OptionFromNullOr(Argv),
  opened_at: At,
  /** The model it was given; none: its runtime's default. */
  model: Schema.OptionFromNullOr(Schema.NonEmptyString),
  /** The CLI arguments of its own it was given after `--`, which a resume gives again. */
  cli: Argv,
  /** The version of the runtime profile it started under (`VERSION` in packages/agents' `Program`); none before profiles. */
  profile_version: Schema.OptionFromNullOr(Schema.Int),
  /** A deliberate close that has started but has yet to confirm the Rex result. */
  closing_at: Schema.OptionFromNullOr(At),
  /**
   * The Board's cursor before the pane opened (where the Stop hook's first listener starts), the Claude session its
   * command line fixed (none for Codex), and when the pane was closed or found gone: the columns the hook reads.
   */
  ...launchedFields
}
/** A pane a launch opened: a lead's (its `task` NULL) or a worker's, as `role` says. */
export const Launch = Schema.Union([
  Schema.Struct({ ...leadFields, ...launchFields }),
  Schema.Struct({ ...workerFields, ...launchFields })
]).pipe(Schema.toTaggedUnion("role"))
export type Launch = typeof Launch.Type

/** A project's worker panes on `board` that no close has recorded. */
export const openWorkers = (launches: ReadonlyArray<Launch>, channel: string, board: string) =>
  launches
    .filter(Launch.guards.worker)
    .filter((w) => w.channel === channel && w.env.BOARD_URL === board && Option.isNone(w.closed_at))

// Longer than Rex's close deadline. If launch.sh dies, a live pane can crash normally once the mark expires.
const closeWindow = "1 minute"
const closeCutoff = DateTime.subtractDuration(closeWindow)

export const deliberateExit = (seenAt: DateTime.Utc) => (launch: Launch) =>
  Option.isSome(launch.closed_at) ||
  Option.exists(
    launch.closing_at,
    (at) => DateTime.isLessThanOrEqualTo(at, seenAt) && DateTime.isGreaterThan(at, closeCutoff(seenAt))
  )

/**
 * Who holds a token and where its pane runs: what a lead's and a worker's rows share, but the token's hash and when it
 * was made.
 */
export const TokenWhere = Schema.Struct({
  profile: leadFields.profile,
  channel: leadFields.channel,
  /** The pane's folder and PATH, which a worker it starts gets too. */
  cwd: Schema.String,
  path: Schema.String,
  /** The Board the pane works on (its BOARD_URL): a launch on another Board is not the endpoint's. */
  board: Schema.String,
  /** The pane's Rex session, written once the pane is open: where a lead's workers open. */
  rex_session: Schema.OptionFromNullOr(RexSessionId)
})
export type TokenWhere = typeof TokenWhere.Type

const tokenFields = { ...TokenWhere.fields, hash: TokenHash, created_at: At }
/** A live MCP token: who the agent holding it is (a lead, its `task` NULL, or a worker), and where it runs. */
export const Token = Schema.Union([
  Schema.Struct({ ...leadFields, ...tokenFields }),
  Schema.Struct({ ...workerFields, ...tokenFields })
]).pipe(Schema.toTaggedUnion("role"))
export type Token = typeof Token.Type

/** Who is starting a task: the process (named for good, as `Proc.Held`) and which of its starts. */
export const Start = Schema.Struct({
  task: BoardId,
  /** The start's own id: two starts in one process (the Board app) are two holders. */
  holder: Schema.String,
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  /** When the holder started, in clock ticks since boot: none when it could not read it. */
  started: Schema.OptionFromNullOr(Schema.String),
  boot: Schema.String,
  /** The holder's PID namespace: a pid is judged only in its own. */
  ns: Schema.String,
  /** When it took the start. */
  at: At
})
export type Start = typeof Start.Type

/** A launch of a profile that has one open already: the pane it is open in. */
export class ProfileOpen extends Schema.TaggedError<ProfileOpen>()("ProfileOpen", {
  profile: Profile,
  block: Pane
}) {}

export class CloseInProgress extends Schema.TaggedError<CloseInProgress>()("CloseInProgress", {
  block: Pane
}) {
  override get message(): string {
    return `another close of ${this.block} is in progress`
  }
}

const now = DateTime.now

export const makeLaunches = (sql: SqlClient.SqlClient) => {
  const findLaunch = SqlSchema.findOneOption({
    Request: Pane,
    Result: Launch,
    execute: (block) => sql`SELECT * FROM launches WHERE block = ${block}`
  })
  const findOpen = SqlSchema.findOneOption({
    Request: Profile,
    Result: Launch,
    execute: (profile) => sql`SELECT * FROM launches WHERE profile = ${profile} AND closed_at IS NULL`
  })
  const openForTask = SqlSchema.findAll({
    Request: BoardId,
    Result: Launch.cases.worker,
    execute: (task) => sql`SELECT * FROM launches WHERE task = ${task} AND closed_at IS NULL`
  })
  const findNewest = SqlSchema.findOneOption({
    Request: Profile,
    Result: Launch,
    execute: (profile) =>
      sql`SELECT * FROM launches WHERE profile = ${profile} ORDER BY opened_at DESC, rowid DESC LIMIT 1`
  })
  const workersOfTask = SqlSchema.findAll({
    Request: BoardId,
    Result: Launch.cases.worker,
    execute: (task) => sql`SELECT * FROM launches WHERE task = ${task} ORDER BY opened_at DESC, rowid DESC`
  })
  const openOfSession = SqlSchema.findOneOption({
    Request: SessionId,
    Result: Launch,
    execute: (session) => sql`SELECT * FROM launches WHERE agent_session = ${session} AND closed_at IS NULL LIMIT 1`
  })
  const allLaunches = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Launch,
    execute: () => sql`SELECT * FROM launches ORDER BY rowid`
  })
  // A pane's launch replaces an older one of the same pane; the profile's open launch is the index's to keep one.
  const putLaunch = SqlSchema.void({
    Request: Launch,
    execute: (row) => sql`INSERT INTO launches ${sql.insert(row)} ON CONFLICT (block) DO UPDATE SET
      ${sql.update(row, ["block"])}`
  })
  const findToken = SqlSchema.findOneOption({
    Request: TokenHash,
    Result: Token,
    execute: (hash) => sql`SELECT * FROM tokens WHERE hash = ${hash}`
  })
  const allTokens = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Token,
    execute: () => sql`SELECT * FROM tokens ORDER BY rowid`
  })
  const putToken = SqlSchema.void({ Request: Token, execute: (row) => sql`INSERT INTO tokens ${sql.insert(row)}` })
  const findStart = SqlSchema.findOneOption({
    Request: BoardId,
    Result: Start,
    execute: (task) => sql`SELECT * FROM starts WHERE task = ${task}`
  })
  const putStart = SqlSchema.void({
    Request: Start,
    execute: (row) => sql`INSERT INTO starts ${sql.insert(row)} ON CONFLICT (task) DO UPDATE SET
      ${sql.update(row, ["task"])}`
  })
  const setTokenSession = SqlSchema.void({
    Request: Schema.Struct({ hash: TokenHash, session: RexSessionId }),
    execute: ({ hash, session }) => sql`UPDATE tokens SET rex_session = ${session} WHERE hash = ${hash}`
  })
  const deleteToken = SqlSchema.void({
    Request: TokenHash,
    execute: (hash) => sql`DELETE FROM tokens WHERE hash = ${hash}`
  })
  const deleteStart = SqlSchema.void({
    Request: Schema.Struct({ task: BoardId, holder: Schema.String }),
    execute: ({ task, holder }) => sql`DELETE FROM starts WHERE task = ${task} AND holder = ${holder}`
  })
  const encodeAt = Schema.encodeEffect(At)
  // Each deletes tokens and returns the hashes it forgot, for their files to go too.
  const Forgotten = Schema.Struct({ hash: TokenHash })
  const hashesOf = (rows: ReadonlyArray<typeof Forgotten.Type>) => rows.map(({ hash }) => hash)
  const forgetOpenToken = SqlSchema.findAll({
    Request: Pane,
    Result: Forgotten,
    execute: (block) => sql`DELETE FROM tokens WHERE hash =
      (SELECT token_hash FROM launches WHERE block = ${block} AND closed_at IS NULL) RETURNING hash`
  })
  // Tokens made before a time that no open launch holds: a launch that died between its token and its record, or
  // one closed before closing forgot tokens.
  const forgetUnheld = SqlSchema.findAll({
    Request: At,
    Result: Forgotten,
    execute: (before) => sql`DELETE FROM tokens WHERE created_at < ${before} AND hash NOT IN
      (SELECT token_hash FROM launches WHERE closed_at IS NULL AND token_hash IS NOT NULL) RETURNING hash`
  })

  /**
   * Marks the pane's launch closed, when it is open, and forgets its token, as a closed launch has none: the hashes
   * it forgot.
   */
  const close = (block: Pane) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const when = yield* now
        const at = yield* encodeAt(when)
        const forgotten = yield* forgetOpenToken(block)
        yield* sql`UPDATE launches SET closed_at = ${at}, closing_at = NULL
          WHERE block = ${block} AND closed_at IS NULL`
        return hashesOf(forgotten)
      })
    )

  return {
    /** The launch of a pane. */
    ofPane: findLaunch,
    /** The launch of the pane a `pane=` label names (`Labels.paneOf`): none for no pane. */
    ofLabelled: (
      pane: Option.Option<Pane>
    ): Effect.Effect<Option.Option<Launch>, Schema.SchemaError | SqlError.SqlError> =>
      Option.match(pane, { onNone: () => Effect.succeedNone, onSome: findLaunch }),
    /** The profile's open launch. */
    openOf: findOpen,
    openForTask,
    /** The profile's newest launch, open or closed. */
    newestOf: findNewest,
    /** The task's worker launches on every Board, open or closed, newest first. */
    workersOfTask,
    /** An open launch of the agent session. */
    openOfSession,
    all: allLaunches(undefined),

    /** Records a pane's launch; `ProfileOpen` when its profile has another open. */
    open: (launch: Launch) =>
      putLaunch(launch).pipe(
        Effect.catchReason("SqlError", "UniqueViolation", () =>
          findOpen(launch.profile).pipe(
            Effect.flatMap(
              Option.match({
                // Another write took the index's place and went since: ask again.
                onNone: (): Effect.Effect<void, ProfileOpen | Schema.SchemaError | SqlError.SqlError> =>
                  putLaunch(launch),
                onSome: ({ block }) => Effect.fail(new ProfileOpen({ profile: launch.profile, block }))
              })
            )
          )
        )
      ),

    close,
    /** Commits close intent before the Rex call. An interrupted attempt can be taken over after the close window. */
    beginClose: Effect.fnUntraced(function* (block: Pane) {
      const when = yield* now
      const at = yield* encodeAt(when)
      const cutoff = yield* encodeAt(closeCutoff(when))
      const marked = yield* sql`UPDATE launches SET closing_at = ${at}
        WHERE block = ${block} AND closed_at IS NULL AND (closing_at IS NULL OR closing_at <= ${cutoff})
        RETURNING block`
      if (marked.length > 0) return Option.some(when)
      const existing = yield* findLaunch(block)
      if (Option.exists(existing, ({ closed_at }) => Option.isNone(closed_at)))
        return yield* new CloseInProgress({ block })
      return Option.none<DateTime.Utc>()
    }),
    /** Clears this attempt's close intent if Rex refused it. */
    cancelClose: Effect.fnUntraced(function* (block: Pane, when: DateTime.Utc) {
      const at = yield* encodeAt(when)
      yield* sql`UPDATE launches SET closing_at = NULL WHERE block = ${block} AND closing_at = ${at}`
    }),

    /**
     * Binds the session a pane's Stop hook reports to its open launch of `profile`, when the launch fixed none
     * (Codex's): the one `launch.sh resume` starts again. A launch bound already, closed, or of another profile keeps
     * what it has.
     */
    bindSession: Effect.fnUntraced(function* (block: Pane, profile: Profile, session: SessionId) {
      // Read first: every turn's end asks, and almost every launch is bound already, so most never take the write lock.
      const unbound = sql`block = ${block} AND profile = ${profile} AND closed_at IS NULL AND agent_session IS NULL`
      const found = yield* sql`SELECT block FROM launches WHERE ${unbound}`
      if (found.length > 0) yield* sql`UPDATE launches SET agent_session = ${session} WHERE ${unbound}`
    }),

    /** The token of a hash: none for one never given, or forgotten since (a close, a resume). */
    token: findToken,
    tokens: allTokens(undefined),
    putToken,
    /** Writes the Rex session the token's pane opened in. */
    tokenSession: (hash: TokenHash, session: RexSessionId) => setTokenSession({ hash, session }),
    /** Forgets a token: its agent's calls get 401, and its launch keeps no hash. */
    dropToken: deleteToken,
    // Compare both snapshots inside the transaction. The foreign key clears just the hash on
    // the still-open launch, leaving its session and cursor for a pinned resume.
    retireWorkerToken: (worker: typeof Launch.cases.worker.Type, token: Token) =>
      sql.withTransaction(
        Effect.gen(function* () {
          if (
            !programs[worker.runtime].readsTokenOnce ||
            !Equal.equals(agentOf(worker), agentOf(token)) ||
            !Option.contains(worker.token_hash, token.hash) ||
            !token.board ||
            worker.env.BOARD_URL !== token.board ||
            worker.env.BOARD_PROFILE !== token.profile ||
            worker.cwd !== token.cwd ||
            worker.env.PATH !== token.path ||
            Option.isNone(worker.rex_session) ||
            !Equal.equals(worker.rex_session, token.rex_session) ||
            DateTime.isGreaterThan(token.created_at, worker.opened_at)
          )
            return false
          const open = yield* openForTask(worker.task)
          const same = open.filter((row) => row.env.BOARD_URL === token.board)
          const at = yield* now
          if (same.length !== 1 || !Equal.equals(same[0], worker) || deliberateExit(at)(worker)) return false
          const current = yield* findToken(token.hash)
          if (!Option.contains(current, token)) return false
          const deleted = yield* sql`DELETE FROM tokens WHERE hash = ${token.hash}
            AND NOT EXISTS (SELECT 1 FROM launches WHERE token_hash = ${token.hash} AND block <> ${worker.block})
            RETURNING hash`
          return deleted.length === 1
        })
      ),
    /** Forgets each token made before `before` that no open launch holds: their hashes. */
    sweepTokens: (before: DateTime.Utc) => Effect.map(forgetUnheld(before), hashesOf),

    /**
     * Takes the start of `start.task` unless a holder that `running` says still runs has it (one in this process
     * too): whether it did. Asked first without the write lock, as a start that waits asks again and again; then in
     * one write transaction, so two starts never both take it.
     */
    takeStart: Effect.fnUntraced(function* (start: Start, running: (held: Start) => boolean) {
      const held = Effect.map(findStart(start.task), Option.exists(running))
      const heldBefore = yield* held
      if (heldBefore) return false
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const heldAfter = yield* held
          if (heldAfter) return false
          yield* putStart(start)
          return true
        })
      )
    }),
    /** Lets go of a start, while `holder` still has it. */
    releaseStart: (task: BoardId, holder: string) => deleteStart({ task, holder })
  }
}
