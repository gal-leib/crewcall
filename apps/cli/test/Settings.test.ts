/**
 * The watcher's settings, given as an environment without touching `process.env`: defaults, an empty variable taken
 * as unset, and a value refused at start.
 */
import { describe, expect, test } from "bun:test"
import { ConfigProvider, Duration, Effect, Option } from "effect"
import * as Harness from "../src/Harness.ts"
import * as Settings from "../src/Settings.ts"

const read = (env: Record<string, string>) =>
  Effect.runSync(Settings.watch.parse(ConfigProvider.fromEnv({ env })).pipe(Effect.result))

describe("the watcher's settings", () => {
  test("defaults, and an empty variable is an unset one", () => {
    const settings = read({ WATCH_PREFIX: "", WATCH_LEASE: "" })
    expect(settings._tag).toBe("Success")
    if (settings._tag !== "Success") return
    expect(settings.success.profile).toBe("monitor")
    expect(settings.success.boardUrl).toEqual(Option.none())
    expect(Option.isNone(settings.success.channel)).toBe(true)
    expect(Duration.toMinutes(settings.success.lease)).toBe(60)
  })

  test("a value given is read as a duration", () => {
    const settings = read({ WATCH_PREFIX: "orchestration", WATCH_LEASE: "3 minutes" })
    expect(settings._tag === "Success" && Duration.toMinutes(settings.success.lease)).toBe(3)
    expect(settings._tag === "Success" && Option.getOrUndefined(settings.success.channel)).toBe("orchestration")
  })

  test("a limit of zero or of no end, or a value that is not a duration, is refused", () => {
    for (const env of [{ WATCH_LEASE: "0 seconds" }, { WATCH_LEASE: "Infinity" }, { WATCH_LEASE: "soon" }]) {
      expect(read(env)._tag).toBe("Failure")
    }
  })

  test("a refusal names the setting and a value it takes, whether it did not parse or is out of range", () => {
    for (const lease of ["soon", "-5 seconds"]) {
      const settings = read({ WATCH_LEASE: lease })
      expect(settings._tag === "Failure" && settings.failure.cause.message).toContain(
        'WATCH_LEASE must be a duration longer than zero, like "60 minutes"'
      )
    }
  })
})

describe("the session a command runs in", () => {
  test("Claude's first, then Codex's thread; an empty variable is unset", async () => {
    const read = (env: Record<string, string>) =>
      Effect.runPromise(Harness.session.parse(ConfigProvider.fromEnv({ env })))
    expect(await read({ CLAUDE_CODE_SESSION_ID: "c-1", CODEX_THREAD_ID: "t-1" })).toEqual(Option.some("c-1"))
    expect(await read({ CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "t-1" })).toEqual(Option.some("t-1"))
    expect(await read({})).toEqual(Option.none())
  })
})
