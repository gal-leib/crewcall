/** The error texts are Claude Code's own, as its transcripts have them. */
import { expect, test } from "bun:test"
import { claude } from "@orchestration/agents/programs/claude"
import { DateTime, Duration, Option } from "effect"
import { retryAt } from "../src/UsageLimit.ts"

const now = DateTime.makeUnsafe("2026-12-12T17:30:00Z")
const read = (text: string) =>
  Option.match(claude.limitIn(text, now), {
    onNone: () => "no limit",
    onSome: ({ name, until }) =>
      `${name}, ${Option.match(until, { onNone: () => "unknown", onSome: DateTime.formatIso })}`
  })

test("a usage limit's name and reset, in the zone it names", () => {
  for (const [text, limit] of [
    ["You've hit your session limit · resets 8:20pm (UTC)", "session limit, 2026-12-12T20:20:00.000Z"],
    ["You've hit your 5-hour limit · resets 6pm (UTC)", "5-hour limit, 2026-12-12T18:00:00.000Z"],
    ["You've hit your weekly limit · resets Dec 15, 9am (UTC)", "weekly limit, 2026-12-15T09:00:00.000Z"],
    ["You've hit your weekly limit · resets Jan 2, 2027, 1pm (UTC)", "weekly limit, 2027-01-02T13:00:00.000Z"],
    ["You've hit your weekly limit · resets Jan 2, 1pm (UTC)", "weekly limit, 2027-01-02T13:00:00.000Z"],
    ["You've hit your session limit · resets 12:30am (Europe/London)", "session limit, 2026-12-13T00:30:00.000Z"],
    ["You've hit your session limit · resets 1am (Asia/Tokyo)", "session limit, 2026-12-13T16:00:00.000Z"],
    ["You've hit your weekly limit · resets Dec 12, 4pm (UTC)", "weekly limit, 2026-12-12T16:00:00.000Z"],
    // Told a moment after the reset it names: past, not a day away.
    ["You've hit your session limit · resets 5:29pm (UTC)", "session limit, 2026-12-12T17:29:00.000Z"]
  ])
    expect(read(text ?? "")).toBe(limit ?? "")
})

test("a reset that cannot be read is unknown", () => {
  expect(read("You've hit your limit")).toBe("limit, unknown")
  expect(read("You've hit your weekly limit · resets soon")).toBe("weekly limit, unknown")
  expect(read("You've hit your weekly limit · resets 1pm (Nowhere/Town)")).toBe("weekly limit, unknown")
  expect(read("You've hit your weekly limit · resets Dez 15, 9am (UTC)")).toBe("weekly limit, unknown")
  expect(read("You're out of usage credits. Run /usage-credits to keep using")).toBe("usage credits, unknown")
})

test("a server's short limit is no usage limit", () => {
  expect(read("API Error: Server is temporarily limiting requests (not your usage limit) · limit")).toBe("no limit")
})

test("a stopped agent tries again a minute past the reset, a minute from now at least and six days at most", () => {
  const minutes = (reset: string) =>
    Duration.toMinutes(DateTime.distance(now, retryAt(DateTime.makeUnsafe(reset), now)))
  expect(minutes("2026-12-12T18:00:00Z")).toBe(31)
  expect(minutes("2026-12-12T17:29:00Z")).toBe(1)
  expect(minutes("2026-12-19T17:30:00Z")).toBe(6 * 24 * 60)
})
