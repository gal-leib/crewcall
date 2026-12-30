/**
 * A lead's Board steps, each done whole as the lead's profile. A step done by hand with `board` was
 * often done in part: a question asked at the terminal only, `ask=owner` left on after the answer, a note edited in
 * part. Each step here checks what it can before it writes, writes every part, and can be run
 * again after a failure: a reply carries a key, so a rerun returns the earlier one instead of posting twice.
 *
 * - `ask`: the `owner-question@1` (or `owner-review@2`) reply, `ask=owner`, and the `decision` hold.
 * - `answered`: after the director's answer, the lead's reply, `ask=owner` off, and the task unblocked (or completed).
 * - `withdraw`: an ask taken back with no answer of theirs: the lead's reply saying why, and `ask=owner` off.
 * - `note`: the whole state note (`owner-note@2`), checked: its direction, what is stuck, the next move.
 * - `start`: launch ready work. The director's Start can also release a park and set the runtime.
 * - `park`: a later task parked on what it waits for: the `park@1` reply, then its hold or its needs.
 * - `accept`: a worker's result accepted: the task's hold lifted and the task completed, by the lead.
 *
 * Beside each step, its input as a Schema with a description (`LeadInputs`, by the MCP tool's name): what an agent
 * gives, never who it is. The profile is the Board client's and the channel the lead's, both fixed by the launch.
 */
import { toUSVString } from "node:util"
import {
  Action,
  Board,
  type BoardError,
  Domain,
  Labels,
  Latest,
  messageLimit,
  openNeeds,
  Owner,
  Park,
  Pr,
  Question,
  Today
} from "@orchestration/core"
import { type Allowances, nearlyUsed } from "@orchestration/core/Allowance"
import { Channel, type Profile } from "@orchestration/core/Ids"
import type { Pane } from "@orchestration/core/Pane"
import { Launch } from "@orchestration/core/state/Launches"
import * as TaskText from "@orchestration/core/TaskText"
import { findBlocks } from "@vercel/board/schemas"
import { Array, Clock, DateTime, Effect, Equal, Option, Record, Schema, SchemaTransformation } from "effect"
import * as Checkouts from "./Checkouts.ts"
import { type HeldClaim, ReleaseClaim } from "./Claims.ts"
import { GitHub } from "./GitHub.ts"
import type { LaunchError, RecordedWorker, WorkerLaunch } from "./Launch.ts"
import { Launches, Lease } from "./Launches.ts"
import { LeadBoard } from "./LeadBoard.ts"
import * as Levels from "./Levels.ts"
import { type Installed, programs } from "./Programs.ts"
import {
  BoardId,
  fromBoard,
  isLeadProfile,
  keysOf,
  LeadError,
  NoInput,
  oneOf,
  refuse,
  rule,
  Words,
  WorkerProfile
} from "./StepInputs.ts"
import * as WorkerPane from "./WorkerPane.ts"

export { LeadError }

/** `text` as JSON, or a refusal that starts with `what`. */
export const parseJson = (text: string, what: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) => new LeadError({ message: `${what}: ${String(cause)}` })
  })

/** The channel a standalone lead command defaults to, from `<channel>-lead`. */
export const channelOf = (profile: Profile): Option.Option<Channel> =>
  Option.flatMap(Option.liftPredicate(profile, isLeadProfile), (lead) => decodeChannel(lead.slice(0, -"-lead".length)))
const decodeChannel = Schema.decodeUnknownOption(Channel)

const task = BoardId.annotate({ description: "the task's ID, without #: 4254" })

/** A write's key: the same step with the same words gives the same key, so a rerun writes nothing new. */
const key = keysOf("lead")

const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, data: unknown, name: string) =>
  Schema.decodeUnknownEffect(schema)(data).pipe(
    Effect.mapError((error) => new LeadError({ message: `the ${name} block does not fit: ${error.message}` }))
  )

const names = (options: ReadonlyArray<{ readonly name: string }>) => options.map((option) => option.name)

const checkOptions = (
  options: ReadonlyArray<{ readonly name: string }>,
  recommend: { readonly option: string },
  name: string
) => {
  if (options.some((option) => option.name.includes("\r") || option.name.includes("\n")))
    return refuse(`each option name in the ${name} block must fit on one line`)
  return names(options).includes(recommend.option)
    ? Effect.void
    : refuse(
        `the ${name} block recommends "${recommend.option}", which is none of its options (${names(options).join(", ")})`
      )
}

/**
 * Send back is the director's own button on every review: an option that sends back ("Send back", "Send it back to the
 * worker", "Send-back") is a second one, labelled Accept. A tripwire for the usual wording; the rule is that a
 * choice's options are ways to accept.
 */
const isSendBack = (option: { readonly name: string }) => {
  const words = option.name.toLowerCase().replaceAll("-", " ").split(" ").filter(Boolean)
  return words[0] === "send" && words.includes("back")
}

const checkNoSendBack = (options: ReadonlyArray<{ readonly name: string }>, name: string) =>
  options.some(isSendBack)
    ? refuse(
        `the ${name} block offers "Send back" as an option: Send back is always the director's own button. With one way to ` +
          "accept, drop choice and say what Accept does and costs in accept ({ happens, cost })"
      )
    : Effect.void

/**
 * What `ask` puts to the director: a question, related questions (`owner-question@2`), or a verdict on a submission; its
 * block's id, the block, and the hold it puts on when the ask blocks the task.
 */
const asked = Effect.fnUntraced(function* (data: (typeof AskInput.Type)["data"]) {
  if ("verdict" in data) {
    const id = Owner.id(Owner.names.review, Owner.reviewVersion)
    if (data.choice !== undefined) {
      yield* checkOptions(data.choice.options, data.choice.recommend, id)
      yield* checkNoSendBack(data.choice.options, id)
    }
    const block = Owner.block(Owner.names.review, data, Owner.reviewVersion)
    return { id, block, hold: Domain.Hold.cases.Review.make({ words: data.verdict }) }
  }
  if ("questions" in data) {
    const id = Owner.id(Owner.names.question, Owner.questionsVersion)
    for (const question of data.questions) yield* checkOptions(question.options, question.recommend, id)
    const block = Owner.block(Owner.names.question, data, Owner.questionsVersion)
    return {
      id,
      block,
      hold: Domain.Hold.cases.Decision.make({ words: data.about })
    }
  }
  const id = Owner.id(Owner.names.question)
  yield* checkOptions(data.options, data.recommend, id)
  const block = Owner.block(Owner.names.question, data)
  return {
    id,
    block,
    hold: Domain.Hold.cases.Decision.make({ words: data.question })
  }
})

const isOpen = (message: Domain.Message) =>
  !message.deleted && message.task != null && Domain.openTaskStates.has(message.task.state)

/** Refuses a step on another lead's task (its `wake=` names that lead): `theirs` says what stays that lead's. */
const ownTask = (root: Domain.Message, profile: string, theirs: (lead: string) => string) => {
  const lead = Labels.leadOf(root.channel, root.labels)
  return lead === profile
    ? Effect.void
    : refuse(`#${root.id} is ${lead}'s task (its wake= names ${lead}): ${theirs(lead)}`)
}

/** The thread of task `id`. The Board gives a reply's whole thread too, and a step's writes would go on the reply. */
export const taskThread = Effect.fnUntraced(function* (id: BoardId) {
  const board = yield* Board
  const thread = yield* board.thread(id)
  if (thread.message.id !== id) return yield* refuse(`name the task itself, #${thread.message.id}`)
  return thread
})

const openTask = Effect.fnUntraced(function* (thread: Domain.Thread) {
  const root = thread.message
  const task = root.task
  if (root.re !== null) return yield* refuse(`#${root.id} is a reply; name its task, #${root.re}`)
  if (!task || !isOpen(root))
    return yield* refuse(`#${root.id} is not an open task${task ? ` (it is ${task.state})` : ""}`)
  return { thread, root, task }
})

/**
 * A write keyed by `base` that must land on a live object: a key the Board already used returns the earlier
 * object, which may since have been retired or finished. Then the key is chained with that object's ID, so the
 * same step later makes a new one, and two runs racing still meet on one key.
 */
const fresh = Effect.fnUntraced(function* (
  base: string,
  write: (key: string) => Effect.Effect<Domain.Message, LeadError | BoardError>,
  live: (message: Domain.Message) => boolean
) {
  let at = base
  for (let tries = 0; tries < 50; tries++) {
    const message = yield* write(at)
    if (live(message)) return message
    at = key(base, message.id)
  }
  return yield* refuse(`more than 50 earlier writes answer to the key ${base}`)
})

/** The lead's newest question or verdict for the director on a task: its reply, or the task itself when it holds one. */
const lastAsked = (thread: Domain.Thread, profile: string): Domain.Message => {
  for (const reply of [...thread.replies].reverse())
    if (!reply.deleted && reply.by.profile === profile && Question.isAsk(reply)) return reply
  return thread.message
}

const DecisionTask = TaskText.TaskText.check(
  rule((decision) => {
    const text = TaskText.encode(decision)
    return text.length <= messageLimit && text === toUSVString(text) && !text.includes("\0")
  }, `a valid Board message of at most ${messageLimit} characters including the title and newline`)
)

const partOfWords =
  "the director's request this work serves, whose page in the app then lists it: the ID of their message, or of the task " +
  "that quotes their words; another part of it will do. none when it serves no request, or is the request's own task"
