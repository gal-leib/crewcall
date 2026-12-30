import { expect, test } from "bun:test"
import { Effect, Fiber, Latch, Layer, Stream } from "effect"
import { Draining, untilShutdown } from "../src/server/TodayEvents.ts"

test("Today ends before HTTP drain, including an admitted response first pulled during drain", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const draining = yield* Draining
      const started = yield* Latch.make()
      const events = untilShutdown(Stream.concat(Stream.make(1), Stream.never), draining)
      const active = yield* events.pipe(
        Stream.tap(() => started.open),
        Stream.runCollect,
        Effect.forkScoped
      )
      yield* started.await
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          expect(draining.isOpen()).toBe(true)
          const received = yield* Fiber.join(active)
          expect(received).toEqual([1])
          const late = yield* Stream.runCollect(events)
          expect(late).toEqual([])
        })
      )
    }).pipe(
      Layer.effectDiscard,
      Layer.tap(() => Draining.onShutdown),
      Layer.provide(Draining.layer),
      Layer.build,
      Effect.scoped
    )
  ))
