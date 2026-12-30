import { block, findBlocks } from "@vercel/board/schemas"
import * as Action from "../src/Action.ts"
import {
  type Block,
  holdOfBlocked,
  type Labels,
  type Message,
  type Task,
  type TaskState,
  type Thread,
  type ThreadSummary
} from "../src/Domain.ts"
import * as Owner from "../src/Owner.ts"

/** Any schema's block as text, a retired one's too: `Owner.block` takes only the names in use. */
export { block }

let nextId = 100

export const message = (overrides: Partial<Message> & { readonly text?: string } = {}): Message => ({
  id: String(nextId++),
  channel: "recipes",
  text: "Task: something",
  re: null,
  labels: {},
  by: { actor: "local:user:dev+recipes-lead", principal: "local:user:dev", profile: "recipes-lead" },
  createdAt: "2026-12-01T10:00:00.000Z",
  editedAt: null,
  deleted: false,
  ...overrides
})

/** The blocks the Board reads out of a message's text (its `findBlocks` rule), as a message view has them. */
export const blocksIn = (text: string): Array<Block> =>
  findBlocks(text).flatMap(({ name, version, data }) =>
    name !== undefined && version !== undefined && data !== undefined ? [{ schema: name, version, data }] : []
  )

/** A message as the Board keeps the text: the text, and the blocks it reads out of it. */
export const stored = (text: string) => ({ text, blocks: blocksIn(text) })

/** A reply with no profile, as the director's are. */
export const ownerReply = (text: string, createdAt: string) => {
  const principal = "local:user:dev"
  return message({ ...stored(text), createdAt, by: { actor: principal, principal, profile: null } })
}

/** The director's action as the app writes it. */
export const ownersReply = (action: Action.Action, createdAt: string) =>
  ownerReply(Action.format({ action, mention: "local:user:dev+recipes-lead" }), createdAt)

export const withReplies = (summary: ThreadSummary, replies: ReadonlyArray<Message>): Thread => ({
  message: summary.message,
  replies
})

/** A lead's ask for the director as it writes it: an `owner-question@1` block over the options named. */
export const askText = (question: string, options: ReadonlyArray<string>, recommend = options[0] ?? "") =>
  Owner.block(Owner.names.question, {
    question,
    why: "It is the director's call.",
    options: options.map((name) => ({ name, happens: `${name} goes first.`, cost: "Some time." })),
    recommend: { option: recommend, because: "it is safest" },
    know: [],
    dontKnow: []
  })

/** A lead's state note as it writes it: an `owner-note@2` block with the direction and stuck items given. */
export const noteText = (direction: string, stuck: ReadonlyArray<string> = []) =>
  Owner.noteBlock({ direction, stuck, next: "More of the same." })

export const task = (state: TaskState, overrides: Partial<Task> = {}): Task => ({
  state,
  owner: "local:user:dev",
  by: "local:user:dev+recipes-lead",
  for: null,
  blocked: null,
  result: null,
  reason: null,
  needs: [],
  ...overrides
})

export const thread = (options: {
  readonly id?: string
  readonly channel?: string
  readonly text?: string
  readonly labels?: Labels
  readonly task: Task
  readonly createdAt?: string
  readonly lastAt?: string
  readonly replies?: number
}): ThreadSummary => {
  const root = message({
    ...(options.id === undefined ? {} : { id: options.id }),
    ...(options.channel === undefined ? {} : { channel: options.channel }),
    ...(options.text === undefined ? {} : { text: options.text }),
    ...(options.createdAt === undefined ? {} : { createdAt: options.createdAt }),
    labels: options.labels ?? {},
    task: options.task
  })
  return {
    message: root,
    replies: options.replies ?? 0,
    last:
      options.lastAt === undefined
        ? null
        : message({ channel: root.channel, re: root.id, createdAt: options.lastAt, text: "reply" })
  }
}

/** The hold the Board's block `{ kind, reason }` decodes to (`Domain.HoldFromBlocked`), as a decoded task carries it. */
export const hold = (kind: string | null, reason: string) => holdOfBlocked({ kind, reason })

export const blocked = (kind: string, reason: string) => task("blocked", { blocked: hold(kind, reason) })

export const openAsk = (id: string, reason: string, labels: Labels = { ask: "owner", wake: "recipes-lead" }) =>
  thread({ id, labels, task: blocked("decision", reason), text: `Task: ask ${id}` })

export const completedAsk = (id: string, lastAt?: string) =>
  thread({
    id,
    labels: { ask: "owner" },
    task: task("completed", { result: "Done." }),
    createdAt: "2026-12-01T08:00:00.000Z",
    ...(lastAt === undefined ? {} : { lastAt })
  })
