/**
 * The labels the orchestration flow puts on Board messages, read by name.
 *
 * - `wake=<profile>`: the listener that wakes for the thread (a project's lead).
 * - `pane=<block>`: the Rex pane a worker runs in.
 * - `start=<message>`: on a lead's launch reply, the start of the director's it launched for.
 * - `ask=owner`: the task waits for the director.
 * - `limit=<name>, <reset>`: the watcher's alert of a usage limit, one per limit.
 * - `later=1`: a deferred task, blocked on its trigger.
 * - `repeat=<when>`: a job or watch that never completes, and when it runs (`monday`, `hourly`).
 * - `state=current`: a project's state note, rewritten in place by its lead.
 * - `part=<id>`: the request of the director's the task serves: the root of their thread, or its first task.
 * - `reviewed={"<owner>/<repo>#<n>":"<head>",…}`: each PR's head when the lead put its review to the director (`Reviewed`).
 * - `pr=<owner>/<repo>#<n>[,…]` (and `pr.<n>=`): the PRs followed for a task. Read in `Pr`.
 * - `jira=<KEY>[,…]` (and `jira.<n>=`): the Jira tickets a task is for. Read in `Jira`.
 */
import { Option, Schema } from "effect"
import type { Labels } from "./Domain.ts"
import { isPane, type Pane } from "./Pane.ts"

export const start = "start"
export const part = "part"

const value = (labels: Labels, key: string): string | undefined => labels[key]

export const taskFormat = { "task-format": "v1" } as const
export const hasTaskText = (labels: Labels) => value(labels, "task-format") === taskFormat["task-format"]

export const wake = (labels: Labels) => value(labels, "wake")
export const pane = (labels: Labels) => value(labels, "pane")
/** The Rex pane `pane=` names, when it names one. */
export const paneOf = (labels: Labels): Option.Option<Pane> => Option.liftPredicate(pane(labels), isPane)

export const partOf = (labels: Labels) => Option.fromUndefinedOr(value(labels, part))

export const limitOf = (labels: Labels) => Option.fromUndefinedOr(value(labels, "limit"))

export const isAskOwner = (labels: Labels) => labels.ask === "owner"
export const isLater = (labels: Labels) => labels.later === "1"
export const isRepeating = (labels: Labels) => Boolean(value(labels, "repeat"))
/**
 * The `state` label of a project's note: closing a project is the second. Not `closed`, which Board's GitHub sync puts
 * on PR threads.
 */
export type NoteState = "current" | "closed-project"
export const isStateCurrent = (labels: Labels) => labels.state === "current"

/**
 * The lead an ask's replies go to and come from: its `wake` label, else the
 * project's conventional `<channel>-lead`. The write path, the read-back and
 * the page all use this one rule.
 */
export const leadOf = (channel: string, labels: Labels): string => wake(labels) ?? `${channel}-lead`

/** A head as `Pr.sha` shortens it: 7 characters, never fewer, so "" approves nothing. */
const Head = Schema.String.check(Schema.isMinLength(7))
/** The head each PR had when it was reviewed, by `owner/repo#n`. */
export const Heads = Schema.Record(Schema.String, Head)
/** `reviewed=`: the heads the lead put to the director in its review: what their accept approved. */
export const Reviewed = Schema.fromJsonString(Heads)
const decodeReviewed = Schema.decodeUnknownOption(Reviewed)
export const encodeReviewed = Schema.encodeSync(Reviewed)

/** The heads `reviewed=` names, by PR key; none when it is missing or does not decode. */
export const reviewedOf = (labels: Labels): typeof Heads.Type =>
  Option.getOrElse(decodeReviewed(labels.reviewed), () => ({}))
