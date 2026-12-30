import * as Action from "./Action.ts"
import type { Block } from "./Domain.ts"
import { Said } from "./state/Checks.ts"

/**
 * Whether a message is a write with no profile that is not the director's action from the app. The app writes each of their
 * actions as the Board's owner, with an `owner-action` block; anything else without a profile reads as theirs and is
 * not.
 */
export const isOwnerWrite = (message: {
  readonly blocks?: ReadonlyArray<Block> | undefined
  readonly by?: { readonly profile: string | null } | undefined
}): boolean => message.by !== undefined && message.by.profile === null && Action.of(message) === null

/** The alert for a message `isOwnerWrite` takes, in its thread. */
export const ownerWrite = (message: { readonly id: string; readonly re: string | null }) => ({
  key: Said.cases.Owner.make({ task: message.re ?? message.id, message: message.id }),
  detail:
    `message #${message.id} was written with no profile and not from the director's app: if an agent wrote it, it reads as ` +
    "the director's. Set BOARD_PROFILE (or --as) for every Board write, and post a correction as your profile"
})
