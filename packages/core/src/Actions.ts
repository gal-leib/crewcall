/**
 * The director's actions from the app, written to the Board as one message each.
 *
 * An action on an ask is a reply on its task, and so is a note about any
 * task; Tell the lead is a new thread in the project's channel, labelled
 * `wake=<lead>`. All are written as the Board's owner and mention the lead,
 * so its `wake.sh` wakes. The app never changes a task's state: the lead
 * acts on the reply.
 *
 * The server checks each action against the Board as it is now, not as the
 * page last saw it, and each carries a client ID, so a retry never posts
 * twice.
 */
import { Context, Effect, Layer, Option } from "effect"
import type { Action } from "./Action.ts"
import * as ActionText from "./Action.ts"
import { ActionRejected, ActionStale, type SendAction, type Sent } from "./ActionRequest.ts"
import * as AskHistory from "./AskHistory.ts"
import { Board, type BoardError } from "./Board.ts"
import { actorOf, type Thread } from "./Domain.ts"
import * as Owner from "./Owner.ts"
import { NotFound } from "./Pages.ts"
import { sameAskVersion } from "./Question.ts"
import * as Today from "./Today.ts"

/** The longest option name the director can pick (`Owner.optionLimit`). */
export const optionLimit = Owner.optionLimit
/** The longest message the app writes. */
export const messageLimit = 10_000

/** The options an action picks: one for a decision or an accept with a choice, one per question for `Decisions`. */
const optionsOf = (action: Action): ReadonlyArray<string> =>
  action._tag === "Decisions"
    ? action.options
    : (action._tag === "Decision" || action._tag === "Accept") && action.option !== null
      ? [action.option]
      : []

/** Checks an action's shape before anything is read or written. */
export const validate = (request: SendAction): ActionRejected | null => {
  const { action } = request
  const text = ActionText.wordsOf(action) ?? ""
  const needsText = !ActionText.Action.isAnyOf(["Decision", "Decisions", "Accept", "Start"])(action)
  if (request.id.trim().length === 0 || request.id.length > 100)
    return new ActionRejected({ message: "The action has no usable ID." })
  if (needsText && text.length === 0) return new ActionRejected({ message: "Write what you want to say first." })
  const options = optionsOf(action)
  if (
    (action._tag === "Decision" || action._tag === "Decisions") &&
    (options.length === 0 || options.some((option) => option.trim().length === 0))
  )
    return new ActionRejected({ message: "Pick an option." })
  // An option shows on one line, in the label above the director's words.
  if (options.some((option) => /[\r\n]/.test(option))) return new ActionRejected({ message: "An option is one line." })
  if (options.some((option) => option.length > optionLimit))
    return new ActionRejected({ message: "That option name is too long." })
  // A note goes on a task or, with none, starts a thread; every other action answers a task.
  if (action._tag !== "NoteFromOwner" && request.task === null)
    return new ActionRejected({ message: "Which task is this for?" })
  if (ActionText.format({ action, mention: null }).length > messageLimit)
    return new ActionRejected({ message: "That is too long for one Board message." })
  return null
}

const decides = new Set<Action["_tag"]>(["Decision", "Decisions", "DecisionInWords", "QuestionFirst"])
const reviews = new Set<Action["_tag"]>(["Accept", "SendBack", "QuestionFirst"])

/**
 * Whether an answer (a decision, or a review's verdict) still fits the ask as the Board has it now: the task
 * waits on the director, no answer of theirs waits on the lead, the action is one for
 * its kind, a picked option is one the lead offers, and the lead has not
 * written since the director looked (`seen`).
 */
