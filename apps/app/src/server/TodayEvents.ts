import { Context, Effect, Latch, Layer, Stream } from "effect"

export class Draining extends Context.Service<Draining, Latch.Latch>()("app/server/Draining") {
  static readonly layer = Layer.effect(Draining, Latch.make())

  // Register after HttpRouter.serve so Today ends before Bun waits for open responses.
  static readonly onShutdown = Draining.use((draining) => Effect.addFinalizer(() => draining.open))
}

export const untilShutdown = <A, E>(events: Stream.Stream<A, E>, draining: Latch.Latch) =>
  Stream.suspend(() => (draining.isOpen() ? Stream.empty : Stream.interruptWhen(events, draining.await)))
