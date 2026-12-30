/**
 * Which events wake a lead or a worker, and the lines a wake prints; no I/O. `wake` (apps/cli) applies it through
 * every agent's Stop hook, Claude or Codex.
 */
import { Array, Option, Schema } from "effect"
import * as Action from "./Action.ts"
import {
  isBlockedEvent,
  isCompleted,
  isGivenBack,
  isMentionEvent,
  isUse,
  type Labels,
  type Task,
  WakeEvent
} from "./Domain.ts"
import * as Label from "./Labels.ts"
import * as Owner from "./Owner.ts"
import * as Pr from "./Pr.ts"

/** The states a task does not leave without someone reopening it. */
export const finished = (state: string | undefined): boolean =>
  state === "completed" || state === "failed" || state === "canceled" || state === "cancelled"

/**
 * Who did it: the profile the event names, else "" (the Board's owner, or no one). Only a message's own events fall
 * back to its author: a task's carry its root, whose author did not do them (the Board names no one on `task.ready`,
 * a need met, or `task.expired`).
 */
export const byOf = (event: WakeEvent): string =>
  event.payload?.by?.profile ?? (event.type.startsWith("message.") ? (event.message?.by?.profile ?? "") : "")

/** Whether `event` is its task's end: completed, failed or canceled. */
export const ends: (event: WakeEvent) => boolean = isUse("end")

/** The thread an event is in: its message's root. */
export const rootOf = (event: WakeEvent): string | undefined => event.message?.re ?? event.message?.id

/** What a wake reads of a thread's root: its labels, and its task as it stands now. */
export interface Root {
  readonly id: string
  readonly labels: Labels
  readonly task?: Task | null | undefined
}

// Besides whom it mentions, an event on a task wakes the one who owes the next move. The lead hears the director's posts and
// the task's state changes: an agent's plain post is only a record, so a worker's report and its submit are one wake.
// The worker hears its lead's instructions while it works, and the task given back to it.
const isPost = isUse("post")
const isUnblock = isUse("unhold")
const isReady = isUse("need met")
const isWorkerNews = isUse("post", "unhold", "need met")
const isLeadNews = isUse("lead news")

/** The monitor's and the PR follower's profiles: they post on a task and are never its worker. */
export const watchers: ReadonlySet<string> = new Set(["monitor", Pr.profile])

/**
 * Whether the lead of `root` hears `event` unmentioned. `task.ready` only without a worker pane (a need met): with
 * one, the task is its worker's to take.
 */
export const leadHears = (event: WakeEvent, root: Root): boolean => {
  const by = byOf(event)
  if (Option.contains(Option.fromUndefinedOr(Label.wake(root.labels)), by)) return false
  if (isPost(event)) return by === ""
  if (isReady(event)) return Option.isNone(Option.fromUndefinedOr(Label.pane(root.labels)))
  return isLeadNews(event)
}

/**
 * A worker's task when an event came: its lead, and whether it was held; and whether, as read after the event, it is
 * held again or finished (`undone`), as a park or an accept leaves it right after their unblock.
 */
export interface WorkerView {
  readonly lead: Option.Option<string>
  readonly held: boolean
  readonly undone: boolean
}

/**
 * The blocks that make a post the lead's to the director, not to its worker: a card (question, review, state note), a park,
 * an ask's closure.
 */
const forOwner: ReadonlySet<string> = new Set([
  Owner.names.question,
  Owner.names.review,
  Owner.names.note,
  Owner.names.park,
  Owner.names.closure
])
const isCard = (event: WakeEvent) => (event.message?.blocks ?? []).some((block) => forOwner.has(block.schema))

/**
 * Whether the worker `profile` hears `event` on its task unmentioned: its lead's post, but a card for the director, while the
 * task is not held; and the task given back to it, unblocked (a send-back, an answer) or ready (a need met), unless
 * that was undone at once. With no view (the task could not be read) it fails open: every post is heard.
 */
export const workerHears = (event: WakeEvent, profile: string, view: Option.Option<WorkerView>): boolean => {
  const by = byOf(event)
  if (by === profile) return false
  if (isGivenBack(event)) return !Option.exists(view, ({ undone }) => undone)
  if (!isPost(event)) return false
  return Option.match(view, {
    onNone: () => true,
    onSome: ({ lead, held }) => !held && Option.contains(lead, by) && !isCard(event)
  })
}

/** Whether a worker's wake reads its task for `event`: any event `workerHears` may hear. */
export const needsView = (event: WakeEvent, profile: string): boolean => isWorkerNews(event) && byOf(event) !== profile

/**
 * The lead's posts, but its cards for the director, that the unblocking `event` sends back: those after the last hold before
 * it, or all before it when the hold predates `events`. None for any other event.
 */
export const sentBack = (events: ReadonlyArray<WakeEvent>, event: WakeEvent, lead: string): ReadonlyArray<string> => {
  if (!isUnblock(event)) return []
  const cursor = event.cursor
  const before = events.filter((one) => compareCursors(one.cursor, cursor) < 0)
  const hold = before.findLastIndex(isBlockedEvent)
  return before
    .slice(hold + 1)
    .filter((event) => {
      if (!isPost(event) || byOf(event) !== lead) return false
      return !isCard(event) || Option.exists(Owner.prLineOf(event.message ?? {}), Owner.PrLine.guards.Commented)
    })
    .flatMap((event) => Option.toArray(Option.fromNullishOr(event.message?.id)))
}

