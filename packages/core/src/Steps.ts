/**
 * How far a worker says it is: the newest task list in its posts (`- [x] done`, `- [ ] to do`), else its last words.
 *
 * The one place where Markdown is read for data. Nothing acts on it, and without a list the worker's words show.
 */
import { Array, Option, Schema, String } from "effect"
import { firstLine, type Message } from "./Domain.ts"
import * as Owner from "./Owner.ts"

/** A worker's steps, in order. The one under way is the first not done. */
export const Steps = Schema.Struct({
  steps: Schema.Array(Schema.Struct({ text: Schema.String, done: Schema.Boolean })),
  at: Schema.String
})
export type Steps = typeof Steps.Type

const item = /^\s*(?:[-*+]|\d+[.)]) \[([ x])\] (.+)$/gim
const plain = (text: string) => text.replace(/\*\*|`|@\[\S*?\]\s*/g, "")

/** A worker's posts from `since` on, its latest claim: what it said before a send-back is not what it does now. */
export const postsOf = (replies: ReadonlyArray<Message>, worker: Option.Option<string>, since: Option.Option<string>) =>
  replies
    .filter((post) => !post.deleted && Option.contains(worker, post.by.profile))
    .filter((post) => !Option.exists(since, (at) => post.createdAt < at))

export const stepsOf = (posts: ReadonlyArray<Message>): Option.Option<Steps> =>
  Array.findLast(posts, ({ createdAt, text }) => {
    const items = Array.fromIterable(Owner.prose(text).matchAll(item))
    const steps = items.map(([, mark, words = ""]) => ({ text: plain(words), done: mark !== " " }))
    return steps.length > 0 ? Option.some({ steps, at: createdAt }) : Option.none()
  })

/** A worker's last words, steps aside. */
export const saidIn = (posts: ReadonlyArray<Message>): Option.Option<string> =>
  Array.findLast(posts, ({ text }) =>
    Option.liftPredicate(firstLine(plain(Owner.prose(text).replace(item, "")).trim()), String.isNonEmpty)
  )
