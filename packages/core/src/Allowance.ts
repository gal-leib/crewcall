/** What is left of each program's allowance, and which program of a list that puts first. */
import { Array, Option, Schema } from "effect"
import type { Runtime } from "./Ids.ts"

/** A window of an allowance: what is left of it, and of its time until it resets, in percent. */
const Window = Schema.Struct({ left: Schema.Finite, ahead: Schema.Finite, resets: Schema.DateTimeUtcFromString })

export const Allowance = Schema.Struct({ week: Window, hours: Schema.OptionFromNullOr(Window) })
export type Allowance = typeof Allowance.Type

/** Each program's allowance, none when it is not known. */
export type Allowances = Readonly<Record<Runtime, Option.Option<Allowance>>>

/** The window with 10% or less left. */
export const nearlyUsed = ({ week, hours }: Allowance) =>
  Array.findFirst([week, ...Option.toArray(hours)], ({ left }) => left <= 10)

/** Programs this close, in points, keep the list's order. */
const NEAR = 5

/**
 * Which of a list comes first: the program that would leave the most of its week unused, and none nearly used up. One
 * whose allowance is not known keeps its place: at the head it stays there, and further down it never comes up.
 */
export const firstOf = <A extends { readonly runtime: Runtime }>(
  list: Array.NonEmptyReadonlyArray<A>,
  all: Allowances
): A => {
  const head = Array.headNonEmpty(list)
  if (Option.isNone(all[head.runtime])) return head
  const room = list.flatMap((one) =>
    Option.toArray(all[one.runtime])
      .filter((allowance) => Option.isNone(nearlyUsed(allowance)))
      .map(({ week }) => ({ one, wasted: week.left - week.ahead }))
  )
  const most = Math.max(...room.map(({ wasted }) => wasted))
  const first = Array.findFirst(room, ({ wasted }) => most - wasted <= NEAR)
  return Option.match(first, { onNone: () => head, onSome: ({ one }) => one })
}
