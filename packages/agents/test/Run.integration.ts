/**
 * The CLI's one command runner: exit code and output, and a limit that holds even over a child that ignores SIGTERM.
 */
import { describe, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { type Duration, Effect } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { run, type RunOptions } from "../src/Run.ts"

const bash = Bun.which("bash") ?? "/bin/bash"

const ran = (script: string, limit: Duration.Input, options: Omit<RunOptions, "limit"> = {}) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      return yield* run(spawner, bash, ["-c", script], { limit, ...options })
    }).pipe(Effect.result, Effect.provide(BunServices.layer))
  )

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("run", () => {
  test("a non-zero exit is a result, with both streams", async () => {
    const result = await ran("echo out; echo err >&2; exit 3", "10 seconds")
    expect(result._tag).toBe("Success")
    if (result._tag === "Success") expect(result.success).toEqual({ code: 3, out: "out\n", err: "err\n" })
  })

  test("env replaces the parent's environment", async () => {
    const result = await ran('echo "${ONLY:-}${HOME:-}"', "10 seconds", { env: { ONLY: "this" } })
    expect(result._tag === "Success" && result.success.out).toBe("this\n")
  })

  test("the limit ends a child that ignores SIGTERM", async () => {
    const started = Date.now()
    const result = await ran("trap '' TERM; while :; do sleep 0.1; done", "300 millis")
    expect(result._tag).toBe("Failure")
    // 300 ms, then SIGTERM, ignored, then SIGKILL 2 seconds later. Without forceKillAfter it never returns.
    expect(Date.now() - started).toBeLessThan(6000)
  })

  test("stdout ignored: nothing is read from it", async () => {
    const result = await ran("echo out; exit 0", "10 seconds", { stdout: "ignore" })
    expect(result._tag === "Success" && result.success.out).toBe("")
  })

  test("a process the child leaves running is ended with its group, unless the child is not detached", async () => {
    const left = "sleep 30 >/dev/null 2>&1 & echo $!"
    const own = await ran(left, "10 seconds")
    const kept = await ran(left, "10 seconds", { detached: false })
    if (own._tag !== "Success" || kept._tag !== "Success") throw new Error("both runs succeed")
    const [ended, stays] = [Number(own.success.out), Number(kept.success.out)]
    await Bun.sleep(200)
    expect(alive(ended)).toBe(false)
    expect(alive(stays)).toBe(true)
    process.kill(stays)
  })
})