const partOf = Schema.Union([BoardId, Schema.Literal("none")]).annotate({ description: partOfWords })

/** The request a lead names as `part_of`: the thread it names, or the request that one is itself a part of. */
const requestNamed = Effect.fnUntraced(function* (named: typeof partOf.Type, channel: string) {
  if (named === "none") return Option.none<string>()
  const board = yield* Board
  const [{ message: root }, me] = yield* Effect.all([taskThread(named), board.me], { concurrency: "unbounded" })
  if (root.deleted || root.channel !== channel || !(root.task || Action.isOwners(root, me.principal)))
    return yield* refuse(`#${named} is no task in ${channel}, nor a message of the director's there`)
  return Option.orElse(Labels.partOf(root.labels), () => Option.some(root.id))
}, fromBoard)

export const AskInput = Schema.Struct({
  task: Schema.optionalKey(BoardId.annotate({ description: "the task the ask is on; or decision, never both" })),
  decision: Schema.optionalKey(
    Schema.Union([DecisionTask, Words]).annotate({
      description: "New decision task: literal single-line title and brief, or legacy task text"
    })
  ),
  part_of: Schema.optionalKey(partOf.annotate({ description: `required with decision: ${partOfWords}` })),
  data: Schema.Union([Owner.Review, Owner.Questions, Owner.Question]).annotate({
    description:
      "the block: an owner-question@1 (one question), an owner-question@2 (`questions`: up to 3 related ones the director " +
      "answers together), or an owner-review@2 (`verdict`) on a worker's submission: `accept` says what its one " +
      "Accept does and costs, `choice` holds 2-3 real ways to accept, never both and never a Send back option"
  }),
  details: Schema.optionalKey(Schema.String.annotate({ description: "markdown shown below the block" }))
})
  .check(
    oneOf("task", "decision"),
    rule(
      ({ decision, part_of }) => (decision === undefined) === (part_of === undefined),
      "part_of with decision, and only then: launch_worker names a task's own request"
    )
  )
  .annotate({
    description:
      "Put a question (related questions, or a verdict on a submission) to the director on one of your tasks: the reply with " +
      "its block, ask=owner, and the task held (kind decision) on the question; a task already " +
      "held keeps its hold. With decision instead of task, the task is made first."
  })

/**
 * Puts a question (or a verdict) to the director on a task: the reply with its block, `ask=owner`, and the task held
 * with kind `decision` on the question. A task already held keeps its hold: a worker's own question (`question`), or
 * a worker's submission for review (`review`). With `decision` instead of a task, the task is created first
 * in the lead's channel.
 */
export const ask = (input: Parameters<typeof askOnce>[0]) =>
  Option.match(Option.fromUndefinedOr(input.task), {
    onNone: () => askOnce(input),
    onSome: (id) => withTaskLock(id, askOnce(input))
  })

const askOnce = Effect.fn("Lead.ask")(function* (input: typeof AskInput.Type & { readonly channel: string }) {
  const lead = yield* LeadBoard
  const what = yield* asked(input.data)
  const details = input.details?.trim()
  const text = details ? `${what.block}\n\n${details}` : what.block

  if (input.decision !== undefined) {
    if (Domain.Hold.guards.Review(what.hold))
      return yield* refuse("decision makes a new task: its data is an owner-question@1 (or @2) block")
  }
  const request = yield* requestNamed(input.part_of ?? "none", input.channel)
  // The task named, or the one made for the decision.
  const named = yield* Option.match(Option.fromUndefinedOr(input.decision), {
    onNone: () => Effect.succeed(Option.fromUndefinedOr(input.task)),
    onSome: (decision) =>
      Effect.gen(function* () {
        // A decision asked before and since finished keeps its task: the same words now make a new one.
        const legacy = typeof decision === "string"
        const text = legacy ? decision : TaskText.encode(decision)
        const labels = {
          wake: lead.profile,
          ...(legacy ? {} : Labels.taskFormat),
          ...Option.match(request, { onNone: () => ({}), onSome: (id) => ({ [Labels.part]: id }) })
        }
        const created = yield* fresh(
          key(legacy ? "new" : "new-v1", input.channel, text, ...Option.toArray(request)),
          (at) => lead.createTask(input.channel, text, labels, at),
          isOpen
        )
        const made = yield* Schema.decodeEffect(BoardId)(created.id).pipe(
          Effect.mapError(
            (cause) => new LeadError({ message: `the Board made task ${created.id}, which is no Board ID`, cause })
          )
        )
        return Option.some(made)
      })
  })
  if (Option.isNone(named)) return yield* refuse("name the task, or the new decision")
  const id = named.value
  const board = yield* Board
  const opened = yield* taskThread(id)
  const { thread, root, task } = yield* openTask(opened)
  yield* ownTask(
    root,
    lead.profile,
    (other) => `the app would take the director's answer to ${other}. Ask on your own tasks, or tell that lead`
  )
  if (task.state === "claimed")
    return yield* refuse(
      `#${id} is claimed by ${task.claim?.actor ?? "a worker"}: only its claim can hold it. ` +
        "Have the worker ask you (ask_lead), then ask"
    )
  // The app tells a review from a decision by the hold: a worker's submission is kind review.
  const review = Today.isReview(root)
  if (Domain.Hold.guards.Review(what.hold) && !review)
    return yield* refuse(
      `#${id} is not submitted for review (held with kind review): a verdict goes on a worker's submission, or on ` +
        `your own PR once you hold its task: \`board tasks block ${id} "<what to check>" --kind review\`. For a ` +
        "decision, write an owner-question@1 (or @2) block; land does not take its answer as an accept"
    )
  if (!Domain.Hold.guards.Review(what.hold) && review)
    return yield* refuse(
      `#${id} is a worker's submission for review: write an owner-review@2 block (its accept says what Accept does, or its choice holds 2-3 ways to accept)`
    )

  // The key holds the director's and the lead's newest words on the task: the same question asked again after an answer is
  // a new reply, never the old one, which their answer would seem to settle.
  const { principal } = yield* board.me
  const recorded = yield* Effect.when(reviewedHeads(root), Effect.succeed(review))
  const heads = Option.flatten(recorded)
  const byDirector = Latest.instructsLead(principal)
  const since = Array.findLast(
    thread.replies,
    (reply) =>
      byDirector(reply) || (!reply.deleted && reply.by.profile === lead.profile && reply.text.trim() !== text.trim())
  )
  const previous = Option.match(since, { onNone: () => root.id, onSome: (reply) => reply.id })
  const reply = yield* lead.reply(id, text, key("ask", id, previous, text))
  const done = [`reply #${reply.id} with ${what.id}`]
  // Before ask=owner puts the card in front of the director: an accept is of these heads.
  if (Option.isSome(heads) && root.labels.reviewed !== heads.value) {
    yield* lead.label(id, { set: { reviewed: heads.value } })
    done.push(`reviewed=${heads.value}`)
  }
  if (!Labels.isAskOwner(root.labels)) {
    yield* lead.label(id, { set: { ask: "owner" } })
    done.push("labelled ask=owner")
  }
  if (task.state === "blocked") done.push(`kept its hold (${Today.holdWords(task.blocked)})`)
  else {
    yield* lead.block(id, what.hold)
    done.push("held for the decision")
  }
  return `asked on #${id}: ${done.join(", ")}`
}, fromBoard)

/**
 * A review's PRs as the director is shown them: each one's head on GitHub now, for `reviewed=` (`Labels.Reviewed`). `land`
 * merges a PR whose head is still that one, or merges to the same files. The PR follower's last read can miss a push
 * made just before the submit.
 */
const reviewedHeads = Effect.fnUntraced(function* (root: Domain.Message) {
  const { prs } = Pr.refsOf(root.labels)
  if (prs.length === 0) return Option.none<string>()
  const github = yield* GitHub
  const heads = yield* Effect.forEach(
    prs,
    (ref) =>
      github.pull(ref).pipe(
        Effect.map((pull) => [ref.key, Pr.sha(pull.headRefOid)] as const),
        Effect.mapError(
          ({ message }) =>
            new LeadError({
              message:
                `cannot read ${ref.key} from GitHub (${message}), so no head is recorded for the director's accept. ` +
                "Nothing was written: ask again once GitHub answers"
            })
        )
      ),
    { concurrency: "unbounded" }
  )
  const value = Labels.encodeReviewed(Object.fromEntries(heads))
  if (value.length > Pr.LABEL_MAX)
    return yield* refuse(
      `the heads of ${prs.length} PRs take ${value.length} characters, past the ${Pr.LABEL_MAX} a label holds: ` +
        "put them to the director in two reviews, on two tasks"
    )
  return Option.some(value)
})

/**
 * The reply that closes an ask (`Today.closureReply`), its `ask-closure@1` block decoded from `data` as the Board will
 * check it; refused when the block does not fit, or the reply, which holds the words twice, is longer than a message.
 */
const closureReply = (data: typeof Owner.AskClosure.Encoded, did?: string) =>
  decode(Owner.AskClosure, data, Owner.id(Owner.names.closure)).pipe(
    Effect.map((closure) => Today.closureReply(closure, did)),
    Effect.filterOrElse(
      (text) => text.length <= messageLimit,
      () =>
        refuse(
          `the reply holds the director's words or your why twice and is longer than a message (${messageLimit}): shorten it`
        )
    )
  )

