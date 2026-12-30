import { Array, Effect, Option, Stream } from "effect"
import { type Board, threadEventLimit } from "./Board.ts"
import { BoardError } from "./BoardError.ts"
import type { Message, TaskEvent } from "./Domain.ts"
import * as Today from "./Today.ts"
import { compareCursors } from "./Wake.ts"

export interface Earlier {
  readonly before: string
  readonly through: string
  readonly moves: ReadonlyArray<TaskEvent>
  readonly removal: Option.Option<TaskEvent>
}

export const missingRemoval = (root: Message, events: ReadonlyArray<TaskEvent>) =>
  events.length === threadEventLimit && Today.waitsOnOwner(root) && !events.some(Today.removesAsk)

// The Board pages forward only. Stop at the window, even if more events arrive while we read.
// Task already reads this prefix for claims. Keep the last removal with them for the next window.
const prefix = (board: Board["Service"], id: string, first: TaskEvent, from: string) => {
  if (first.cursor === id) return Stream.empty
  return Stream.paginate(from, (at) =>
    board.poll({ re: id }, at).pipe(
      Effect.flatMap(({ events, cursor }) => {
        const more = compareCursors(cursor, first.cursor) < 0
        if (compareCursors(cursor, at) <= 0 || (!more && !events.some((event) => event.cursor === first.cursor))) {
          return Effect.fail(
            new BoardError({ operation: "poll", message: "The Board stopped before the ask history was complete." })
          )
        }
        return Effect.succeed([events, more ? Option.some(cursor) : Option.none<string>()] as const)
      })
    )
  ).pipe(
    Stream.takeWhile((event) => compareCursors(event.cursor, first.cursor) < 0),
    Stream.map(({ cursor, type, createdAt, payload }): TaskEvent => ({
      cursor,
      type,
      createdAt,
      payload: { unset: payload?.unset ?? [], by: { profile: payload?.by?.profile ?? null } }
    }))
  )
}

export const earlier = (board: Board["Service"], id: string, first: TaskEvent, known: Option.Option<Earlier>) => {
  if (Option.isSome(known) && known.value.before === first.cursor) return Effect.succeed(known.value)
  const from = Option.match(known, { onNone: () => id, onSome: (read) => read.through })
  return prefix(board, id, first, from).pipe(
    Stream.runFold(
      (): Earlier => ({
        before: first.cursor,
        through: from,
        moves: Option.match(known, { onNone: () => [], onSome: (read) => read.moves }),
        removal: Option.flatMap(known, (read) => read.removal)
      }),
      (read, event) => ({
        ...read,
        through: event.cursor,
        removal: Today.removesAsk(event) ? Option.some(event) : read.removal,
        moves: event.type === "task.claimed" || event.type === "task.completed" ? [...read.moves, event] : read.moves
      })
    )
  )
}

export const times = Effect.fnUntraced(function* (
  board: Board["Service"],
  root: Message,
  events: ReadonlyArray<TaskEvent>
) {
  const first = Array.head(events)
  if (!missingRemoval(root, events) || Option.isNone(first)) return Today.askTimes(events, root)
  const removal = yield* prefix(board, root.id, first.value, root.id).pipe(
    Stream.filter(Today.removesAsk),
    Stream.runLast
  )
  return Today.askTimes(Option.toArray(removal), root)
})