const isHoldChange = isUse("hold change")

/**
 * Whether the task was held at `cursor`: the last hold change before it says; with none in `events` (they may start
 * late), the first after it (an unblocking ends a hold); with neither, `heldNow`.
 */
export const heldAt = (
  events: ReadonlyArray<Pick<WakeEvent, "cursor" | "type">>,
  cursor: string,
  heldNow: boolean
): boolean => {
  const changes = events.filter((event) => isHoldChange(event))
  return Option.match(
    Array.findLast(changes, (event) => compareCursors(event.cursor, cursor) < 0),
    {
      onSome: isBlockedEvent,
      onNone: () =>
        Option.match(
          Array.findFirst(changes, (event) => compareCursors(event.cursor, cursor) > 0),
          { onSome: (after) => isUnblock(after), onNone: () => heldNow }
        )
    }
  )
}

/** An event as a listener took it: the decoded event, and the profiles whose mention filters delivered it. */
export const MatchedEvent = Schema.Struct({
  ...WakeEvent.fields,
  mentionMatches: Schema.optionalKey(Schema.Array(Schema.String))
})
export type MatchedEvent = typeof MatchedEvent.Type

/**
 * A merge told on a task completed since: its lead landed the PR and finished, so the notice wakes no one, though it
 * mentions the lead.
 */
export const landed = (event: WakeEvent, root: Root): boolean =>
  Option.exists(Option.fromNullishOr(root.task), isCompleted) && Option.isSome(Owner.prMergedOf(event.message ?? {}))

// By the agent itself: its claim, hold, unblocking, release, reopening or end of the task.
const isStep = isUse("hold change", "end")

/**
 * Whether `profile` dealt with `event` in the turn that just ended: `later` holds its own later step on that task. A
 * mention always wakes: the step does not show it was read, and the PR follower brings the director's comments and red CI as
 * one. So does what the director said, but for a wordless Accept or Start that the lead has carried out: the task completed, or
 * its worker launched.
 */
export const handled = (event: MatchedEvent, later: ReadonlyArray<WakeEvent>, profile: string): boolean => {
  const own = later.filter(
    (one) => byOf(one) === profile && rootOf(one) === rootOf(event) && compareCursors(one.cursor, event.cursor) > 0
  )
  if (byOf(event) !== "" || isReady(event))
    return Option.isNone(mentioned(event, event.mentionMatches ?? [])) && own.some(isStep)
  const action = Action.of(event.message ?? {})
  if (Action.Action.guards.Accept(action))
    return action.option === null && action.note === null && own.some(({ type }) => type === "task.completed")
  return (
    Action.Action.guards.Start(action) &&
    action.note === null &&
    own.some((one) => one.message?.labels?.[Label.start] === event.message?.id)
  )
}

/** Why the lead of `root` (its `wake` label) hears `event` (`leadHears`), or none when it does not. */
export const leadWake = (event: MatchedEvent, root: Root): Option.Option<string> => {
  const lead = Option.fromUndefinedOr(Label.wake(root.labels))
  if (Option.isSome(Option.flatMap(lead, (name) => mentioned(event, [name])))) return Option.some("mention")
  return leadHears(event, root) ? Option.some(event.type) : Option.none()
}

/**
 * The one of `profiles` whose Board mention filter matched this post or edit, by anyone but that one. The Board
 * matches edits against both revisions, so an edit removing a mention can still wake the agent.
 */
export const mentioned = (event: MatchedEvent, profiles: ReadonlyArray<string>): Option.Option<string> => {
  if (!isMentionEvent(event)) return Option.none()
  const author = byOf(event)
  const matches = event.mentionMatches ?? []
  return Array.findFirst(profiles, (profile) => matches.includes(profile) && author !== profile)
}

/** Board cursors grow: numerically on a local Board, and by length then text on any other. */
export const compareCursors = (a: string, b: string): number => {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const x = BigInt(a)
    const y = BigInt(b)
    return x < y ? -1 : x > y ? 1 : 0
  }
  return a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0
}

/** The most events one wake lists, newest kept: a long turn's backlog must not bury what to do. */
const LISTED = 20

/**
 * What the Stop hook's listener says before its wake. Claude Code hands a hook's exit 2 to the model as a "Stop hook
 * blocking error", and Codex as "Blocked by hook", which a wake is not.
 */
export const HOOK_WAKE = "Normal Board wake."

/** What that listener says when its wait has only failed for long: the one failure an agent is woken for. */
export const hookFailingLines = (since: string, detail: string) => [
  `Not news from the Board: your Board listener has failed since ${since}, so wakes are not reaching you (${detail}).`,
  "Say so to the director in your reply, and mention your lead on the Board if you can still post. Then end your turn: your Stop hook tries again."
]