const thenClear = <E, R>(task: BoardId, step: Effect.Effect<string, E, R>) =>
  Effect.zipWith(step, Checkouts.clear(task), (said, lines) => [said, ...lines].join("\n"))

/** The worker's open pane kept its checkout at the accept, so its close clears again. */
export const closeThenClear = <R>(task: BoardId, close: Effect.Effect<string, LeadError, R>) =>
  Effect.gen(function* () {
    const said = yield* close
    // Read after the close: an accept beside it may have held the task's lock until then.
    const board = yield* Board
    const { message } = yield* board.thread(task)
    // A canceled or failed task's checkouts are its lead's to remove.
    if (!Option.exists(Option.fromNullishOr(message.task), Domain.isCompleted)) return said
    return yield* thenClear(task, Effect.succeed(said))
  }).pipe(fromBoard)

/** The answer `answered` takes: what its key names it by, and the closure its reply carries. */
type Taken = {
  readonly answer: string
  readonly closure: typeof Owner.AskClosure.Encoded | null
}

export const AnsweredInput = Schema.Struct({
  task,
  did: Words.annotate({ description: "your reply: what you did with the director's answer" }),
  answer: Schema.optionalKey(
    Words.annotate({ description: "The director's own words, when they answered at the terminal and not in the app" })
  ),
  complete: Schema.optionalKey(
    Words.annotate({ description: "complete the task with this result after taking the director's answer" })
  )
}).annotate({
  description:
    "After the director's answer: your reply, ask=owner off, and the task unblocked (or completed). Refused when they have not " +
    "answered your newest ask: their answer or their note in the app after it, or answer with their words from the terminal."
})

const completionNeeds = Effect.fnUntraced(function* (id: string, task: Domain.Task) {
  const board = yield* Board
  const needs = yield* openNeeds(board, task.needs)
  if (needs.length > 0)
    return yield* refuse(`#${id} still needs ${Today.taskRefs(needs)}: complete it once they complete`)
})

/**
 * The live claim the task's worker holds, which the lead completes through: the Board takes a claim's epoch and token
 * from any caller, and the CLI saved both under this user. None when nobody, or the lead, holds it.
 */
const workerClaim = Effect.fnUntraced(function* (root: Domain.Message, task: Domain.Task) {
  const lead = yield* LeadBoard
  if (!Domain.isClaimed(task) || Domain.claimedBy(task, lead.profile)) return Option.none<HeldClaim>()
  const holder = task.claim?.actor
  const launches = yield* Launches
  const record = yield* launches
    .record(Labels.paneOf(root.labels))
    .pipe(Effect.mapError((cause) => new LeadError({ message: `cannot read #${root.id}'s worker launch`, cause })))
  const worker = Option.filter(record, Launch.guards.worker)
  if (
    Option.isNone(worker) ||
    worker.value.task !== root.id ||
    holder !== Domain.actorOf(root.by.principal, worker.value.profile)
  )
    return yield* refuse(
      `#${root.id}'s claim belongs to ${holder ?? "an unknown actor"}, outside its recorded worker launch`
    )
  const { profile } = worker.value
  const claims = yield* ReleaseClaim
  const saved = yield* claims.saved({ task: root.id, profile })
  const held = Option.filter(saved, ({ epoch }) => epoch === task.epoch)
  if (Option.isNone(held)) return yield* refuse(`saved claim token missing or stale for ${profile} on #${root.id}`)
  return held
})

/** Refuses a task the lead cannot complete now, before any write. */
const completable = Effect.fnUntraced(function* (root: Domain.Message, task: Domain.Task) {
  yield* completionNeeds(root.id, task)
  return yield* workerClaim(root, task)
})

const finishUnclaimed = Effect.fnUntraced(function* (id: BoardId, task: Domain.Task, result: string) {
  const board = yield* Board
  const lead = yield* LeadBoard
  // Assigned first, so the worker an unblock wakes cannot claim it before the lead does.
  const { principal } = yield* board.me
  const actor = Domain.actorOf(principal, lead.profile.toLowerCase())
  if (task.for !== actor) yield* lead.assign(id, actor)
  if (Domain.isBlocked(task)) yield* lead.unblock(id)
  yield* lead.complete(id, result, Option.none())
  return task
})

/** Completes the task, and gives it as it stood before: a hold in it was lifted. */
const finishTask = Effect.fnUntraced(function* (
  id: BoardId,
  task: Domain.Task,
  held: Option.Option<HeldClaim>,
  result: string
) {
  if (Option.isNone(held)) return yield* finishUnclaimed(id, task, result)
  const board = yield* Board
  const lead = yield* LeadBoard
  // The worker's submit, or its lease's end, can come first: `answered` has replied by now, so it must still complete.
  const claimLost = Effect.gen(function* () {
    const thread = yield* board.thread(id)
    const { task: now } = yield* openTask(thread)
    if (Domain.isClaimed(now) && now.epoch !== task.epoch)
      return yield* refuse(`#${id} was claimed again while completing it: run this again`)
    return yield* finishUnclaimed(id, now, result)
  })
  return yield* lead.complete(id, result, held).pipe(
    Effect.as(task),
    Effect.catchIf(
      (error) => error.code === "claim_lost",
      () => claimLost
    )
  )
})

/** Whether the task was held again after the reply of an earlier run of the step: a retry must not lift that hold. */
const heldSince = Effect.fnUntraced(function* (root: Domain.Message, before: Domain.Message | null) {
  if (before === null || !root.task || !Domain.isBlocked(root.task)) return false
  const board = yield* Board
  const events = yield* board.threadEvents(root.id)
  return Option.exists(Array.findLast(events, Domain.isBlockedEvent), (hold) => Latest.later(hold.cursor, before.id))
})

/** The director's answer on a task as `answered` would take it: their words, their note after the newest ask, or their app answer. */
interface Found {
  /** Their answer in the app to the newest ask. */
  readonly latest: Option.Option<NonNullable<ReturnType<typeof Today.answerOf>>>
  /** Their newest note after the ask. */
  readonly note: Option.Option<NonNullable<ReturnType<typeof Today.noteOn>>>
  /** Their note after the ask is their answer: no decisive answer of theirs in the app is newer. */
  readonly told: boolean
  readonly taken: Taken
}

const foundOn = (
  thread: Domain.Thread,
  principal: string,
  times: Today.AskTimes,
  words: Option.Option<string>
): Found => {
  const latest = Option.fromNullishOr(Today.answerOf(thread, principal, times))
  // A note they wrote after the ask is their answer when no decisive answer of theirs is: also after a question of theirs
  // that the lead answered in the thread.
  const note = Option.fromNullishOr(Today.noteOn(thread, principal, times))
  const told = Option.filter(note, (said) =>
    Option.match(latest, { onNone: () => true, onSome: (app) => !Action.settles(app.action) && said.at > app.at })
  )
  // The answer the step takes and the reply that says so: their words at the terminal or their note, in the reply's
  // `ask-closure@1` block, else their answer in the app.
  const taken: Taken = Option.match(words, {
    onSome: (said) => ({ answer: `terminal:${said}`, closure: { kind: "terminal", words: said } }),
    onNone: () =>
      Option.match(told, {
        onSome: (note) => ({ answer: note.id, closure: { kind: "note", note: note.id } }),
        onNone: () => ({
          answer: Option.match(latest, { onNone: () => "none", onSome: (app) => app.id }),
          closure: null
        })
      })
  })
  return { latest, note, told: Option.isSome(told), taken }
}

const wordsOf = (answer: string | undefined) => Option.map(Option.fromUndefinedOr(answer), (words) => words.trim())

const someWords = (words: Option.Option<string>) =>
  Option.exists(words, (said) => said === "") ? refuse("--answer is empty: pass the director's own words") : Effect.void

/** Names the way out for a step cut off between `ask=owner` coming off and the unblock. */
const noAsk = (id: string, to: "take" | "take back") =>
  refuse(
    `#${id} is not labelled ask=owner: there is no ask to ${to}. If its decision hold is still on, ` +
      `\`board tasks unblock ${id}\` lifts it`
  )

/**
 * What would stop `answered` taking the director's answer on a first run, checked without a write: an ask to take
 * (`ask=owner`) and an answer of theirs to the newest ask (`Today.answerOf`).
 */
const check = Effect.fnUntraced(function* (
  thread: Domain.Thread,
  principal: string,
  found: Found,
  words: Option.Option<string>
) {
  const { root, task } = yield* openTask(thread)
  const id = root.id
  if (!Labels.isAskOwner(root.labels)) return yield* noAsk(id, "take")
  if (Option.isNone(words) && !found.told) {
    const asked = (earlier: string) =>
      refuse(
        `you put a new question to the director on #${id} after their answer (#${earlier}): they have not answered it yet`
      )
    if (Option.isNone(found.latest)) {
      // An answer of theirs there is, to an ask before the newest: it does not stand in for this one.
      const earlier = Today.latestAction(thread, principal)
      if (Today.decisive(earlier)) return yield* asked(earlier.id)
      return yield* refuse(
        `The director has not answered #${id} in the app. If they answered at the terminal, pass their words as answer`
      )
    }
    const latest = found.latest.value
    if (!Action.settles(latest.action))
      return yield* refuse(
        `The director's newest word on #${id} (#${latest.id}) is a question before deciding: answer it in the thread; ` +
          "the ask stays theirs"
      )
    if (Today.leadActed(thread, latest.action)) return yield* asked(latest.id)
  }
  return { root, task }
})

