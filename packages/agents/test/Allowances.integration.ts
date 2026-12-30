import { afterAll, expect, test } from "bun:test"
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Runtime } from "@orchestration/core/Ids"
import { Clock, Effect, Option } from "effect"
import { repoTestDir } from "../../core/test/RepoTestDir.ts"
import * as Allowances from "../src/Allowances.ts"

const dir = repoTestDir("allowances-")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const hour = 3600
const now = Math.floor(Date.now() / 1000)
const iso = (seconds: number) => new Date(seconds * 1000).toISOString()

/** A home with these files, the first the oldest. */
const read = (name: string, files: ReadonlyArray<readonly [string, string]>, clock = Clock.Clock.defaultValue()) => {
  const home = join(dir, name)
  for (const [at, [path, text]] of files.entries()) {
    const file = join(home, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
    utimesSync(file, now + at, now + at)
  }
  return Allowances.read(
    {
      home,
      homes: { claude: join(home, ".claude"), codex: join(home, ".codex"), antigravity: home },
      panePath: ""
    },
    Runtime.literals
  ).pipe(
    Effect.map((all) =>
      [all.claude, all.codex].map((allowance) =>
        Option.match(allowance, {
          onNone: () => "unknown",
          onSome: ({ week, hours }) =>
            [week, ...Option.toArray(hours)].map(({ left, ahead }) => `${left} with ${Math.round(ahead)}`).join(", ")
        })
      )
    ),
    Effect.provideService(Clock.Clock, clock),
    Effect.provide(BunServices.layer),
    Effect.runPromise
  )
}

const cache = (week: number, fiveHours: number) =>
  JSON.stringify({ weeklyUsage: 60, weeklyResetAt: iso(week), sessionUsage: 20, sessionResetAt: iso(fiveHours) })
const line = (used: number, resets: number, minutes = 10080) =>
  JSON.stringify({
    payload: {
      rate_limits: { primary: { used_percent: used, window_minutes: minutes, resets_at: resets }, secondary: null }
    }
  })
const claudeFile = ".cache/ccstatusline/usage-1a.json"
const codexFile = ".codex/sessions/2026/01/08/rollout-1.jsonl"

test("each program's newest file, and in Codex's its last number, says what is left and how much time is to come", async () => {
  const files = [
    [".cache/ccstatusline/usage-2b.json", cache(now + 1 * hour, now + 1 * hour)],
    [claudeFile, cache(now + 84 * hour, now + 2.5 * hour)],
    [codexFile.replace("rollout-1", "rollout-0"), line(70, now + 84 * hour)],
    [codexFile, [line(5, now + 42 * hour), line(10, now + 42 * hour), '{"payload":{"type":"other"}}', ""].join("\n")]
  ] as const
  expect(await read("both", files)).toEqual(["40 with 50, 80 with 50", "90 with 25"])
})

test("only the end of a log is read, and both programs at one time", async () => {
  const filler = `${JSON.stringify({ text: "x".repeat(1000) })}\n`
  const long = (after: number) => `${line(10, now + 84 * hour)}\n${filler.repeat(after)}`
  expect(await read("near", [[codexFile, filler.repeat(3000) + long(500)]])).toEqual(["unknown", "90 with 50"])
  expect(await read("early", [[codexFile, long(3000)]])).toEqual(["unknown", "unknown"])
  // Each look at the clock is a day later: with one look, both have the same time to come.
  let looks = 0
  const clock = Object.create(Clock.Clock.defaultValue(), {
    currentTimeMillis: { value: Effect.sync(() => (now + 24 * hour * looks++) * 1000) }
  })
  const same = [
    [claudeFile, cache(now + 84 * hour, now + hour)] as const,
    [codexFile, line(10, now + 84 * hour)] as const
  ]
  expect(await read("clock", same, clock)).toEqual(["40 with 50, 80 with 20", "90 with 50"])
})

test("Antigravity's is what its command says", async () => {
  const home = join(dir, "agy")
  const reset = iso(now + 84 * hour)
  const buckets = JSON.stringify([
    { window: "weekly", remaining_fraction: 0.9, reset_time: reset },
    { window: "day", remaining_fraction: 0.1, reset_time: reset },
    // One counted another way.
    { window: "5h" }
  ])
  mkdirSync(join(home, ".local/bin"), { recursive: true })
  writeFileSync(
    join(home, ".local/bin/agy"),
    `#!/bin/sh\n[ "$*" = "usage --json" ] && echo '{"command":{"data":{"groups":[{},{"buckets":${buckets}}]}}}'\n`,
    { mode: 0o755 }
  )
  const { antigravity } = await Allowances.read(
    {
      home,
      homes: { claude: home, codex: home, antigravity: home },
      panePath: ""
    },
    Runtime.literals
  ).pipe(Effect.provide(BunServices.layer), Effect.runPromise)
  const { week, hours } = Option.getOrThrow(antigravity)
  expect([Math.round(week.left), Math.round(week.ahead)]).toEqual([90, 50])
  expect(hours).toEqual(Option.none())
})

test("a number that is missing or unreadable is unknown", async () => {
  expect(await read("none", [])).toEqual(["unknown", "unknown"])
  expect(
    await read("broken", [
      [claudeFile, "{"],
      [codexFile, '{"payload":{"rate_limits":null}}']
    ])
  ).toEqual(["unknown", "unknown"])
  expect(await read("far", [[codexFile, line(10, 1e300)]])).toEqual(["unknown", "unknown"])
  // A percentage no window has, and a reset further away than its window is long.
  expect(
    await read("odd", [
      [claudeFile, cache(now + 14 * 24 * hour, now + hour)],
      [codexFile, line(-50, now + 84 * hour)]
    ])
  ).toEqual(["unknown", "unknown"])
})

test("a window that began only as its program answered, just after the look at the clock, still counts", async () => {
  expect(await read("fresh", [[codexFile, line(0, now + 7 * 24 * hour + 20)]])).toEqual(["unknown", "100 with 100"])
})

test("a week or 5 hours past its reset is a full one, and the next reset is still to come", async () => {
  // The week was over half a week ago, and Codex's two and a quarter weeks ago.
  const past = [
    [claudeFile, cache(now - 84 * hour, now - 2.5 * hour)],
    [codexFile, line(95, now - 2.25 * 168 * hour)]
  ] as const
  expect(await read("reset", past)).toEqual(["100 with 50, 100 with 50", "100 with 75"])
  // Its 5 hours are over, its week is not.
  expect(await read("hours", [[claudeFile, cache(now + 84 * hour, now - 2.5 * hour)]])).toEqual([
    "40 with 50, 100 with 50",
    "unknown"
  ])
})
