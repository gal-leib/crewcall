import { afterAll, describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { State } from "@orchestration/core/State"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"
import { LastLooked } from "../src/server/LastLooked.ts"

const dir = repoTestDir("last-looked-")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

// One server, as the systemd service runs it: every device asks the same store.
const run = <A>(file: string, effect: Effect.Effect<A, never, LastLooked>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(LastLooked.layer.pipe(Layer.provide(State.layer(file, true)), Layer.merge(TestClock.layer())))
    )
  )

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 3, 9, minutes)).toISOString()

describe("LastLooked", () => {
  test("a visit on one device is the next device's last look, per project", async () => {
    const file = join(dir, "state", "state.db")
    const looks = await run(
      file,
      Effect.gen(function* () {
        const store = yield* LastLooked
        yield* TestClock.setTime(Date.parse(at(0)))
        const phone = yield* store.look("orchestration")
        yield* TestClock.setTime(Date.parse(at(30)))
        const mac = yield* store.look("orchestration")
        const other = yield* store.look("recipes")
        return { phone, mac, other }
      })
    )
    expect(looks.phone).toEqual({ previous: null, at: at(0) })
    expect(looks.mac).toEqual({ previous: at(0), at: at(30) })
    expect(looks.other).toEqual({ previous: null, at: at(30) })
  })

  test("the times outlive a restart of the server", async () => {
    const file = join(dir, "restart.db")
    await run(
      file,
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at(5)))
        yield* (yield* LastLooked).look("orchestration")
      })
    )
    const after = await run(
      file,
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at(6)))
        return yield* (yield* LastLooked).look("orchestration")
      })
    )
    expect(after.previous).toBe(at(5))
  })
})