/**
 * `answered` with `complete`'s checks on the task, read without a write, and the answer it would take: `land` runs them
 * before it merges, so a merge is never left with a task it cannot complete.
 */
export const answerable = Effect.fnUntraced(function* (thread: Domain.Thread, answer: Option.Option<string>) {
  const board = yield* Board
  const lead = yield* LeadBoard
  const words = Option.map(answer, (said) => said.trim())
  yield* someWords(words)
  yield* ownTask(thread.message, lead.profile, (other) => `${other} takes the director's answer`)
  const { principal } = yield* board.me
  const events = yield* board.threadEvents(thread.message.id)
  const found = foundOn(thread, principal, Today.askTimes(events, thread.message), words)
  const { root, task } = yield* check(thread, principal, found, words)
  yield* completable(root, task)
  return found
})

/**
 * After the director's answer: the lead's reply saying what it did, `ask=owner` off, and the task unblocked, or completed
 * with `complete` as its result (a task that was only the ask). The director's answer is their answer in the app to the lead's
 * newest ask (`Today.answerOf`: one they gave an earlier ask is refused), a note they wrote after that ask,
 * which counts as their answer as the app's does, or `answer`, their words at the terminal, which the reply then carries
 * so the Board has them.
 */
const answeredOnce = Effect.fn("Lead.answered")(function* (input: typeof AnsweredInput.Type) {
  const board = yield* Board
  const lead = yield* LeadBoard
  const id = input.task
  const complete = Option.fromUndefinedOr(input.complete)
  const words = wordsOf(input.answer)
  const thread = yield* taskThread(id)
  const me = yield* board.me
  const events = yield* board.threadEvents(id)
  const found = foundOn(thread, me.principal, Today.askTimes(events, thread.message), words)
  const { answer, closure } = found.taken
  // The key names the question and that answer: a rerun after a failure finds its reply, and the same command after
  // a new question is a first run, checked again.
  const text = closure === null ? input.did : yield* closureReply(closure, input.did)
  const replyKey = key("answered", id, lastAsked(thread, lead.profile).id, answer, input.did)
  const before = yield* board.posted(replyKey)
  if (Option.isSome(complete))
    yield* ownTask(thread.message, lead.profile, (other) => `${other} takes the director's answer`)
  if (
    before !== null &&
    Option.exists(Option.fromNullishOr(thread.message.task), Domain.isCompleted) &&
    Option.isSome(complete)
  ) {
    if (Labels.isAskOwner(thread.message.labels)) yield* lead.label(id, { unset: ["ask"] })
    return `answered #${id} already: reply #${before.id}, completed`
  }
  const { root, task } = yield* openTask(thread)
  // A rerun after a failure finishes what the first run began; the first run checks there is an answer to take.
  if (before === null) yield* check(thread, me.principal, found, words)
  const newHold = yield* heldSince(root, before)
  if (newHold && Option.isSome(complete))
    return yield* refuse(
      `#${id} was held again after your reply (${Today.holdWords(task.blocked)}): read it, then accept`
    )

  const held = yield* Option.match(complete, {
    onNone: () => Effect.succeedNone,
    onSome: () => completable(root, task)
  })
  const reply = yield* lead.reply(id, text, replyKey)
  const done = [`reply #${reply.id}`]
  if (Option.isSome(complete)) {
    const finished = yield* finishTask(id, task, held, complete.value)
    if (Domain.isBlocked(finished)) done.push("unblocked")
    done.push("completed")
  }
  if (Labels.isAskOwner(root.labels)) {
    yield* lead.label(id, { unset: ["ask"] })
    done.push("ask=owner off")
  }
  if (Option.isNone(complete) && Domain.isBlocked(task)) {
    if (newHold) done.push(`left its newer hold (${Today.holdWords(task.blocked)})`)
    else {
      yield* lead.unblock(id)
      done.push("unblocked")
    }
  }
  return `answered #${id}: ${done.join(", ")}`
}, fromBoard)

export const answered = (input: typeof AnsweredInput.Type) => {
  const step = withTaskLock(input.task, answeredOnce(input))
  return Option.match(Option.fromUndefinedOr(input.complete), {
    onNone: () => step,
    onSome: () => thenClear(input.task, step)
  })
}

export const WithdrawInput = Schema.Struct({
  task,
  why: Words.annotate({
    description: "why the ask no longer needs the director, naming the task whose answer settled it"
  }),
  unblock: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "lift a worker's hold as well (its question, its review); without it that hold stays"
    })
  )
}).annotate({
  description:
    "Take an ask back from the director with no answer of theirs: your reply (Ask withdrawn: why), " +
    "ask=owner off, and the hold the ask put on lifted. Refused when they answered this ask: take that with answered."
})

const withdrawKey = (thread: Domain.Thread, profile: string, principal: string, times: Today.AskTimes, why: string) =>
  key(
    "withdraw",
    thread.message.id,
    lastAsked(thread, profile).id,
    times.reasked ?? "",
    Today.latestAction(thread, principal)?.id ?? "",
    why
  )

/**
 * Takes an ask back from the director with no answer of theirs: the lead's reply saying why (`Ask withdrawn: ...`),
 * and `ask=owner` off. A hold the ask itself put on (kind `decision`) goes with it: left on, the app would read the task
 * as a submission in review. A worker's own hold (its question, or its submission for review) stays, or is lifted with
 * `unblock`. For an ask that something else settled (one closed by hand on another task's accept read as their
 * accept). Refused when they answered this ask: `answered` takes that.
 */
const withdrawOnce = Effect.fn("Lead.withdraw")(function* (input: typeof WithdrawInput.Type) {
  const board = yield* Board
  const lead = yield* LeadBoard
  const id = input.task
  const [thread, me] = yield* Effect.all([taskThread(id), board.me], { concurrency: "unbounded" })
  const { root, task } = yield* openTask(thread)
  yield* ownTask(root, lead.profile, (other) => `its ask is ${other}'s to take back`)
  const times = Today.askTimes(yield* board.threadEvents(id), root)
  const answer = Today.answerOf(thread, me.principal, times)
  // The key names the ask (its question, when `ask=owner` last went on, their newest word) and the reason: a rerun
  // after a failure finds its reply and finishes the step, and the same words on a later ask are a first run.
  const why = input.why.trim()
  const replyKey = withdrawKey(thread, lead.profile, me.principal, times, why)
  const text = yield* closureReply({ kind: "withdrawn", why })
  const before = yield* board.posted(replyKey)
  if (before === null) {
    if (!Labels.isAskOwner(root.labels)) return yield* noAsk(id, "take back")
    if (Today.decisive(answer))
      return yield* refuse(
        `The director answered #${id} (#${answer.id}: ${Action.shown(answer.action).slice(0, 80)}): take their answer with ` +
          "answered"
      )
  }

  const reply = yield* lead.reply(id, text, replyKey)
  const done = [`reply #${reply.id}`]
  if (Labels.isAskOwner(root.labels)) {
    yield* lead.label(id, { unset: ["ask"], if: { ask: "owner" } })
    done.push("ask=owner off")
  }
  if (task.state === "blocked") {
    const held = Today.holdWords(task.blocked)
    const own = Domain.Hold.guards.Decision(task.blocked)
    const newHold = yield* heldSince(root, before)
    if (newHold) done.push(`left its newer hold (${held})`)
    else if (own || input.unblock === true) {
      yield* lead.unblock(id)
      done.push(own ? "unblocked (the hold was the ask's own)" : "unblocked")
    } else done.push(`kept its hold (${held})`)
  }
  return `withdrew the ask on #${id}: ${done.join(", ")}`
}, fromBoard)

export const withdraw = (input: typeof WithdrawInput.Type) => withTaskLock(input.task, withdrawOnce(input))

export const withdrawForComment = Effect.fn("Lead.withdrawForComment")(function* (
  id: BoardId,
  comment: typeof Owner.PrLine.cases.Commented.Type
) {
  const board = yield* Board
  const lead = yield* LeadBoard
  const thread = yield* board.thread(id)
  const root = thread.message
  if (
    !isOpen(root) ||
    !Today.isReview(root) ||
    Today.leadOf(root) !== lead.profile ||
    !Pr.refsOf(root.labels).prs.some(({ key }) => key === comment.pr)
  )
    return

  const events = yield* board.threadEvents(id)
  const blocked = Array.findLast(events, Domain.isBlockedEvent)
  const newer = ({ createdAt }: { readonly createdAt: string }) =>
    Option.exists(DateTime.make(createdAt), (at) => DateTime.isGreaterThan(at, comment.at))
  if (
    Option.isNone(blocked) ||
    [blocked, Array.findLast(events, Domain.setsOwnerAsk), Today.newestAsk(thread)].some((message) =>
      Option.exists(message, newer)
    )
  )
    return

  const { principal } = yield* board.me
  const times = Today.askTimes(events, root)
  if (Today.decisive(Today.answerOf(thread, principal, times))) return
  const why = `a new comment on ${comment.pr} sends it back: ${comment.url}`
  // The same withdrawal can resume after clearing ask=owner if its unblock failed.
  if (!Today.waitsOnOwner(root)) {
    const posted = yield* board.posted(withdrawKey(thread, lead.profile, principal, times, why))
    if (Option.isNone(Option.fromNullishOr(posted))) return
  }
  yield* withdrawOnce({ task: id, why, unblock: true }).pipe(
    Effect.provideService(LeadBoard, {
      ...lead,
      reply: (id, text, key) => lead.reply(id, `${text}\n\n${Owner.prLineBlock(comment)}`, key)
    })
  )
})