/** What that listener says when it ends with no news, to be started again before Claude Code's hook timeout. */
export const hookRefreshLines = () => ["Routine Board listener refresh. No updates. Finish silently."]

/** What the listener a failed turn started says when no news woke the agent first. */
export const hookRetryLines = () => [
  "Not news from the Board: a turn of yours ended on an error, such as a usage limit. Continue what it was doing. If you have since, or the director stopped you, finish silently."
]

export interface HookEvent {
  readonly event: MatchedEvent
  readonly root: string
  readonly why: string
  /** The lead it is heard as, in a lead's wake. */
  readonly lead: Option.Option<string>
  /** On a worker's unblocking, the posts it sends back (`sentBack`); none for any other event. */
  readonly sentBack: ReadonlyArray<string>
  readonly title?: string | undefined
}

/** An event a listener woke for, as its log keeps it. */
export const wakeLine = ({ event, root, why, lead }: HookEvent) =>
  `WAKE ${why} thread=#${root}${Option.match(lead, { onNone: () => "", onSome: (name) => ` lead=${name}` })} by=${byOf(event)} cursor=${event.cursor}`

const excerpt = (text: string, limit = 180) => {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}

const actions: Record<Action.Action["_tag"], string> = {
  Accept: "Review acceptance recorded",
  SendBack: "Review sent back",
  Decision: "Decision recorded",
  Decisions: "Decision recorded",
  DecisionInWords: "Decision recorded",
  QuestionFirst: "Question before deciding",
  NoteFromOwner: "Note posted",
  Start: "Start requested"
}

const describe = ({ event, why }: HookEvent) => {
  const by = byOf(event)
  const detail = (what: string, text = "") => {
    const content = excerpt(text)
    return content ? [what, `> ${content}`] : [what]
  }
  if (isBlockedEvent(event)) {
    const { kind, reason } = event.payload ?? {}
    const words = reason ?? ""
    if (kind === "review") return detail(by ? `${by} submitted for review.` : "Submitted for review.", words)
    if (kind === "question") return detail(by ? `${by} asked a question.` : "Question raised.", words)
    return detail(by ? `${by} blocked the task.` : "Task blocked.", words)
  }
  if (isUnblock(event)) return [by ? `${by} lifted the hold.` : "Hold lifted."]
  if (event.type.startsWith("task.")) {
    const status = event.type === "task.needs_changed" ? "dependencies changed" : event.type.slice(5)
    return [by ? `Task ${status} by ${by}.` : `Task ${status}.`]
  }
  const message = event.message
  if (!message) return ["Board post"]
  // Edits can match a removed mention. A null profile identifies no particular principal.
  if (!isPost(event)) return [`Post #${message.id} edited. The mention may have been removed.`]
  const action = message.by?.profile === null && !by ? Action.of({ blocks: message.blocks }) : null
  if (action) {
    const words =
      Action.Action.isAnyOf(["Decision", "Decisions"])(action) ||
      (Action.Action.guards.Accept(action) && action.option !== null)
        ? Action.shown(action)
        : Action.wordsOf(action)
    return detail(`${actions[action._tag]}.`, words ?? "")
  }
  const what = `${why === "mention" ? "Mention" : "Post"} #${message.id}`
  return detail(by ? `${what} from ${by}` : what, Owner.prose(message.text ?? ""))
}

/** Only the hook sees this copy. Keep every read and send-back even when older details fall out. */
export const hookLines = (heard: ReadonlyArray<HookEvent>, task?: string) => {
  const groups = new Map<string, { title: string; omitted: number; recent: Array<HookEvent>; ids: Set<string> }>()
  for (const [index, one] of heard.entries()) {
    const group = groups.get(one.root) ?? {
      title: "",
      omitted: 0,
      recent: Array.empty<HookEvent>(),
      ids: new Set<string>()
    }
    if (one.title) group.title = excerpt(one.title, 72)
    if (index < heard.length - LISTED) group.omitted++
    else group.recent.push(one)
    for (const id of one.sentBack) group.ids.add(id)
    groups.set(one.root, group)
  }
  const lines: Array<string> = []
  for (const [root, { title, omitted, recent, ids }] of groups) {
    if (lines.length) lines.push("")
    lines.push(`Board update · #${root}${title ? ` · ${title}` : ""}`)
    if (omitted) lines.push(`${omitted} earlier update${omitted === 1 ? "" : "s"} omitted`)
    for (const [index, one] of recent.entries()) {
      const previous = recent[index - 1]?.event
      if (
        previous &&
        isBlockedEvent(previous) &&
        isBlockedEvent(one.event) &&
        byOf(previous) === byOf(one.event) &&
        previous.payload?.kind === one.event.payload?.kind &&
        previous.payload?.reason === one.event.payload?.reason
      )
        continue
      lines.push(...describe(one))
    }
    if (ids.size) lines.push(`send-back: ${[...ids].map((id) => `#${id}`).join(", ")}`)
    if (root !== task) lines.push(`Read with \`board read ${root}\`.`)
  }
  if (task) lines.push(`Catch up from your last message ID with \`board read ${task} --after <id>\`.`)
  lines.push("Act on the current state. Skip routine narration. If already handled, finish silently.")
  return lines
}
