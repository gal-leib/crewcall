/**
 * A worker's Board steps, each done whole as the worker's profile on the task its launch names, as the MCP
 * endpoint serves them beside the `board` CLI. A worker never completes its task: the lead does
 * (`LeadSteps.accept`).
 *
 * A worker's steps take no task and no profile: both are its launch's. `task` and `claim` hand back a round, the
 * task's claim epoch (each claim raises it), which `submit` and `ask_lead` carry: a retry after a call cut off adds
 * only what is missing, and a late one, after the task moved on, holds nothing. The writes a claim makes (the claim,
 * the hold, failing) go through the board CLI (`Claims`), so the watcher renews the claim; replies and
 * labels as the worker's profile (`LeadBoard`). Files stay on the CLI: `board reply --attach` in the pane, and
 * `submit` names that reply.
 */
import { Action, Board, type BoardError, Domain, Labels, Latest, Owner, Pr, Today } from "@orchestration/core"
import { State } from "@orchestration/core/State"
import type { Token } from "@orchestration/core/state/Launches"
import { Array, Effect, Option, Result, Schema } from "effect"
import * as Checkouts from "./Checkouts.ts"
import { type ClaimError, Claims } from "./Claims.ts"
import { LeadBoard } from "./LeadBoard.ts"
import { withTaskLock } from "./LeadSteps.ts"
import { BoardId, fromBoard, isBoardId, keysOf, LeadError, NoInput, oneOf, refuse, Words } from "./StepInputs.ts"
import * as SubmitChecks from "./SubmitChecks.ts"

const round = Schema.String.check(Schema.isPattern(/^\d+$/u)).annotate({
  description: "the round task or claim gave you, a number: the claim this step belongs to"
})

const seen = BoardId.annotate({
  description:
    "the newest message you have read on your task (task gives it as newest): refused while a newer post of your " +
    "lead's or the director's is there"
})

export const TaskInput = Schema.Struct({
  after: Schema.optionalKey(
    BoardId.annotate({ description: "the newest message you have read: only what came after it" })
  )
}).annotate({
  description:
    "Your task: its brief, where it stands, the replies after the message you name (all of them without one), the " +
    "newest message's ID, and the round. Without after, a part also has request, what it serves, and standing, its " +
    "lead's notes. A lead may quote the director: check who is quoted. `board read` the request for what was asked, and " +
    "its other parts for answers there."
})

export const ClaimInput = NoInput.annotate({
  description: "Claim your task, as the watcher renews it while your pane lives; gives the round."
})

export const ReplyInput = Schema.Struct({
  text: Words.annotate({ description: "markdown: what you did, the command, its result" }),
  thread: Schema.optionalKey(
    BoardId.annotate({ description: "another thread of your channel to reply in; your task's without it" })
  )
}).annotate({
  description:
    "Reply on your task, or in another thread of your channel. A reply wakes your lead only if it mentions them. Files go with `board reply --attach`, from your pane."
})

export const SubmitInput = Schema.Struct({
  round,
  seen,
  check: Words.annotate({ description: "what the lead should check: the review hold's reason" }),
  result: Schema.optionalKey(
    Words.annotate({
      description: "markdown: what exists now, the PR link and the command that shows it; posted as your reply"
    })
  ),
  reply: Schema.optionalKey(
    BoardId.annotate({
      description:
        "instead of result: your reply on this task that holds the result with its files (board reply --attach)"
    })
  ),
  checks: Schema.OptionFromOptionalKey(SubmitChecks.ChecksInput)
})
  .check(oneOf("result", "reply"))
  .annotate({
    description:
      "Submit your result for review: the result (or the reply that holds it), then the task held (kind review) " +
      "for the lead. Give result or reply, not both. Track your PR (track_pr) first: checks reports every check the " +
      `repos of your task's pr= list (their ${SubmitChecks.FILE}), and a result missing one is refused.`
  })