/** Normalize the two spellings before the block schema checks the calendar date. */
const Until = Schema.String.pipe(
  Schema.decodeTo(
    Owner.Until,
    SchemaTransformation.transform({
      decode: (raw) => {
        const text = raw.trim()
        const utc = text.endsWith(" UTC") ? text.slice(0, -4) + "Z" : text
        const iso = utc[10] === " " ? utc.slice(0, 10) + "T" + utc.slice(11) : utc
        return iso.length === 17 && iso.endsWith("Z") ? iso.slice(0, -1) + ":00Z" : iso
      },
      encode: (iso) => iso
    })
  )
)

const Dependency = Schema.String.pipe(
  Schema.decodeTo(
    BoardId,
    SchemaTransformation.transform({
      decode: (text) => (text.startsWith("#") ? text.slice(1) : text),
      encode: (id) => id
    })
  )
)

const WaitOnPrsInput = Schema.Struct({
  task,
  previous: Schema.OptionFromOptionalKey(Words.check(Schema.isMaxLength(Pr.LABEL_MAX))).pipe(
    Schema.annotateEncoded({ description: "Copy after-batch from the task, omit if absent. Keep unchanged on retry." })
  ),
  prs: Schema.NonEmptyArray(Pr.RefInput).annotate({ description: "PRs to wait on together, each as owner/repo#n" })
}).annotate({
  description:
    "Register PR waits together. The follower posts at most once per task and PR on merge or close, even across batches."
})

export const waitOnPrs = (input: typeof WaitOnPrsInput.Type) => withTaskLock(input.task, waitOnce(input))

const waitOnce = Effect.fn("Lead.wait_on_prs")(function* ({ task: id, prs, previous }: typeof WaitOnPrsInput.Type) {
  const lead = yield* LeadBoard
  const thread = yield* taskThread(id)
  const { root, task } = yield* openTask(thread)
  yield* ownTask(root, lead.profile, (other) => `it is ${other}'s to set PR waits on`)
  const refs = Array.dedupe(prs.map((ref) => ref.key))
  const after = refs.join(",")
  if (after.length > Pr.LABEL_MAX) return yield* refuse(`PRs together must fit ${Pr.LABEL_MAX} characters`)
  // The follower shrinks and finally unsets after. Keep the latest batch key across both for retries.
  const batch = key(
    "wait_on_prs",
    id,
    Option.getOrElse(previous, () => "initial"),
    ...refs.toSorted()
  )
  const current = Option.fromUndefinedOr(root.labels["after-batch"])
  const limit = "The follower posts at most once per task and PR, even across batches."
  if (Option.contains(current, batch)) return `#${id} already registered the wait on ${after}. ${limit}`
  if (!Equal.equals(current, previous)) return yield* refuse(`#${id} PR waits changed. Read the task again`)
  if (Pr.afterLeft(root.labels, []).left.length > 0) return yield* refuse(`#${id} already has an active PR wait`)
  yield* lead.label(id, {
    set: { after, "after-batch": batch },
    if: {
      after: null,
      "after-batch": Option.getOrNull(current),
      "board.task": task.state,
      wake: Labels.wake(root.labels) ?? null
    }
  })
  return `#${id} registered the wait on ${after}. ${limit}`
}, fromBoard)

export const ParkInput = Schema.Struct({
  task,
  // The park@1 block's own limits on when and after, so the tool says them.
  when: Words.check(Schema.isMaxLength(110)).annotate({
    description:
      'what it waits for, in words the app shows (about 15): "oven check", "step 2 lands", "a Start in the app"'
  }),
  until: Schema.optionalKey(
    Until.pipe(
      Schema.annotateEncoded({
        description:
          'a UTC time in the future, 2026-12-04T18:45Z or "2026-12-04 18:45 UTC": the watcher releases it then. ' +
          "Not with after"
      })
    )
  ),
  after: Schema.optionalKey(
    Schema.Array(Dependency).check(Schema.isMinLength(1), Schema.isMaxLength(10)).annotate({
      description: "task IDs (#4254 or 4254): it waits for them on the Board and turns ready when they complete"
    })
  )
})
  .check(rule((input) => input.until === undefined || input.after === undefined, "until or after, not both"))
  .annotate({
    description:
      "Park new or paused work on its trigger: your reply with a park@1 block, then a hold (until, or words alone) or " +
      "the Board's needs (after). Replaces what it waited on before."
  })

/**
 * Parks a later task on what it waits for: the lead's reply with a `park@1` block (`Parked: <words>`), and the wait.
 * For `until` (a UTC time, which the watcher releases it on) and for plain words, a `park` hold whose reason
 * says it in words; for `after`, the Board's own `needs`, no hold: the task turns ready when they
 * complete. `later=1` goes on when it is missing.
 *
 * What it waited on before is let go of before the reply, never after: a park is over once the task is unblocked or
 * made ready after its reply (`Park.current`). For `after`, the needs go on while the old hold still stands, so a
 * refused one (a cycle) leaves the task as it was; then the hold is lifted and it waits on them. For a hold, the old
 * one is lifted and old needs cleared, which leaves it ready for a moment (the Board takes no hold over another). A
 * rerun finishes what an earlier run left: the park that still stands with the same data is this one, and the reply
 * is keyed on the park before it and the data. Refused on a task a worker holds, one waiting on the director or in review, a
 * time not in the future, `until` with `after`, and an `after` task that is not open.
 */
export const park = (input: typeof ParkInput.Type) => withTaskLock(input.task, parkOnce(input))

const parkOnce = Effect.fn("Lead.park")(function* (input: typeof ParkInput.Type) {
  const board = yield* Board
  const lead = yield* LeadBoard
  const id = input.task
  const { until } = input
  const when = input.when.trim()
  if (until !== undefined && Date.parse(until) <= (yield* Clock.currentTimeMillis))
    return yield* refuse(`until ${until} is not in the future`)
  // A retry has the same key regardless of dependency order and duplicates.
  const after = input.after === undefined ? undefined : [...new Set(input.after)].sort((a, b) => Number(a) - Number(b))
  if (after?.includes(id)) return yield* refuse(`after ${after.join(",")}: other tasks' IDs, comma separated`)
  const data: Owner.Park = {
    when,
    ...(until === undefined ? {} : { until }),
    ...(after === undefined ? {} : { after })
  }

  const thread = yield* taskThread(id)
  const { root, task } = yield* openTask(thread)
  yield* ownTask(root, lead.profile, (other) => `it is ${other}'s to park`)
  if (task.state === "claimed") return yield* refuse(`#${id} is claimed: a worker holds it`)
  if (Labels.isAskOwner(root.labels))
    return yield* refuse(`#${id} waits on the director (ask=owner): take their answer or withdraw the ask first`)
  const held = task.blocked
  if (Domain.Hold.guards.Review(held)) return yield* refuse(`#${id} is in review: accept or send it back first`)
  if (Domain.Hold.guards.Decision(held)) return yield* refuse(`#${id} is held for a decision: take the answer first`)
  // Only open tasks: one that completed has nothing to wait for, and one canceled, failed or missing never completes.
  // The lead's newest park, and whether it still stands, read beside the needed tasks' states.
  const latest = Today.latestPark(thread)
  const [states, movedOn] = yield* Effect.all(
    [
      Effect.forEach(
        after ?? [],
        (need) =>
          board.thread(need).pipe(
            Effect.map((found) => found.message.task?.state),
            Effect.catchIf(
              (error) => error.code === "message_not_found",
              () => Effect.undefined
            )
          ),
        { concurrency: "unbounded" }
      ),
      latest === null ? Effect.succeed(false) : Park.movedOnSince(board, root, latest.message.id)
    ],
    { concurrency: "unbounded" }
  )
  for (const [index, named] of states.entries())
    if (named === undefined || !Domain.openTaskStates.has(named))
      return yield* refuse(`after #${after?.[index]}: it is ${named ?? "not a task"}, so it is nothing to wait for`)

  // The park that still stands: with the same data, it is this one, posted by an earlier run.
  const same = latest !== null && !movedOn && JSON.stringify(latest.park) === JSON.stringify(data)
  if (!same && Domain.Hold.guards.Question(held)) return yield* refuse(`#${id} has a worker question: answer it first`)
  const words = Today.parkWords(data)
  const done: Array<string> = []
  // Tasks first, while the old hold and needs still stand: a wait the Board refuses leaves the task as it was, and
  // not a later task that the director's start may clear the needs of.
  if (after !== undefined) yield* lead.needs(id, after)
  // later=1 before the hold is lifted: lifted for a moment below, it is a later task still, and the director's start reads it
  // parked.
  // wake= too: the watcher's unblock wakes only the lead it names.
  const missing: { readonly [label: string]: string } = {
    ...(Labels.isLater(root.labels) ? {} : { later: "1" }),
    ...(Labels.wake(root.labels) === undefined ? { wake: lead.profile } : {})
  }
  if (!Record.isEmptyReadonlyRecord(missing)) {
    yield* lead.label(id, { set: missing })
    done.push(...Object.entries(missing).map(([name, value]) => `${name}=${value}`))
  }
  // A hold set since this park stood is not this park's to lift.
  if (!same && task.state === "blocked") {
    yield* lead.unblock(id)
    done.push(`lifted its hold (${task.blocked?.words})`)
  }
  if (!same && after === undefined && task.needs.length > 0) {
    yield* lead.needs(id, [])
    done.push("cleared its needs")
  }
  const reply = same
    ? latest.message
    : yield* lead.reply(
        id,
        `Parked: ${words}\n\n${Owner.block("park", data)}`,
        key("park", id, latest?.message.id ?? "", JSON.stringify(data))
      )
  done.push(`reply #${reply.id}`)
  if (after !== undefined) done.push(`waits on ${Today.taskRefs(after)}`)
  else if (!same || task.state !== "blocked") {
    yield* lead.block(id, Domain.Hold.cases.Park.make({ words }))
    done.push(until === undefined ? "held until its trigger" : `held until ${Today.utcWords(until)}`)
  }
  return `parked #${id}: ${done.join(", ")}`
}, fromBoard)

