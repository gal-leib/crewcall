import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { inFlight } from "../src/ListenerDrain.ts"

test("overlapping calls leave the count on success, failure and interruption", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const calls = inFlight()
      const started = yield* Deferred.make<void>()
      const held = yield* Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        calls.track,
        Effect.forkChild
      )
      yield* Deferred.await(started)
      expect(calls.current()).toBe(1)
      const overlap = yield* calls.track(Effect.sync(calls.current))
      expect(overlap).toBe(2)
      expect(calls.current()).toBe(1)
      const failure = yield* calls.track(Effect.fail("failed")).pipe(Effect.flip)
      expect(failure).toBe("failed")
      expect(calls.current()).toBe(1)
      yield* Fiber.interrupt(held)
      expect(calls.current()).toBe(0)
    })
  ))