export const AskLeadInput = Schema.Struct({
  round,
  seen,
  question: Words.annotate({ description: "the question, in a line: the hold's reason" }),
  recommendation: Words.annotate({ description: "what you would do, and why" }),
  details: Schema.optionalKey(Schema.String.annotate({ description: "markdown: what the lead needs to decide" }))
}).annotate({
  description:
    "Ask the lead a question you are blocked on: a reply with it and your recommendation, then the task held " +
    "(kind question) until the answer. Your claim ends; the answer wakes you."
})

export const TrackPrInput = Schema.Struct({
  // The follower's own reading of a pr= ref, so it follows every one this takes.
  pr: Pr.RefInput.pipe(Schema.annotateEncoded({ description: "the PR you opened: owner/repo#n" }))
}).annotate({
  description: "Add a PR to your task's pr= label, so the PR follower tells you and the lead about it."
})

export const FailInput = Schema.Struct({
  reason: Words.annotate({ description: "why you cannot finish it" })
}).annotate({
  description: "Fail your task: you cannot finish it."
})

/** Each worker step's input, by the name its MCP tool will have. */
export const WorkerInputs = {
  task: TaskInput,
  claim: ClaimInput,
  reply: ReplyInput,
  submit: SubmitInput,
  ask_lead: AskLeadInput,
  track_pr: TrackPrInput,
  fail: FailInput,
  make_checkout: Checkouts.MakeInput
} as const

/** The task a worker's launch names, and its channel. */
export interface Worker {
  readonly task: string
  readonly channel: string
}

/** A reply as `task` shows it. */
export const Reply = Schema.Struct({
  id: Schema.String,
  by: Schema.String,
  at: Schema.String,
  text: Schema.String,
  files: Schema.optionalKey(Schema.Array(Schema.String))
})

/** What `task` answers. */
export const TaskView = Schema.Struct({
  task: Schema.String,
  channel: Schema.String,
  brief: Schema.String,
  /** The request it serves (`part=`) with the director's words there since, and the lead's notes; or why not. */
  request: Schema.optionalKey(Schema.Array(Reply)),
  standing: Schema.optionalKey(Reply),
  unread: Schema.optionalKey(Schema.String),
  /** Where it stands, in a line. */
  state: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  /** The claim in force, when it is yours: what submit and ask_lead carry. */
  round: Schema.optionalKey(Schema.String),
  /** The newest message's ID: the `after` of your next read. */
  newest: Schema.String,
  replies: Schema.Array(Reply)
})

/** A write's key: the same step with the same parts gives the same key, so a rerun writes nothing new. */
const key = keysOf("worker")

const claimRefused = (error: ClaimError) => new LeadError({ message: `the Board refused: ${error.message}` })

const isMine = (task: Domain.Task | null | undefined, profile: string) =>
  task?.state === "claimed" && Domain.claimedBy(task, profile)

/** The round the task is in for `profile`: its epoch while the claim is the worker's. */
const roundOf = (task: Domain.Task | null | undefined, profile: string) =>
  isMine(task, profile) && task?.epoch !== undefined ? String(task.epoch) : undefined

const stateWords = (task: Domain.Task | null | undefined, profile: string): string => {
  if (!task) return "not a task"
  switch (task.state) {
    case "claimed":
      return isMine(task, profile)
        ? `claimed by you, round ${task.epoch ?? "?"}${task.claim?.until ? `, until ${task.claim.until}` : ""}`
        : `claimed by ${task.claim?.actor ?? "someone else"}`
    case "blocked":
      return `held, ${Today.holdWords(task.blocked)}`
    case "waiting":
      return `waiting for ${Today.taskRefs(task.needs)}`
    case "ready":
      return "ready: claim it"
    case "completed":
      return `completed: ${task.result ?? ""}`
    default:
      return `${task.state}: ${task.reason ?? ""}`
  }
}

/** Who wrote a message. One with no profile is surely the director's only from the app: an agent may have left its own out. */
const authorOf = (message: Domain.Message) =>
  message.by.profile ??
  `${message.by.principal} (${Action.of(message) === null ? "the Board's owner, no profile" : "the director, from the app"})`