export const eligible = (
  thread: Thread,
  owner: string,
  request: SendAction,
  times?: Partial<Today.AskTimes>
): ActionRejected | ActionStale | null => {
  const root = thread.message
  if (!Today.waitsOnOwner(root)) return new ActionStale({ message: "This no longer waits on you." })
  if (Today.decisive(Today.answerOf(thread, owner, times)))
    return new ActionStale({ message: "You already answered this; it waits for the lead." })
  const kind = Today.kindOf(root)
  const tag = request.action._tag
  if ((kind === "decision" && !decides.has(tag)) || (kind === "review" && !reviews.has(tag)))
    return new ActionRejected({
      message: kind === "review" ? "This is a review: accept it or send it back." : "This is a decision, not a review."
    })
  const picked = optionsOf(request.action)
  if (picked.length > 0) {
    // One pick per question, each one of its own question's options; a review's choice is one question.
    const asked = kind === "decision" ? Today.leadAsked(thread, times?.reasked) : Option.none()
    const questions =
      kind === "decision"
        ? Option.match(asked, { onNone: () => [], onSome: (ask) => ask.questions })
        : Option.toArray(Today.choiceOf(thread))
    const several = ActionText.Action.guards.Decisions(request.action)
    if (questions.length > 1 && !several)
      return new ActionRejected({ message: `This ask has ${questions.length} questions: pick one option for each.` })
    if ("askVersion" in request) {
      const currentVersion = Option.exists(asked, (ask) => sameAskVersion(ask.version, request.askVersion))
      if (!currentVersion || picked.length !== questions.length)
        return new ActionStale({ message: "The lead's questions have changed: read them again." })
    }
    const offered = (i: number) => questions[i]?.options.map((o) => o.name) ?? []
    if (picked.some((option, i) => !offered(i).includes(option)))
      return new ActionStale({ message: "The lead's options have changed: read them again." })
  }
  // Picks alone answer their questions, whatever else the thread says; words were written for the thread as it was.
  if (!ActionText.Action.guards.Decisions(request.action) || request.action.note !== null) {
    if (
      !("responseVersion" in request) ||
      !Today.sameResponse(request.responseVersion, Today.responseVersion(thread, times?.reasked ?? null))
    )
      return new ActionStale({ message: "The thread changed. Review the latest ask before sending again." })
  }
  if (request.seen !== null) {
    const reply = thread.replies.findLast((reply) => !reply.deleted && !Today.isQuestion(reply))
    const newest = reply?.createdAt ?? root.createdAt
    if (newest > request.seen) return new ActionStale({ message: "The lead wrote since you looked: read it first." })
  }
  return null
}

/**
 * Whether a note about a task can still go: always, on any task, unless its
 * lead (or the director, by hand) wrote since the director looked, when their note may
 * already be answered. A worker's reports do not hold it back: a working task
 * gets one every few minutes.
 */
export const noteEligible = (thread: Thread, owner: string, request: SendAction): ActionStale | null => {
  if (request.seen === null) return null
  const seen = request.seen
  const lead = Today.leadOf(thread.message)
  const news = thread.replies.some(
    (reply) =>
      !reply.deleted &&
      reply.createdAt > seen &&
      (reply.by.profile === lead ||
        (reply.by.principal === owner && reply.by.profile === null && ActionText.ownersOf(reply, owner) === null))
  )
  return news ? new ActionStale({ message: "The lead wrote since you looked: read it first." }) : null
}

/**
 * Whether the director can start the task now: `Today.startBlock` says nothing holds it back (`open`: its needs
 * not completed, as read), no earlier start of theirs waits for the lead, and the lead has not written since they looked.
 * A trigger does not hold it back: their start is the go.
 */
export const startEligible = (
  thread: Thread,
  owner: string,
  request: SendAction,
  open: ReadonlyArray<string> = []
): ActionRejected | ActionStale | null => {
  const block = Today.startBlock(thread.message, open)
  if (Option.isSome(block)) return startRefusal(block.value)
  if (Option.isSome(Today.pendingStart(thread, owner)))
    return new ActionStale({ message: "You already started it; it waits for the lead." })
  return noteEligible(thread, owner, request)
}

const startRefusal: (block: Today.StartBlock) => ActionRejected | ActionStale = Today.StartBlock.match({
  Closed: () => new ActionStale({ message: "It is no longer open." }),
  Claimed: () => new ActionStale({ message: "A worker already holds it." }),
  Launched: () => new ActionStale({ message: "Its worker is already launched." }),
  Yours: () => new ActionRejected({ message: "It waits on you: answer it instead." }),
  Review: () => new ActionRejected({ message: "It is in review: answer the review instead." }),
  Held: ({ question }) =>
    new ActionRejected({
      message: question
        ? "It is held on a question: answer it through its lead instead."
        : "It is held: write to its lead instead."
    }),
  Repeats: () => new ActionRejected({ message: "It repeats, and its lead runs it: write to them instead." }),
  Needs: ({ ids }) => new ActionRejected({ message: `${Today.waitsOn(ids)}. Start that first.` })
})

/** Which of the tasks a task needs have not completed, read from the Board. A task the Board cannot find is open. */
export const openNeeds = (board: Board["Service"], needs: ReadonlyArray<string>) =>
  Effect.forEach(
    needs,
    (id) =>
      board.thread(id).pipe(
        Effect.map((need) => (need.message.task?.state === "completed" ? null : id)),
        Effect.orElseSucceed(() => id)
      ),
    { concurrency: 4 }
  ).pipe(Effect.map((ids) => ids.filter((id): id is string => id !== null)))

