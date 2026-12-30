import { State } from "@orchestration/core/State"
import { Context, DateTime, Effect, Layer } from "effect"
import type { Looked } from "../api/Api.ts"

export class LastLooked extends Context.Service<LastLooked, { look(channel: string): Effect.Effect<Looked> }>()(
  "app/server/LastLooked"
) {
  static readonly layer = Layer.effect(
    LastLooked,
    State.use((state) =>
      Effect.succeed(
        LastLooked.of({
          look: (channel) =>
            state
              .look(channel)
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Could not remember last look", error).pipe(
                    Effect.andThen(Effect.map(DateTime.now, (now) => ({ previous: null, at: DateTime.formatIso(now) })))
                  )
                )
              )
        })
      )
    )
  )

  /** Sample pages keep their own times. */
  static readonly memory = Layer.sync(LastLooked, () => {
    const seen = new Map<string, string>()
    return LastLooked.of({
      look: (channel) =>
        Effect.map(DateTime.now, (now) => {
          const at = DateTime.formatIso(now)
          const previous = seen.get(channel) ?? null
          seen.set(channel, at)
          return { previous, at }
        })
    })
  })
}