/** Refuses while the task holds a post of the lead's or the director's newer than `seen`: the worker reads it first. */
const readLatest = Effect.fnUntraced(function* (thread: Domain.Thread, seen: string) {
  const board = yield* Board
  const { principal } = yield* board.me
  const found = Latest.newer(thread, seen, Latest.instructsWorker(thread.message, principal))
  if (Option.isSome(found))
    return yield* refuse(
      `#${found.value.id} from ${authorOf(found.value)} is newer than #${seen}, the newest you read: read it ` +
        `(task after=${seen}), fold it in, and send again with seen=${found.value.id}. Nothing was written`
    )
})

/** The worker's task, which must be one. */
const taskThread = Effect.fnUntraced(function* (worker: Worker) {
  const board = yield* Board
  const thread = yield* board.thread(worker.task)
  const task = thread.message.task
  if (!task || thread.message.re !== null) return yield* refuse(`#${worker.task} is not a task`)
  return { thread, task }
})

const replyOf = (message: Domain.Message): typeof Reply.Type => ({
  id: message.id,
  by: authorOf(message),
  at: message.createdAt,
  text: message.text,
  ...(message.attachments?.length ? { files: message.attachments.map((file) => `${file.name} (${file.id})`) } : {})
})

const longest = 2000

/** The request a task serves, with the director's answers there, in the app or at the terminal, and its lead's notes. */
const background = Effect.fnUntraced(function* ({ channel, labels }: Domain.Message) {
  const board = yield* Board
  const part = Labels.partOf(labels)
  if (Option.isNone(part)) return {}
  const reads = [board.me, board.thread(part.value), board.stateNotes(channel)] as const
  const read = yield* Effect.all(reads, { concurrency: "unbounded" }).pipe(Effect.timeout("3 seconds"), Effect.option)
  if (Option.isNone(read)) return { unread: `request #${part.value} or the lead's notes could not be read` }
  const [{ principal }, { message: root, replies }, notes] = read.value
  const isBy = ({ by }: Domain.Message, lead: string) => by.profile === lead && by.principal === principal
  // Their words at the terminal are in the lead's reply: its block's, as the text around it can be edited.
  const answerOf = (message: Domain.Message) =>
    (message.re !== null && isBy(message, Today.leadOf(root)) ? Owner.closureOf(message) : Option.none()).pipe(
      Option.filter(Owner.AskClosure.guards.terminal),
      Option.map(({ words }) => `Answered at the terminal:\n\n${words}`),
      Option.orElse(() => Option.map(Option.fromNullOr(Action.ownersOf(message, principal)), Action.shown))
    )
  const said = (message: Domain.Message): typeof Reply.Type => {
    const text = Option.getOrElse(answerOf(message), () => Owner.prose(message.text))
    const points = Array.fromIterable(text)
    const cut = `… (cut at ${longest} of ${points.length} characters: \`board read ${message.id}\` has the rest)`
    const short = points.length > longest ? points.slice(0, longest).join("") + cut : text
    return { ...replyOf(message), at: message.editedAt ?? message.createdAt, text: short }
  }
  const lead = Labels.leadOf(channel, labels)
  const own = notes.filter((note) => isBy(note, lead) && Option.contains(Today.noteLead(note), lead))
  const note = Option.fromUndefinedOr(Today.currentNotes(own).get(channel))
  const answers = replies.filter((reply) => !reply.deleted && Option.isSome(answerOf(reply)))
  return {
    request: [...(root.deleted ? [] : [root]), ...answers.slice(-10)].map(said),
    ...(answers.length > 10 ? { unread: `${answers.length - 10} earlier answers: \`board read ${root.id}\`` } : {}),
    ...Option.match(note, { onNone: () => ({}), onSome: (found) => ({ standing: said(found) }) })
  }
})