export class Actions extends Context.Service<
  Actions,
  {
    send(request: SendAction): Effect.Effect<Sent, BoardError | NotFound | ActionRejected | ActionStale>
  }
>()("@orchestration/core/Actions") {
  /** Writes each action to the live Board. */
  static readonly live = Layer.effect(
    Actions,
    Effect.gen(function* () {
      const board = yield* Board
      const sent = (message: { id: string; channel: string; re: string | null; text: string; createdAt: string }) => ({
        id: message.id,
        channel: message.channel,
        re: message.re,
        text: message.text,
        at: message.createdAt
      })

      // Their own thread takes a note, though it is no task: more words on what they asked for.
      const taskThread = Effect.fnUntraced(function* (task: string, action: Action, owner: string) {
        const thread = yield* board.thread(task)
        const root = thread.message
        const ownThread = ActionText.Action.guards.NoteFromOwner(action) && ActionText.isOwners(root, owner)
        if (root.id !== task || (root.task == null && !ownThread) || root.deleted)
          return yield* new NotFound({ what: `task #${task}` })
        return { thread, root, needs: root.task?.needs ?? [] }
      })

      const send = Effect.fn("Actions.send")(function* (request: SendAction) {
        const rejected = validate(request)
        if (rejected !== null) return yield* rejected
        // A retry of an action that reached the Board answers what it wrote.
        const before = yield* board.posted(request.id).pipe(Effect.map(Option.fromNullOr))
        if (Option.isSome(before)) return sent(before.value)
        const me = yield* board.me
        if (request.task === null) {
          // Tell the lead: only a project with a state note, to the lead the note names.
          const notes = yield* board.stateNotes(request.channel)
          const note = Option.fromUndefinedOr(Today.currentNotes(notes).get(request.channel))
          if (Option.isNone(note))
            return yield* new ActionRejected({ message: `There is no project ${request.channel}.` })
          const lead = Option.getOrElse(Today.noteLead(note.value), () => `${request.channel}-lead`)
          const text = ActionText.format({ action: request.action, mention: actorOf(me.principal, lead) })
          return sent(yield* board.post(request.channel, text, { wake: lead }, { id: request.id }))
        }
        // The task's own channel and lead, from the Board: never the page's word.
        const { thread, root, needs } = yield* taskThread(request.task, request.action, me.principal)
        // A task held on its trigger still waits for the tasks it needs once it is let go: the start cannot pass them.
        // An answer to an ask: the task's events say whether `ask=owner` went on again after their last one.
        const { action } = request
        let refused: ActionRejected | ActionStale | null
        if (ActionText.Action.guards.Start(action)) {
          const open = yield* openNeeds(board, needs)
          refused = startEligible(thread, me.principal, request, open)
        } else if (ActionText.Action.guards.NoteFromOwner(action)) {
          if ((root.task?.state === "completed") !== (request.fromCompleted === true))
            return yield* new ActionStale({ message: "The task changed. Check it before sending your note again." })
          refused = noteEligible(thread, me.principal, request)
        } else {
          const events = yield* board.threadEvents(root.id)
          const times = yield* AskHistory.times(board, root, events)
          refused = eligible(thread, me.principal, request, times)
        }
        if (refused !== null) return yield* refused
        const lead = Today.leadOf(root)
        const text = ActionText.format({ action: request.action, mention: actorOf(me.principal, lead) })
        // An answer is posted only while the newest message is the one just checked; a note about the task
        // stands whatever the worker reports meanwhile.
        const newest = thread.replies.at(-1)?.id ?? root.id
        const write = request.action._tag === "NoteFromOwner" ? { id: request.id } : { id: request.id, after: newest }
        const message = yield* board.reply(root.channel, root.id, text, write).pipe(
          Effect.catchIf(
            (error) => error.code === "newer_message",
            () => Effect.fail(new ActionStale({ message: "The lead wrote since you looked: read it first." }))
          )
        )
        return sent(message)
      })

      return Actions.of({ send })
    })
  )

  /** Every action is refused with `message`, after the same checks on its shape. */
  static readonly refusing = (message: string) =>
    Layer.succeed(
      Actions,
      Actions.of({
        send: (request) => Effect.failSync(() => validate(request) ?? new ActionRejected({ message }))
      })
    )

  /** Sample mode: nothing reaches a Board, so every action is refused. */
  static readonly sample = Actions.refusing("Sample mode: nothing is sent to the Board.")

  /** A copy that shows the live Board and writes nothing to it (`READ_ONLY=1`). */
  static readonly readOnly = Actions.refusing("This copy only reads the Board: nothing is sent.")
}
