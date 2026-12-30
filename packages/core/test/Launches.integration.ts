/**
 * The launches table's rules, as the state database keeps them: one open launch per profile (`ProfileOpen`), a
 * closed launch keeps no token, and tokens no open launch holds are swept.
 */
import { expect, test } from "bun:test"
import { DateTime, Effect, Option } from "effect"
import { BoardId, Profile, TokenHash } from "../src/Ids.ts"
import { ProfileOpen } from "../src/state/Launches.ts"
import { launchDatabase, launchRow, tokenRow } from "./LaunchRows.ts"

const failure = <A, E>(effect: Effect.Effect<A, E>) => Effect.asSome(Effect.flip(effect))

test("one open launch per profile: a second is ProfileOpen naming the first's pane, a closed one is no bar", async () => {
  const { run } = await launchDatabase()
  await run((launches) => launches.open(launchRow()))
  const second = Option.getOrThrow(await run((launches) => failure(launches.open(launchRow({ block: "block:w-2" })))))
  expect(second).toBeInstanceOf(ProfileOpen)
  expect(second).toMatchObject({ profile: "proj-fix", block: "block:w-1" })
  // Another profile, or the same pane again, is not a second open launch.
  await run((launches) => launches.open(launchRow({ block: "block:w-3", profile: Profile.make("proj-other") })))
  await run((launches) => launches.open(launchRow({ title: "Again" })))
  await run((launches) => launches.close("block:w-1"))
  await run((launches) => launches.open(launchRow({ block: "block:w-2" })))
  expect(Option.map(await run((launches) => launches.openOf(Profile.make("proj-fix"))), ({ block }) => block)).toEqual(
    Option.some("block:w-2")
  )
})

test("a close forgets the launch's token and says which; a sweep forgets the old tokens no open launch holds", async () => {
  const { run } = await launchDatabase()
  const held = TokenHash.make("a".repeat(64))
  const closing = TokenHash.make("b".repeat(64))
  const stale = TokenHash.make("c".repeat(64))
  const recent = TokenHash.make("d".repeat(64))
  const at = DateTime.makeUnsafe("2026-12-07T08:00:00Z")
  for (const hash of [held, closing, stale])
    await run((launches) => launches.putToken(tokenRow({ hash, created_at: at })))
  await run((launches) =>
    launches.putToken(tokenRow({ hash: recent, created_at: DateTime.makeUnsafe("2026-12-07T08:10:00Z") }))
  )
  await run((launches) => launches.open(launchRow({ token_hash: Option.some(held) })))
  await run((launches) =>
    launches.open(
      launchRow({ block: "block:w-2", profile: Profile.make("proj-other"), token_hash: Option.some(closing) })
    )
  )
  expect(await run((launches) => launches.close("block:w-2"))).toEqual([closing])
  expect(await run((launches) => launches.close("block:w-2"))).toEqual([])
  expect(await run((launches) => launches.sweepTokens(DateTime.makeUnsafe("2026-12-07T08:05:00Z")))).toEqual([stale])
  expect((await run((launches) => launches.tokens)).map(({ hash }) => hash)).toEqual([held, recent])
})

const codexWorker = (held: ReturnType<typeof tokenRow>) =>
  launchRow({
    runtime: "codex",
    argv: ["codex", "-p", "board-proj-fix", "start"],
    env: { ...launchRow().env, PATH: held.path },
    token_hash: Option.some(held.hash)
  })

