/** Launches and tokens as the state database keeps them, for tests: whole rows with sample values, and a database. */
import * as Fs from "node:fs"
import * as Path from "node:path"
import { DateTime, Effect, Layer, Option } from "effect"
import { BoardId, Channel, Cursor, Profile, RexSessionId, SessionId, TokenHash } from "../src/Ids.ts"
import { State } from "../src/State.ts"
import { Launch, Token } from "../src/state/Launches.ts"
import { tempDir } from "./LocalBoard.ts"

type WorkerLaunch = typeof Launch.cases.worker.Type
type LeadLaunch = typeof Launch.cases.lead.Type
type WorkerToken = typeof Token.cases.worker.Type
type LeadToken = typeof Token.cases.lead.Type

/** What the sample launches share, whoever they are of. */
const launched = {
  block: "block:w-1",
  runtime: "claude",
  channel: Channel.make("proj"),
  rex_session: Option.some(RexSessionId.make("sess-1")),
  agent_session: Option.some(SessionId.make("11111111-1111-4111-8111-111111111111")),
  cwd: "/work/proj",
  argv: ["claude", "--session-id", "11111111-1111-4111-8111-111111111111"],
  env: { BOARD_URL: "http://127.0.0.1:4100/api/board", BOARD_PROFILE: "proj-fix" },
  cursor: Option.some(Cursor.make("c-1")),
  token_hash: Option.none(),
  resume: Option.none(),
  opened_at: DateTime.makeUnsafe("2026-12-07T08:00:00Z"),
  model: Option.none<string>(),
  cli: [],
  profile_version: Option.none<number>(),
  closing_at: Option.none(),
  closed_at: Option.none()
} satisfies Partial<WorkerLaunch>

/** A worker's launch of `block:w-1` as `proj-fix` on #77, open; `change` sets what the test is about. */
export const launchRow = (change: Partial<WorkerLaunch> = {}): WorkerLaunch =>
  Launch.cases.worker.make({
    ...launched,
    role: "worker",
    profile: Profile.make("proj-fix"),
    task: BoardId.make("77"),
    title: "Proj · Fix it",
    ...change
  })

/** A lead's launch as `proj-lead` on proj, otherwise as `launchRow`'s; `change` sets what the test is about. */
export const leadLaunchRow = (change: Partial<LeadLaunch> = {}): LeadLaunch =>
  Launch.cases.lead.make({
    ...launched,
    role: "lead",
    profile: Profile.make("proj-lead"),
    title: "Proj · Lead",
    ...change
  })

/** What the sample tokens share, whoever they are of. */
const held = {
  hash: TokenHash.make("a".repeat(64)),
  channel: Channel.make("proj"),
  cwd: "/work/proj",
  path: "/usr/bin",
  board: "http://127.0.0.1:4100/api/board",
  rex_session: Option.some(RexSessionId.make("sess-1")),
  created_at: DateTime.makeUnsafe("2026-12-07T08:00:00Z")
}

/** The token of a worker's launch as `proj-fix` on #77; `change` sets what the test is about. */
export const tokenRow = (change: Partial<WorkerToken> = {}): WorkerToken =>
  Token.cases.worker.make({
    ...held,
    role: "worker",
    profile: Profile.make("proj-fix"),
    task: BoardId.make("77"),
    ...change
  })

/** A lead's token as `proj-lead`, otherwise as `tokenRow`'s; `change` sets what the test is about. */
export const leadTokenRow = (change: Partial<LeadToken> = {}): LeadToken =>
  Token.cases.lead.make({
    ...held,
    role: "lead",
    profile: Profile.make("proj-lead"),
    ...change
  })

let template: Promise<Uint8Array> | undefined
const migrated = async () => {
  const dir = tempDir("state-template-")
  const file = Path.join(dir, "state.db")
  await Effect.runPromise(Effect.scoped(Layer.build(State.layer(file, true))))
  const bytes = Fs.readFileSync(file)
  Fs.rmSync(dir, { recursive: true, force: true })
  return bytes
}

/** Makes `file` a state database at this checkout's version. The migrations run once per process: each test copies. */
export const migrate = async (file: string) => {
  Fs.mkdirSync(Path.dirname(file), { recursive: true, mode: 0o700 })
  Fs.writeFileSync(file, await (template ??= migrated()), { mode: 0o600, flag: "wx" })
}

/** The state database at `file`, made when it is not there: its file, its layer, and a way to run on its launches. */
export const launchDatabase = async (file = Path.join(tempDir("launch-db-"), "state.db")) => {
  if (!Fs.existsSync(file)) await migrate(file)
  const layer = State.layer(file)
  const run = <A, E>(f: (launches: State["Service"]["launches"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(State.use(({ launches }) => f(launches)).pipe(Effect.provide(layer)))
  return { file, layer, run }
}
