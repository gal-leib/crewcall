/** Times in words, as the app shows them, and the day's cut-off. */
import { Config, DateTime, Schema } from "effect"

const millis = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso))

/** The ISO time a day before `now`: what "today" reaches back to. */
export const dayBefore = (now: string): string =>
  DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(now), { hours: 24 }))

/** How long before `now` an ISO time was: "just now", "14m ago", "3h ago", "2d ago". */
export const ago = (iso: string, now: string): string => {
  const span = age(iso, now)
  return span === "just now" ? span : `${span} ago`
}

/** The same span without "ago": "14m", "3h", "2d". */
export const age = (iso: string, now: string): string => {
  const minutes = Math.max(0, Math.round((millis(now) - millis(iso)) / 60_000))
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 36) return `${hours}h`
  return `${Math.round(hours / 24)}d`
}

/** A day, in milliseconds. */
export const dayMillis = 24 * 3_600_000

/** True when `iso` is more than three days before `now`: a state note too old to speak for its project. */
export const isStale = (iso: string, now: string): boolean => millis(now) - millis(iso) > 3 * dayMillis

// Any zone Intl formats in, aliases (Etc/UTC, US/Eastern) included: it refuses the rest with a RangeError.
const isTimeZone = Schema.makeFilter<string>(
  (zone) => {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone.length > 0
    } catch {
      return false
    }
  },
  { expected: "an IANA time zone such as Europe/London" }
)

/** The Board's time zone unless `BOARD_TIME_ZONE` names another: this machine's. */
export const defaultTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone

/** `BOARD_TIME_ZONE=Europe/London`: the zone the Board's days fall in (a park's start day, a quiet PR's working days). */
export const boardTimeZone = Config.schema(Schema.String.check(isTimeZone), "BOARD_TIME_ZONE").pipe(
  Config.withDefault(defaultTimeZone)
)

const Weekday = Schema.Literals(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"])

/** The zone the Board's days fall in, and the days nobody works. */
export interface Week {
  readonly zone: string
  readonly weekend: ReadonlyArray<typeof Weekday.Type>
}
export const defaultWeek: Week = { zone: defaultTimeZone, weekend: ["Sat", "Sun"] }

/** The Board's week: `BOARD_TIME_ZONE`, and `BOARD_WEEKEND=Fri,Sat` where the weekend is not Saturday and Sunday. */
export const boardWeek: Config.Config<Week> = Config.all({
  zone: boardTimeZone,
  weekend: Config.Array(Schema.Trim.pipe(Schema.decodeTo(Weekday)), "BOARD_WEEKEND").pipe(
    Config.withDefault(defaultWeek.weekend)
  )
})

// One formatter per zone for `options`, made the first time a zone is asked for.
const formatIn = (locale: string, options: Intl.DateTimeFormatOptions) => {
  const formats = new Map<string, Intl.DateTimeFormat>()
  return (zone: string) => {
    let format = formats.get(zone)
    if (format === undefined) {
      format = new Intl.DateTimeFormat(locale, { ...options, timeZone: zone })
      formats.set(zone, format)
    }
    return format
  }
}

const dayFormat = formatIn("en-US", { weekday: "short", day: "numeric", month: "short" })
const timeFormat = formatIn("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })

// The day an instant falls on in `zone`, as parts: weekday ("Mon"), day ("14") and month ("Dec").
const dayParts = (at: Date | number, zone: string) => {
  const parts = dayFormat(zone).formatToParts(at)
  return (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? ""
}

/** The day an ISO time falls on in `zone`: `Mon 14 Dec`. */
export const dayOf = (iso: string, zone: string): string => {
  const part = dayParts(new Date(iso), zone)
  return `${part("weekday")} ${part("day")} ${part("month")}`
}

/** The weekday an instant falls on in `zone`: `Fri`. */
export const weekdayOf = (millis: number, zone: string): string => dayParts(millis, zone)("weekday")

/** The clock time an ISO time falls on in `zone`, 24-hour: `14:00`. */
export const timeOf = (iso: string, zone: string): string => timeFormat(zone).format(new Date(iso))