/** Your task: the brief, where it stands, the replies after `after`, the newest message's ID, and the round. */
export const view = Effect.fn("Worker.task")(function* (input: typeof TaskInput.Type, worker: Worker) {
  const { profile } = yield* LeadBoard
  const { thread, task } = yield* taskThread(worker)
  const root = thread.message
  const after = input.after === undefined ? 0 : Number(input.after)
  const round = roundOf(task, profile)
  const served = input.after === undefined ? yield* background(root) : {}
  return {
    task: root.id,
    channel: root.channel,
    brief: root.text,
    ...served,
    state: stateWords(task, profile),
    labels: root.labels,
    ...(round === undefined ? {} : { round }),
    newest: thread.replies.at(-1)?.id ?? root.id,
    replies: thread.replies.filter((reply) => !reply.deleted && Number(reply.id) > after).map(replyOf)
  } satisfies typeof TaskView.Type
}, fromBoard)

/** Claims the task through the board CLI, so the watcher renews it; claimed by the worker already, that round. */
export const claim = Effect.fn("Worker.claim")(function* (worker: Worker) {
  const { profile } = yield* LeadBoard
  const { task } = yield* taskThread(worker)
  const round = roundOf(task, profile)
  if (round !== undefined) return `#${worker.task} is yours already: round ${round}`
  const claims = yield* Claims
  const epoch = yield* Effect.mapError(claims.claim(worker.task), claimRefused)
  return `claimed #${worker.task}: round ${epoch}`
}, fromBoard)

/**
 * A reply on the task, or in another thread of the worker's channel. A reply of unknown outcome is read back first:
 * when the thread's newest message is the worker's and says the same, that is the reply, and nothing is posted again.
 */
export const reply = Effect.fn("Worker.reply")(function* (
  input: typeof ReplyInput.Type,
  worker: typeof Token.cases.worker.Type
) {
  const board = yield* Board
  const destination = Option.getOrElse(Option.fromUndefinedOr(input.thread), () => worker.task)
  // A reply ID can name another thread. Lock only its root, then reread the destination under that lease.
  if (destination === worker.task) return yield* withTaskLock(worker.task, replyAt(worker.task, input, worker))
  const thread = yield* board.thread(destination)
  const id = thread.message.id
  if (!isBoardId(id)) return yield* refuse("Invalid reply destination")
  return yield* withTaskLock(id, replyAt(id, input, worker))
}, fromBoard)

const replyAt = Effect.fnUntraced(function* (
  id: BoardId,
  input: typeof ReplyInput.Type,
  worker: typeof Token.cases.worker.Type
) {
  const lead = yield* LeadBoard
  const board = yield* Board
  const other = yield* Effect.when(board.thread(id), Effect.succeed(id !== worker.task))
  // Read the source last, even on a resend. A reassignment or close after its check can still
  // race the post because the Board write cannot be conditioned on these Board and SQLite reads.
  const { principal } = yield* board.me
  const actor = Domain.actorOf(principal, worker.profile)
  const { thread: source, task } = yield* taskThread(worker)
  const thread = Option.getOrElse(other, () => source)
  const root = thread.message
  if (root.channel !== worker.channel)
    return yield* refuse(`#${root.id} is in ${root.channel}: reply in your own channel, ${worker.channel}`)
  if (
    source.message.id !== worker.task ||
    source.message.deleted ||
    source.message.channel !== worker.channel ||
    !Domain.openTaskStates.has(task.state) ||
    Option.exists(Option.fromNullOr(task.for), (reserved) => reserved !== actor) ||
    (Domain.isClaimed(task) && !Option.exists(Option.fromNullishOr(task.claim), (claim) => claim.actor === actor))
  )
    return yield* refuse(`#${worker.task} is no longer open to you`)
  const { launches } = yield* State
  const open = yield* launches
    .openForTask(worker.task)
    .pipe(Effect.mapError((cause) => new LeadError({ message: "cannot verify the worker's launch", cause })))
  const matches = open.filter((row) => row.env.BOARD_URL === worker.board)
  const current = Array.head(matches)
  if (
    matches.length !== 1 ||
    Option.isNone(current) ||
    current.value.profile !== worker.profile ||
    current.value.channel !== worker.channel ||
    !Option.contains(Labels.paneOf(source.message.labels), current.value.block) ||
    Option.isSome(current.value.closing_at) ||
    !Option.contains(current.value.token_hash, worker.hash)
  )
    return yield* refuse(`#${worker.task} has no matching open launch for this token`)
  const last = [root, ...thread.replies].findLast((message) => !message.deleted)
  if (last?.by.profile === lead.profile && last.text.trim() === input.text.trim()) return `posted already: #${last.id}`
  const posted = yield* lead.reply(root.id, input.text, key("reply", root.id, last?.id ?? "", input.text))
  return `replied #${posted.id} on #${root.id}`
})

