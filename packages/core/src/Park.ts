/**
 * Whether a lead's park still stands: its newest `park@1` in the task's thread, unless the task moved on since the
 * park message (`Today.movedOn`). The Task page, the `park` step and the watcher's release all decide it here.
 */
import { Effect, Option, Stream } from "effect"
import { type Board, eventsAfter } from "./Board.ts"
import type { BoardError } from "./BoardError.ts"
import type { Message, Thread } from "./Domain.ts"
import * as Today from "./Today.ts"

/** Whether the task moved on since message `after`, as its `root` was read: an event after it ends the park. */
export const movedOnSince = (board: Pick<Board["Service"], "poll">, root: Message, after: string) =>
  // The event that ends it changes the root, whose version on a local Board is the cursor of its last change.
  eventsAfter(board, { re: root.id }, after, Option.map(Option.fromUndefinedOr(root.version), String)).pipe(
    Stream.filter(Today.movedOn),
    Stream.runHead,
    Effect.map(Option.isSome)
  )

/** The lead's newest park in `thread`, or null when there is none or the task moved on since it. */
export const current = Effect.fnUntraced(function* (
  board: Pick<Board["Service"], "poll">,
  thread: Thread
): Effect.fn.Return<Today.ParkAt | null, BoardError> {
  const latest = Today.latestPark(thread)
  if (latest === null) return null
  const movedOn = yield* movedOnSince(board, thread.message, latest.message.id)
  return movedOn ? null : latest
})
