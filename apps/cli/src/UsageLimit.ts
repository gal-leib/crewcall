/** When an agent whose turn failed tries again. */
import { DateTime, Duration } from "effect"

/** How soon an agent whose turn failed tries again, when no reset is known. */
export const retryEvery = Duration.minutes(15)

/**
 * When an agent stopped on a limit tries again: a minute past its reset, and not at once when that is past. Never over 6
 * days from now, a day before Claude Code ends the hook without a word.
 */
export const retryAt = (reset: DateTime.Utc, now: DateTime.Utc) =>
  DateTime.clamp(DateTime.add(reset, { minutes: 1 }), {
    minimum: DateTime.add(now, { minutes: 1 }),
    maximum: DateTime.add(now, { days: 6 })
  })