/**
 * A time the round the task is in had begun by: its newest claim, or, when that is older than the newest events the
 * Board gives (a long round's renewals), the oldest of them.
 */
const roundBegunBy = Effect.fnUntraced(function* (id: string) {
  const events = yield* (yield* Board).threadEvents(id)
  return (events.findLast((event) => event.type === "task.claimed") ?? events[0])?.createdAt
})

/**
 * A write with the claim: true once written. One the CLI refused that the task shows landed anyway (a write whose
 * answer was lost, or a resend's) is no error: false.
 */
const claimWrite = Effect.fnUntraced(function* (
  worker: Worker,
  write: Effect.Effect<void, ClaimError>,
  landed: (task: Domain.Task | null | undefined) => boolean
) {
  const wrote = yield* Effect.result(write)
  if (Result.isSuccess(wrote)) return true
  if (landed((yield* (yield* Board).thread(worker.task)).message.task)) return false
  return yield* claimRefused(wrote.failure)
})

/**
 * A reply, then the claim's hold: `submit` and `ask_lead`. At `round` with the claim the worker's, the reply (keyed
 * by the round, so a resend finds it) and the hold: the reply's ID. Held already at `round` with `kind`, an earlier
 * send did both: nothing new, and no ID. Any other round or state: refused, nothing written.
 */
const replyThenHold = Effect.fnUntraced(function* <R>(
  worker: Worker,
  round: string,
  hold: Domain.PurposeHold,
  reply: (thread: Domain.Thread) => Effect.Effect<Domain.Message, LeadError | BoardError, R>
) {
  const { profile } = yield* LeadBoard
  const { thread, task } = yield* taskThread(worker)
  const heldAt = (task: Domain.Task | null | undefined) =>
    task?.state === "blocked" &&
    String(task.epoch) === round &&
    task.blocked != null &&
    Domain.samePurpose(task.blocked, hold)
  if (heldAt(task)) return undefined
  if (roundOf(task, profile) !== round)
    return yield* refuse(
      `round ${round} is over: #${worker.task} is ${stateWords(task, profile)}. Nothing was written; read your task ` +
        "for where it stands"
    )
  const posted = yield* reply(thread)
  yield* claimWrite(worker, (yield* Claims).block(worker.task, hold), heldAt)
  return posted.id
})

/**
 * Submits the result for review: the result as a reply (or the worker's own reply that holds it, posted this round
 * with `board reply --attach`), then the task held with kind `review` on `<check>` for the lead. Before the first
 * write, every check the repos of the task's `pr=` list must be in `checks` (`SubmitChecks`); the report goes after
 * the result, or, with `reply`, in a reply of its own. A resend whose report landed already is not checked again.
 */