/** The revision a rewrite of `message` names as `--base`; a message the Board gave none has no base to edit from. */
const revisionOf = (message: Domain.Message) =>
  message.revision === undefined
    ? refuse(
        `the Board gave the state note #${message.id} without its revision, so it cannot be rewritten safely: ` +
          "report it to the director rather than write over it"
      )
    : Effect.succeed(message.revision)

/** The lead's own state note in its channel: `state=current`, `wake=<profile>`. Several is an error to fix. */
const ownNote = Effect.fnUntraced(function* (channel: string, profile: string) {
  const board = yield* Board
  const notes = (yield* board.stateNotes(channel)).filter(
    (note) => !note.deleted && note.re === null && note.channel === channel && Labels.wake(note.labels) === profile
  )
  if (notes.length > 1)
    return yield* refuse(
      `${channel} has ${notes.length} state notes of ${profile} (${notes.map((note) => `#${note.id}`).join(", ")}): ` +
        "keep one, and take state=current off the others"
    )
  return notes[0]
})

/** JSON.parse's own message, which says where the JSON breaks; the Board's problem says only that it does. */
const whereJsonBreaks = (source = "") => {
  try {
    JSON.parse(source)
    return ""
  } catch (error) {
    return `: ${error instanceof Error ? error.message : String(error)}`
  }
}

/**
 * A state note's whole text from what the lead wrote: a markdown file holding one `owner-note@2` block (its own
 * notes around it), or the block's JSON alone with `notes` as the `## Lead notes` below it.
 */
