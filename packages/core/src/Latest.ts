/**
 * The latest-instruction check: before a step that acts (a worker's submit or ask_lead, the lead's land),
 * the newest post on the task from someone whose word the actor takes, written after the one it last read. While
 * there is one, the step refuses: the actor reads it and folds it in first. The steps' `seen` is this check.
 */
import { Array, type Option } from "effect"
import type { Message, Thread } from "./Domain.ts"
import * as Labels from "./Labels.ts"
import { compareCursors } from "./Wake.ts"

/** Whether post `a` came after post `b`: message IDs grow with each post on a Board, as its cursors do. */
export const later = (a: string, b: string) => compareCursors(a, b) > 0

/**
 * Whether a post instructs a worker on its task: the director's (the Board owner, with no profile) or the task's lead's. The
 * worker's own posts and the follower's and monitor's lines do not.
 */
export const instructsWorker = (root: Message, owner: string) => (message: Message) =>
  instructsLead(owner)(message) ||
  (!message.deleted &&
    message.by.principal === owner &&
    message.by.profile === Labels.leadOf(root.channel, root.labels))

/** Whether a post instructs the lead on a task. */
export const instructsLead = (owner: string) => (message: Message) =>
  !message.deleted && message.by.principal === owner && message.by.profile === null

/** The newest reply after `seen` that `instructs`: none when the actor has read every instruction there is. */
export const newer = (thread: Thread, seen: string, instructs: (message: Message) => boolean): Option.Option<Message> =>
  Array.findLast(thread.replies, (reply) => later(reply.id, seen) && instructs(reply))