export const submit = Effect.fn("Worker.submit")(function* (input: typeof SubmitInput.Type, worker: Worker) {
  const lead = yield* LeadBoard
  const hold = Domain.Hold.cases.Review.make({ words: input.check.trim() })
  const reported = Option.getOrElse(input.checks, () => [])
  const checked = Option.map(Option.liftPredicate(reported, Array.isReadonlyArrayNonEmpty), SubmitChecks.section)
  const id = yield* replyThenHold(worker, input.round, hold, (thread) =>
    Effect.gen(function* () {
      yield* readLatest(thread, input.seen)
      const begun = yield* Effect.cached(Effect.map(roundBegunBy(worker.task), Option.fromUndefinedOr))
      /** Whether `reply` is the worker's, posted since this round began (`since`). */
      const ofRound = (since: Option.Option<string>) => (reply: Domain.Message) =>
        !reply.deleted &&
        reply.by.profile === lead.profile &&
        Option.exists(since, (at) => Date.parse(reply.createdAt) >= Date.parse(at))
      /** Refuses a report short of the lists, unless an earlier send of this round posted `posting`. */
      const meetsLists = Effect.fnUntraced(function* (posting: Option.Option<string>) {
        const same = thread.replies.filter((reply) => Option.contains(posting, reply.text))
        if (Array.isReadonlyArrayNonEmpty(same)) {
          const since = yield* begun
          if (same.some(ofRound(since))) return
        }
        const lists = yield* SubmitChecks.listsOf(thread.message.labels)
        const found = SubmitChecks.gaps(reported, lists)
        if (Array.isReadonlyArrayNonEmpty(found)) return yield* refuse(SubmitChecks.refusal(found))
      })
      if (input.result !== undefined) {
        const text = [input.result.trim(), ...Option.toArray(checked)].join("\n\n")
        yield* meetsLists(Option.some(text))
        return yield* lead.reply(worker.task, text, key("submit", worker.task, input.round, text))
      }
      const named = thread.replies.find((reply) => reply.id === input.reply && !reply.deleted)
      if (named === undefined) return yield* refuse(`#${input.reply} is not a reply on your task #${worker.task}`)
      if (named.by.profile !== lead.profile)
        return yield* refuse(`#${named.id} is ${authorOf(named)}'s, not yours: submit your own reply`)
      const since = yield* begun
      if (!ofRound(since)(named))
        return yield* refuse(
          `#${named.id} is not known to be posted since your claim of round ${input.round}: post this round's ` +
            "result and name it"
        )
      yield* meetsLists(checked)
      yield* Option.match(checked, {
        onNone: () => Effect.void,
        onSome: (words) =>
          lead.reply(worker.task, words, key("submit-checks", worker.task, input.round, named.id, words))
      })
      return named
    })
  )
  return id === undefined
    ? `submitted already in round ${input.round}: #${worker.task} is held for review`
    : `submitted #${worker.task} for review: reply #${id}, held for review (${hold.words})`
}, fromBoard)

/** Asks the lead: the question and the recommendation as a reply, then the task held with kind `question` on it. */
export const askLead = Effect.fn("Worker.ask_lead")(function* (input: typeof AskLeadInput.Type, worker: Worker) {
  const lead = yield* LeadBoard
  const question = input.question.trim()
  const text = [
    `**Question:** ${question}`,
    `**Recommendation:** ${input.recommendation.trim()}`,
    input.details?.trim()
  ]
    .filter(Boolean)
    .join("\n\n")
  const id = yield* replyThenHold(worker, input.round, Domain.Hold.cases.Question.make({ words: question }), (thread) =>
    Effect.andThen(
      readLatest(thread, input.seen),
      lead.reply(worker.task, text, key("ask_lead", worker.task, input.round, text))
    )
  )
  return id === undefined
    ? `asked already in round ${input.round}: #${worker.task} is held on your question`
    : `asked the lead on #${worker.task}: reply #${id}, held on your question; the answer wakes you`
}, fromBoard)

/** Fails the task with the worker's claim: the worker cannot finish it. A resend says it is failed already. */
export const fail = Effect.fn("Worker.fail")(function* (input: typeof FailInput.Type, worker: Worker) {
  const claims = yield* Claims
  const wrote = yield* claimWrite(worker, claims.fail(worker.task, input.reason), (task) => task?.state === "failed")
  return wrote ? `failed #${worker.task}` : `#${worker.task} is failed already`
}, fromBoard)

/** Adds a PR to the task's `pr=` (or its `pr.<n>`), once. */
export const trackPr = Effect.fn("Worker.track_pr")(function* (input: typeof TrackPrInput.Type, worker: Worker) {
  const lead = yield* LeadBoard
  const ref = input.pr
  const { thread } = yield* taskThread(worker)
  const change = Pr.prAdded(thread.message.labels, ref)
  if (change === undefined) return `#${worker.task} has pr=${ref.key} already`
  yield* lead.label(worker.task, change)
  return `labelled #${worker.task} ${Object.entries(change.set)
    .map(([label, value]) => `${label}=${value}`)
    .join(" ")}`
}, fromBoard)