test("retiring a Codex token checks both snapshots at the write and keeps the launch for resume", async () => {
  const { run } = await launchDatabase()
  const held = tokenRow()
  const fresh = tokenRow({ hash: TokenHash.make("b".repeat(64)) })
  const worker = codexWorker(held)
  const retire = () => run((l) => l.retireWorkerToken(worker, held))
  await run((l) => l.putToken(held))
  await run((l) => l.putToken(fresh))
  for (const current of [
    launchRow({ ...worker, runtime: "claude" }),
    { ...worker, opened_at: DateTime.nowUnsafe() },
    { ...worker, closing_at: Option.some(DateTime.nowUnsafe()) },
    { ...worker, closed_at: Option.some(DateTime.nowUnsafe()) },
    { ...worker, agent_session: Option.none() },
    { ...worker, token_hash: Option.some(fresh.hash) }
  ]) {
    await run((l) => l.open(current))
    expect(await retire()).toBe(false)
    expect(await run((l) => l.ofPane(worker.block))).toEqual(Option.some(current))
  }
  await run((l) => l.open(worker))
  // Even a token with the same hash and owner but a different creation time is a changed snapshot.
  expect(
    await run((l) =>
      l.retireWorkerToken(worker, { ...held, created_at: DateTime.subtractDuration(held.created_at, "1 second") })
    )
  ).toBe(false)
  const extra = launchRow({ profile: Profile.make("proj-extra"), block: "block:extra" })
  await run((l) => l.open(extra))
  expect(await retire()).toBe(false)
  const shared = { ...extra, task: BoardId.make("78"), token_hash: worker.token_hash }
  await run((l) => l.open(shared))
  expect(await retire()).toBe(false)
  expect(await run((l) => l.ofPane(extra.block))).toEqual(Option.some(shared))
  expect(await run((l) => l.token(held.hash))).toEqual(Option.some(held))
  await run((l) => l.open({ ...shared, token_hash: Option.none() }))
  expect(await retire()).toBe(true)
  expect(await retire()).toBe(false)
  expect(await run((l) => l.ofPane(worker.block))).toEqual(Option.some({ ...worker, token_hash: Option.none() }))
  expect(await run((l) => l.tokens)).toEqual([fresh])
})

test("a Claude worker keeps its token, which its restored pane reads again", async () => {
  const { run } = await launchDatabase()
  const held = tokenRow()
  const worker = launchRow({ ...codexWorker(held), runtime: "claude" })
  await run((l) => l.putToken(held))
  await run((l) => l.open(worker))
  expect(await run((l) => l.retireWorkerToken(worker, held))).toBe(false)
  expect(await run((l) => l.token(held.hash))).toEqual(Option.some(held))
  expect(await run((l) => l.ofPane(worker.block))).toEqual(Option.some(worker))
})

test("a replacement between observation and retirement keeps its credential", async () => {
  const { run } = await launchDatabase()
  const held = tokenRow()
  const fresh = tokenRow({ hash: TokenHash.make("b".repeat(64)) })
  const worker = codexWorker(held)
  await run((l) => l.putToken(held))
  await run((l) => l.open(worker))
  const observed = Option.getOrThrow(await run((l) => l.token(held.hash)))
  await run((l) => l.close(worker.block))
  await run((l) => l.putToken(fresh))
  const replacement = launchRow({ ...worker, block: "block:replacement", token_hash: Option.some(fresh.hash) })
  await run((l) => l.open(replacement))
  expect(await run((l) => l.retireWorkerToken(worker, observed))).toBe(false)
  expect(await run((l) => l.token(fresh.hash))).toEqual(Option.some(fresh))
  expect(await run((l) => l.ofPane(replacement.block))).toEqual(Option.some(replacement))
})

test("a matching hash cannot retire a token with a different owner, Board or Rex session", async () => {
  const { run } = await launchDatabase()
  for (const held of [
    tokenRow({ profile: Profile.make("proj-other") }),
    tokenRow({ board: "http://other" }),
    tokenRow({ rex_session: Option.none() })
  ]) {
    const worker = codexWorker(held)
    await run((l) => l.putToken(held))
    await run((l) => l.open(worker))
    expect(await run((l) => l.retireWorkerToken(worker, held))).toBe(false)
    expect(await run((l) => l.token(held.hash))).toEqual(Option.some(held))
    await run((l) => l.close(worker.block))
  }
})
