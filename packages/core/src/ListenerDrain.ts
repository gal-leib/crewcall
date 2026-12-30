import { Clock, Duration, Effect, Layer, Option } from "effect"
import { HttpServer, type HttpServerResponse } from "effect/http"

export const inFlight = () => {
  let count = 0
  const enter = Effect.sync(() => {
    count++
  })
  const leave = Effect.sync(() => {
    count--
  })
  return {
    current: () => count,
    track: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        enter,
        () => effect,
        () => leave
      )
  }
}

export const timeDrain = (listener: "app" | "mcp", tools = Option.none<ReturnType<typeof inFlight>>()) =>
  Layer.updateService(HttpServer.HttpServer, (server) => ({
    address: server.address,
    serve: Effect.fnUntraced(function* <E, R, E2 = E, R2 = R>(
      app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
      middleware?: (
        request: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
      ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E2, R2>
    ) {
      // HTTP effects can finish before Bun flushes the response.
      const http = inFlight()
      const snapshot = (phase: "entry" | "exit") =>
        Option.match(tools, {
          onNone: () => "",
          onSome: (active) => ` ${phase} http=${http.current()} tools=${active.current()}`
        })
      let entry = ""
      // Finalizers run in reverse order. Time only the finalizers installed by serve, after Today ends.
      let start = Option.none<bigint>()
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          if (Option.isNone(start)) return
          const end = yield* Clock.monotonicTimeNanos
          const elapsed = Duration.nanos(end - start.value)
          yield* Effect.logInfo(
            `${listener} drain ${Math.floor(Duration.toMillis(elapsed))} ms${entry}${snapshot("exit")}`
          )
        })
      )
      const request = Option.match(tools, {
        onNone: () => app,
        onSome: () => http.track(app)
      })
      const handler = Option.fromUndefinedOr(middleware)
      if (Option.isSome(handler)) yield* server.serve(request, handler.value)
      else yield* server.serve(request)
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const now = yield* Clock.monotonicTimeNanos
          entry = snapshot("entry")
          start = Option.some(now)
        })
      )
    })
  }))