export const noteText = Effect.fnUntraced(function* (file: string, notes?: string) {
  const trimmed = file.trim()
  if (trimmed.startsWith("{")) {
    const data = yield* parseJson(trimmed, "the note's JSON does not parse")
    const note = yield* decode(Owner.Note, data, Owner.noteId)
    const below = notes?.trim()
    const section = below ? (/^#{1,6}\s*lead notes\b/i.test(below) ? below : `## Lead notes\n\n${below}`) : ""
    return {
      note,
      text: section ? `${Owner.noteBlock(note)}\n\n${section}\n` : Owner.noteBlock(note),
      notesGiven: notes !== undefined
    }
  }
  if (notes !== undefined) return yield* refuse("--notes goes with a note given as JSON; a markdown note holds its own")
  const owners = findBlocks(trimmed).filter((found) => found.name?.startsWith("owner-"))
  const noteBlocks = owners.filter((found) => found.id === Owner.noteId)
  if (noteBlocks.length !== 1 || owners.length !== 1)
    return yield* refuse(
      `a state note holds exactly one top-level json#${Owner.noteId} block (not quoted, in a list or in another fence) ` +
        `and no other owner- block; this one has ${noteBlocks.length}` +
        (owners.length > noteBlocks.length ? ` and ${owners.length - noteBlocks.length} other` : "")
    )
  const found = noteBlocks[0]
  if (found?.data === undefined)
    return yield* refuse(
      `${found?.problem ?? `the ${Owner.noteId} block has no data`}${whereJsonBreaks(found?.source)}`
    )
  const note = yield* decode(Owner.Note, found.data, Owner.noteId)
  return { note, text: `${trimmed}\n`, notesGiven: true }
})

export const NoteInput = Schema.Struct({
  file: Words.annotate({
    description: "the whole note's text, not a path: markdown with one json#owner-note@2 block, or the block's JSON"
  }),
  notes: Schema.optionalKey(
    Schema.String.annotate({ description: "with a note given as JSON: the ## Lead notes below the block (markdown)" })
  ),
  base: Schema.optionalKey(
    Domain.Revision.annotate({ description: "the note's revision your draft was made from (note_show gives it)" })
  )
}).annotate({
  description:
    "Write your state note whole: post it if there is none, or rewrite it from the revision you drafted on (base). " +
    "Refused for a draft made from an older revision."
})

/**
 * Rewrites the lead's state note whole, as `text` says, keeping its labels; with no note yet, posts it with
 * `state=current` and `wake=<profile>`.
 */
export const note = Effect.fn("Lead.note")(function* (input: typeof NoteInput.Type & { readonly channel: string }) {
  const lead = yield* LeadBoard
  const { text, notesGiven } = yield* noteText(input.file, input.notes)
  const current = yield* ownNote(input.channel, lead.profile)
  if (current === undefined) {
    // A closed project's note is not current: a first note here would open the project again beside it.
    const board = yield* Board
    const open = yield* board.stateNotes(input.channel)
    const closed = yield* board.stateNotes(input.channel, "closed-project")
    if (open.length === 0 && closed.length > 0)
      return yield* refuse(`${input.channel} is closed: open it again from the app (Projects) before writing its note`)
    // One key per lead and channel, not per text: two first notes at once meet on it, and only one is posted. A
    // retired note answers to it too; then the key moves past it.
    const posted = yield* fresh(
      key("note", input.channel, lead.profile),
      (at) => lead.post(input.channel, text, { state: "current", wake: lead.profile }, at),
      (message) => !message.deleted && message.labels.state === "current"
    )
    if (posted.text.trim() !== text.trim())
      return yield* refuse(
        `another note of ${lead.profile} was posted first (#${posted.id}): read it (lead.sh note --show) and ` +
          "write yours over it with --base"
      )
    return `posted the state note of ${input.channel}: #${posted.id}`
  }
  if (current.text.trim() === text.trim()) return `the state note #${current.id} already says this`
  const revision = yield* revisionOf(current)
  if (input.base === undefined)
    return yield* refuse(
      `the state note #${current.id} exists: pass the revision you drafted from, --base ${revision} if you drafted ` +
        "from what it says now (lead.sh note --show prints it)"
    )
  if (input.base !== revision)
    return yield* refuse(
      `the state note #${current.id} changed since revision ${input.base} you drafted from (it is at ${revision}): ` +
        "read it again (lead.sh note --show) and redo your draft on it"
    )
  // A note given as its JSON alone would drop the lead's own notes below the block: say so, rather than lose them.
  if (!notesGiven && Owner.prose(current.text) !== "")
    return yield* refuse(
      `the state note #${current.id} has your notes below its block, and this rewrite has none: pass them with ` +
        "--notes FILE (an empty file drops them), or give the whole note as markdown"
    )
  yield* lead.edit(current.id, text, input.base)
  return `rewrote the state note #${current.id}`
}, fromBoard)

export const ShowInput = NoInput.annotate({
  description: "Your state note as it stands, and the revision to pass as base when you write over it."
})

export const NoteShown = Schema.Struct({ id: Schema.String, text: Schema.String, revision: Domain.Revision })

/** The lead's state note as it stands, and the revision to name as `--base` when writing over it. */
export const show = Effect.fn("Lead.show")(function* (channel: string) {
  const lead = yield* LeadBoard
  const current = yield* ownNote(channel, lead.profile)
  if (current === undefined) return yield* refuse(`no state note of ${lead.profile} in ${channel} yet`)
  return NoteShown.make({ id: current.id, text: current.text, revision: yield* revisionOf(current) })
}, fromBoard)

// --- Start: the director's `Start it` on a task ------------------------------------------------------------------

/** Why `start` will not take the director's start now, as the lead reads it. */
const startRefused = (id: BoardId, root: Domain.Message, block: Today.StartBlock): string =>
  Today.StartBlock.match(block, {
    Closed: () => `#${id} is no longer open`,
    Claimed: () => `#${id} is claimed: a worker holds it, not one this start launched`,
    Launched: () => `#${id} has a pane: check its worker first`,
    Yours: () => `#${id} waits on the director (ask=owner): take their answer or withdraw the ask first`,
    Review: () => `#${id} is in review: accept or send it back first`,
    Held: () => `#${id} is held (${root.task?.blocked?.words ?? "blocked"}): lift that first, or park it`,
    Repeats: () => `#${id} repeats: its work is a new task, part_of this one`,
    Needs: ({ ids }) => `#${id}: ${Today.waitsOn(ids)}. Start that first`
  })

/** How `start` finds and opens the worker's pane: Launch in the app, or a stand-in in tests. */
export interface Launcher {
  /** The lead's own. */
  readonly channel: Channel
  /** What each level starts a worker with (`Levels.read`). */
  readonly levels: Effect.Effect<Levels.Levels, LeadError>
  /** What is left of each program's allowance (`Allowances.read`). */
  readonly allowances: (of: ReadonlyArray<Action.Runtime>) => Effect.Effect<Allowances>
  /** Which programs are installed on this machine (`Programs.installed`). */
  readonly installed: Effect.Effect<Installed>
  /** The pane an earlier run of this start opened for the worker. */
  readonly inspect: (root: Domain.Message, worker: WorkerLaunch) => Effect.Effect<Option.Option<Pane>, LeadError>
  /** The closed launch of a finished task's worker that a follow-up resumes (`WorkerPane.follows`). */
  readonly follows: (
    earlier: BoardId,
    next: BoardId,
    profile: WorkerProfile
  ) => Effect.Effect<RecordedWorker, LeadError>
  /** Opens the worker's pane, a follow-up's resuming `follows`; when it could not, what the launch said. */
  readonly launch: (
    worker: WorkerLaunch,
    beforeOpen: Effect.Effect<void, LeadError>,
    follows: Option.Option<RecordedWorker>
  ) => Effect.Effect<void, LaunchError | LeadError, Board | LeadBoard>
}

const { runtimeName } = Action

const nonBlank = (text: string | undefined) =>
  Option.filter(Option.fromUndefinedOr(text), (value) => value.trim() !== "")

export const StartInput = Schema.Struct({
  task,
  seen: Schema.optionalKey(
    BoardId.annotate({
      description:
        "the newest message you read on this task, required once the director wrote anything but a Start or wrote after it. " +
        "If their words change or stop the start, follow them"
    })
  ),
  profile: WorkerProfile,
  part_of: partOf,
  level: Levels.Level.annotate({
    description:
      "how hard the work is, which sets the worker's CLI, model and effort. hard: review, design, research, an unknown cause, " +
      "or when unsure. normal: the brief rests on an agreed design or a found cause. simple: config, docs, small chores. " +
      "on-demand: only when the director asks for it"
  }),
  title: Schema.optionalKey(Schema.String.annotate({ description: "the worker's tab and pane title" })),
  model: Schema.optionalKey(
    Schema.String.annotate({
      description: "the worker's model, in place of the level's: name its runtime too, one the level has"
    })
  ),
  runtime: Schema.optionalKey(
    Action.Runtime.annotate({
      description:
        "the worker's CLI, only for a review, a connector only one has, or when the director said so. Left out, the level's list and what is left of each allowance decide"
    })
  ),
  brief: Schema.optionalKey(
    Schema.String.annotate({ description: "markdown: what the worker needs on top of the brief, in your reply" })
  ),
  answer: Schema.optionalKey(
    Words.annotate({
      description: "The director's own words, when they told you to start it at the terminal and not in the app"
    })
  ),
  cli: Schema.optionalKey(
    Schema.Array(Schema.Literal("--strict-mcp-config")).annotate({
      description: "arguments for the worker's CLI: --strict-mcp-config, the only one a lead passes (never its effort)"
    })
  ),
  from: Schema.optionalKey(
    BoardId.annotate({
      description:
        "a completed task of yours whose closed worker, the same profile, resumes its saved conversation on this task, " +
        "in its folder. Its level, model and CLI arguments are this call's, not the earlier ones"
    })
  )
}).annotate({
  description:
    "Launch ready work in your project. For deferred work follow the director's Start and runtime or their terminal words. " +
    "Their Start counts until its launch, whatever you reply meanwhile. Check the director's newer instructions first."
})

const startLockRefusal = "could not take its start in the state database"

export const withTaskLock = <A, E, R>(task: BoardId, step: Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.andThen(
      Effect.flatMap(Launches, (launches) => launches.startLock(task)).pipe(
        Effect.catchTags({
          SqlError: (cause) => Effect.fail(new LeadError({ message: startLockRefusal, cause })),
          SchemaError: (cause) => Effect.fail(new LeadError({ message: startLockRefusal, cause }))
        }),
        Effect.flatMap(
          Lease.match({
            Taken: () => Effect.void,
            Held: () =>
              refuse(
                `another operation on #${task} has run for 3 minutes: run this again once it ends (a stuck one lets go after 10)`
              )
          })
        )
      ),
      step
    )
  )

type Start = typeof StartInput.Type

/** The launch a follow-up of `earlier` resumes, once the Board shows it a completed task of this lead's, in the same channel. */
const followed = Effect.fnUntraced(function* (
  earlier: BoardId,
  next: BoardId,
  root: Domain.Message,
  profile: WorkerProfile,
  launcher: Launcher,
  lead: string
) {
  const board = yield* Board
  const { message: prior } = yield* board.thread(earlier)
  if (
    prior.deleted ||
    prior.re !== null ||
    prior.channel !== root.channel ||
    Labels.leadOf(prior.channel, prior.labels) !== lead
  )
    return yield* refuse(`#${earlier} is not your task in ${root.channel}`)
  if (!prior.task || !Domain.isCompleted(prior.task)) return yield* refuse(`#${earlier} is not completed`)
  return yield* launcher.follows(earlier, next, profile)
}, fromBoard)

export const start = (input: Start, launcher: Launcher) => withTaskLock(input.task, startOnce(input, launcher))

const startOnce = Effect.fn("Lead.start")(function* (input: Start, launcher: Launcher) {
  const board = yield* Board
  const lead = yield* LeadBoard
  const id = input.task
  const answer = Option.map(Option.fromUndefinedOr(input.answer), (words) => words.trim())
  const read = Option.fromUndefinedOr(input.seen)
  const [thread, me] = yield* Effect.all([taskThread(id), board.me], { concurrency: "unbounded" })
  const { root, task } = yield* openTask(thread)
  yield* ownTask(root, lead.profile, (other) => `its start is ${other}'s to take`)

  if (launcher.channel !== root.channel) return yield* refuse(`#${id} is outside your channel`)
  if (Option.exists(Option.fromNullOr(task.for), (actor) => actor !== Domain.actorOf(me.principal, input.profile)))
    return yield* refuse(`#${id} is assigned to a different profile`)
  // Their new words at the terminal follow a start already launched for.
  const given = Option.filter(
    Today.latestStart(thread, me.principal),
    (start) => Option.isNone(answer) || Option.isNone(Today.launchFor(thread, start.id))
  )
  if (Option.isSome(given) && Option.isSome(answer))
    return yield* refuse("The director already chose Start in the app. Omit answer and follow that Start")
  const instruction = Option.orElse(
    Option.map(given, (start) => [start.id]),
    () => Option.map(answer, (words) => [`terminal:${words}`, input.profile])
  )
  const staffing = Option.isNone(instruction)
  if (staffing && !Today.isOngoing(root) && (Labels.isLater(root.labels) || Today.isParked(root)))
    return yield* refuse(
      `The director has not started #${id} in the app. An answer to a decision, on this task or another, is no Start: ask them ` +
        "to press Start on this task. If they told you to start it at the terminal, pass their words as answer"
    )
  if (
    Option.exists(read, (seen) => seen !== id && !thread.replies.some((reply) => reply.id === seen && !reply.deleted))
  )
    return yield* refuse(`seen must name a message on #${id}`)
  const seen = Option.getOrElse(read, () => Option.match(given, { onNone: () => id, onSome: (start) => start.id }))
  const newer = Latest.newer(thread, seen, Latest.instructsLead(me.principal))
  if (Option.isSome(newer))
    return yield* refuse(`Read the director's newer input #${newer.value.id} on #${id} before launching`)

  // An ordinary launch belongs to the task, and an app start to the director's reply, whichever profile a retry names.
  const replyKey = Option.match(instruction, {
    onNone: () => key("launch", id),
    onSome: (start) => key("start", id, ...start)
  })
  // The key finds this profile's own launch only: the label finds one an earlier lead of the task made.
  const recorded = Option.flatMap(given, (start) => Today.launchFor(thread, start.id))
  const before = Option.isSome(recorded) ? recorded.value : yield* board.posted(replyKey)
  if (before !== null)
    return `started #${id} already: reply #${before.id}. Another worker needs the director's new Start or terminal words`

  // What the director chose with their start, where they chose it. Once they wrote again, the lead may read another choice there.
  const ownersRuntime = Option.flatMap(given, ({ start, id: reply }) =>
    start.runtime === null ||
    (input.runtime !== undefined && Option.isSome(Latest.newer(thread, reply, Latest.instructsLead(me.principal))))
      ? Option.none()
      : Option.some({ runtime: start.runtime, reply })
  )
  if (Option.isSome(ownersRuntime) && input.runtime !== undefined && input.runtime !== ownersRuntime.value.runtime)
    return yield* refuse(
      `The director chose ${runtimeName[ownersRuntime.value.runtime]} for #${id} (#${ownersRuntime.value.reply}): runtime ` +
        `${input.runtime} contradicts it. Leave runtime out, or ask them`
    )
  const follows = yield* Option.match(Option.fromUndefinedOr(input.from), {
    onNone: () => Effect.succeedNone,
    onSome: (earlier) => followed(earlier, id, root, input.profile, launcher, lead.profile).pipe(Effect.asSome)
  })
  const levels = yield* launcher.levels
  const choice: Levels.Named = {
    byDirector: Option.map(ownersRuntime, (chosen) => chosen.runtime),
    byLead: Option.orElse(Option.fromUndefinedOr(input.runtime), () => Option.map(follows, (prior) => prior.runtime)),
    // An empty one, as a tool call may send for an option it leaves out, is none.
    model: nonBlank(input.model)
  }
  const installed = yield* launcher.installed
  // A named one is not picked by what is left.
  const picked = Levels.isNamed(choice)
    ? []
    : levels[input.level].models.map(({ runtime }) => runtime).filter((runtime) => installed[runtime])
  const allowances = yield* launcher.allowances(picked)
  const { runtime, model, effort } = yield* Levels.choose(levels, input.level, choice, allowances, installed)
  if (Option.isSome(follows) && follows.value.runtime !== runtime)
    return yield* refuse(
      `#${follows.value.task}'s worker ran on ${runtimeName[follows.value.runtime]}: a follow-up resumes the same CLI`
    )
  const worker: WorkerLaunch = {
    profile: input.profile,
    task: id,
    runtime,
    model,
    title: nonBlank(input.title),
    // Last, where it wins: the level's effort is what the reply says.
    cli: [...programs[runtime].argsFrom(input.cli ?? []), ...programs[runtime].effort(effort)]
  }
  const existing = yield* launcher.inspect(root, worker)
  const launched = Option.isSome(existing)
  if (Domain.isClaimed(task) && task.claim?.actor !== Domain.actorOf(me.principal, input.profile))
    return yield* refuse(`#${id} is claimed by a different worker`)
  if (staffing && !Domain.isReady(task) && !(launched && Domain.claimedBy(task, input.profile)))
    return yield* refuse(`#${id} is ${task.state}. Launch only a ready task`)
  // Anything but a park stops it before any write; a worker holds it only when it is the one this start launched.
  const open = yield* openNeeds(board, task.needs)
  const block = Option.filter(
    Today.startBlock(root, open),
    (block) => !(launched && Today.StartBlock.isAnyOf(["Claimed", "Launched"])(block))
  )
  if (Option.isSome(block)) return yield* refuse(startRefused(id, root, block.value))

  const named = yield* requestNamed(input.part_of, root.channel)
  // The request's own task, named by itself, is no part of it.
  const request = Option.filter(named, (of) => of !== id)
  const done: Array<string> = []
  if (Option.isSome(request) && !Equal.equals(request, Labels.partOf(root.labels))) {
    yield* lead.label(id, { set: { [Labels.part]: request.value } })
    done.push(`part of #${request.value}`)
  }
  // Its needs and hold go before later=1 does: a rerun after a failure reads it parked still, so it may start it.
  if (task.needs.length > 0 && Today.isParked(root)) {
    yield* lead.needs(id, [])
    done.push(`cleared its needs (${Today.taskRefs(task.needs)})`)
  }
  if (Domain.isBlocked(task)) {
    yield* lead.unblock(id)
    done.push("unblocked")
  }
  if (Labels.isLater(root.labels)) {
    yield* lead.label(id, { unset: ["later"] })
    done.push("later=1 off")
  }
  if (Option.isSome(existing)) {
    if (!Labels.pane(root.labels)) yield* lead.label(id, { set: { pane: existing.value }, if: { pane: null } })
    const pane = Option.match(Option.fromUndefinedOr(Labels.pane(root.labels)), {
      onNone: () => "",
      onSome: (pane) => ` (${pane})`
    })
    done.push(`its worker was launched already${pane}`)
  } else {
    // File and token preparation can take long enough for another instruction or hold to arrive.
    const beforeOpen = board.thread(id).pipe(
      Effect.flatMap((current) => {
        const now = current.message
        if (
          Option.isSome(Latest.newer(current, seen, Latest.instructsLead(me.principal))) ||
          now.deleted ||
          !now.task ||
          !Domain.isReady(now.task) ||
          now.task.for !== task.for ||
          now.editedAt !== root.editedAt ||
          now.channel !== root.channel ||
          Labels.leadOf(now.channel, now.labels) !== lead.profile ||
          Labels.isLater(now.labels) ||
          Labels.isAskOwner(now.labels) ||
          Labels.pane(now.labels)
        )
          return refuse(`#${id} changed before launch. Read it again`)
        return Effect.void
      }),
      fromBoard
    )
    yield* launcher.launch(worker, beforeOpen, follows).pipe(
      Effect.catchTag("LaunchError", (error) => {
        const said = [...error.notes, error.sentence].join("\n").trim()
        const before = done.length > 0 ? `Done before it: ${done.join(", ")}. ` : ""
        return refuse(
          `launching ${worker.profile} on ${runtimeName[runtime]} failed: ${said}. ${before}` +
            "Fix it and call launch_worker again with the same input"
        )
      })
    )
    done.push(`launched ${input.profile} on ${runtimeName[runtime]}`)
  }

  const runs = `${runtimeName[runtime]}, ${input.level}: ${Option.getOrElse(worker.model, () => "default model")}, ${effort} effort`
  const resumes = Option.map(follows, (prior) => `It resumes its conversation from #${prior.task}.`)
  const reason = Array.head(levels[input.level].models).pipe(
    Option.filter((first) => !Levels.isNamed(choice) && first.runtime !== runtime),
    Option.map((first) => {
      const known = allowances[first.runtime]
      if (Option.isNone(known)) return `${runtimeName[first.runtime]} did not answer: it may be missing or signed out.`
      return Option.match(nearlyUsed(known.value), {
        onNone: () => `${runtimeName[runtime]} first: more of its week would go to waste.`,
        onSome: ({ left }) => `${runtimeName[first.runtime]} has ${Math.round(left)}% left.`
      })
    })
  )
  const head = [`Started: ${input.profile} on ${runs}.`, ...Array.getSomes([reason, resumes])].join(" ")
  const terminal = Option.map(answer, (words) => `Started at the terminal: ${words}`)
  const text = [...Option.toArray(terminal), head, ...Option.toArray(nonBlank(input.brief?.trim()))].join("\n\n")
  const labels = Option.match(given, { onNone: () => ({}), onSome: (start) => ({ [Labels.start]: start.id }) })
  const reply = yield* lead.reply(id, text, replyKey, { labels })
  done.push(`reply #${reply.id}`)
  return `started #${id}: ${done.join(", ")}`
}, fromBoard)

export const AcceptInput = Schema.Struct({
  task,
  result: Words.annotate({
    description:
      'the result in one line, in words the director would use: "Merged: a failed upload is tried again by itself"'
  })
}).annotate({
  description:
    "Accept a worker's result on one of your tasks: take over any worker claim and complete it as the lead. " +
    "For a task that waits on the director (ask=owner), take their answer with answered and complete. Both then remove the task's " +
    "clean checkouts and say which stay and why: accept again retries those."
})

/** What stops `accept`, checked without a write: `land` on the director's standing go checks it before it merges. */
export const acceptable = Effect.fnUntraced(function* (thread: Domain.Thread) {
  const lead = yield* LeadBoard
  yield* ownTask(thread.message, lead.profile, (other) => `${other} accepts its results`)
  const { root, task } = yield* openTask(thread)
  if (Labels.isAskOwner(root.labels))
    return yield* refuse(
      `#${root.id} waits on the director (ask=owner): take their answer first, with land for a PR, else answered with complete`
    )
  return { task, held: yield* completable(root, task) }
})

/**
 * The lead accepts a worker's result: the task's hold lifted (a review, or any other) and the task completed with
 * `result`, as the lead, so the worker is not woken. A task that waits on the director is `answered`'s, which checks
 * their answer. A rerun finishes the completion or finds it done.
 */
const acceptOnce = Effect.fn("Lead.accept")(function* (input: typeof AcceptInput.Type) {
  const id = input.task
  const result = input.result.trim()
  const thread = yield* taskThread(id)
  const completed = Option.filter(Option.fromNullishOr(thread.message.task), Domain.isCompleted)
  if (Option.isSome(completed)) return `#${id} is completed already: ${completed.value.result ?? ""}`
  const { task, held } = yield* acceptable(thread)
  const finished = yield* finishTask(id, task, held, result)
  const hold = Domain.isBlocked(finished) ? `its hold lifted (${Today.holdWords(finished.blocked)}), ` : ""
  return `accepted #${id}: ${hold}completed`
}, fromBoard)

export const accept = (input: typeof AcceptInput.Type) =>
  thenClear(input.task, withTaskLock(input.task, acceptOnce(input)))

/** Makes a checkout for a worker's own task, or the one its lead named. After the task ends nothing would clear it. */
export const makeCheckout = Effect.fn("Lead.makeCheckout")(function* (
  workers: Option.Option<BoardId>,
  input: typeof Checkouts.MakeInput.Type
) {
  const task = Option.orElse(workers, () => input.task)
  if (Option.isNone(task)) return yield* refuse("name the task the checkout is for")
  const board = yield* Board
  const lead = yield* LeadBoard
  const thread = yield* board.thread(task.value)
  const { root } = yield* openTask(thread)
  if (Option.isNone(workers)) yield* ownTask(root, lead.profile, () => "make checkouts for your own tasks")
  return yield* Checkouts.make(task.value, input)
}, fromBoard)

/** Each lead step's input, by the name its MCP tool will have. */
export const LeadInputs = {
  ask_owner: AskInput,
  answered: AnsweredInput,
  withdraw: WithdrawInput,
  note_show: ShowInput,
  note_write: NoteInput,
  launch_worker: StartInput,
  resume_worker: WorkerPane.ResumeInput,
  close_worker: WorkerPane.CloseInput,
  wait_on_prs: WaitOnPrsInput,
  park: ParkInput,
  accept: AcceptInput,
  make_checkout: Checkouts.MakeInput
} as const
