import { createHash } from "node:crypto"
import type { GitHub } from "@orchestration/agents/GitHub"
import { type LabelChange, LeadBoard } from "@orchestration/agents/LeadBoard"
import { withdrawForComment } from "@orchestration/agents/LeadSteps"
import type { LeadError } from "@orchestration/agents/StepInputs"
import { Board, type BoardError, Labels as Label, Owner, Pr, Today } from "@orchestration/core"
import { isCompleted, type Labels, type Message, profileOf, type TaskState } from "@orchestration/core/Domain"
import { BoardId } from "@orchestration/core/Ids"
import type { State } from "@orchestration/core/State"
import { type Board as BoardClient, board as makeBoardClient } from "@vercel/board"
import { Cause, Context, Duration, Effect, Layer, Option, Schema } from "effect"
import type { WatcherOptions } from "./Watcher.ts"

/** A task that names PRs, as the follower needs it. */
export interface TaskView {
  readonly id: string
  /** The principal its mentions are written under. */
  readonly principal: string
  readonly labels: Labels
  readonly state: TaskState
  /** The profile that holds its claim. */
  readonly worker: Option.Option<string>
  /** Its lead: the `wake=` label, else `<channel>-lead`. */
  readonly lead: Option.Option<string>
}

const viewOf = ({ id, by, channel, labels, task }: Message): Option.Option<TaskView> =>
  Option.map(Option.fromNullishOr(task), ({ claim, state }) => ({
    id,
    principal: by.principal,
    labels,
    state,
    worker: Option.fromUndefinedOr(profileOf(claim?.actor)),
    lead: Option.fromUndefinedOr(Label.leadOf(channel, labels))
  }))

/** The follower's writes, as `github`, and its read of one task. */
export class FollowerBoard extends Context.Service<
  FollowerBoard,
  {
    /** The task, if it has completed. */
    completed(id: string): Effect.Effect<Option.Option<TaskView>, BoardError>
    /**
     * The PR thread of `key` in `prs`, made the first time; its client ID makes every later call return it, with the
     * text it has now (which may be older than `text`).
     */
    root(
      key: string,
      text: string,
      labels: Readonly<Record<string, string>>
    ): Effect.Effect<{ readonly id: string; readonly text: string }, BoardError>
    edit(id: string, text: string): Effect.Effect<void, BoardError>
    /** A reply; `key` makes a second call with it return the first reply instead of posting again. */
    reply(id: string, text: string, key: string): Effect.Effect<Option.Option<Owner.PrLine>, BoardError>
    withdrawReview(
      id: string,
      comment: typeof Owner.PrLine.cases.Commented.Type
    ): Effect.Effect<void, BoardError | LeadError>
    label(id: string, change: LabelChange): Effect.Effect<void, BoardError>
  }
>()("@orchestration/cli/FollowerBoard") {
  static readonly layerAs = (profile: string) =>
    Layer.sync(FollowerBoard, () => {
      const clients = (name: string) => {
        const connect = (): BoardClient => makeBoardClient().as(name)
        return { board: Board.make(connect(), connect, { profile: name }), lead: LeadBoard.make(connect, name) }
      }
      const follower = clients(profile)
      const writes = follower.lead
      return FollowerBoard.of({
        completed: (id) =>
          follower.board.thread(id).pipe(
            Effect.map(({ message }) => Option.filter(viewOf(message), isCompleted)),
            Effect.catchIf(
              (error) => error.code === "message_not_found",
              () => Effect.succeedNone
            )
          ),
        root: (key, text, labels) =>
          writes.post(Pr.channel, text, labels, clientId(key)).pipe(Effect.map(({ id, text }) => ({ id, text }))),
        edit: (id, text) => writes.edit(id, text),
        reply: (id, text, key) => writes.reply(id, text, key).pipe(Effect.map(Owner.prLineOf)),
        label: (id, change) => writes.label(id, change),
        withdrawReview: Effect.fnUntraced(function* (id, comment) {
          const task = Schema.decodeOption(BoardId)(id)
          if (Option.isNone(task)) return
          const thread = yield* follower.board.thread(id)
          const { board, lead } = clients(Today.leadOf(thread.message))
          yield* withdrawForComment(task.value, comment).pipe(
            Effect.provideService(Board, board),
            Effect.provideService(LeadBoard, lead)
          )
        })
      })
    })
}

/**
 * The client ID of a PR thread's root: the same for a key every time, and different for different keys (each
 * character but a letter or digit is written as `_` and its code, so `a-b/c#1` and `a/b-c#1` stay apart).
 */
export const clientId = (key: string) =>
  `pr-thread-${Array.from(key)
    .map((c) => (/[A-Za-z0-9]/.test(c) ? c : `_${c.codePointAt(0)?.toString(16)}`))
    .join("")}`

/** The client ID of a line: the same for the same line, to the same place, from the same earlier state. */
const lineId = (...parts: ReadonlyArray<unknown>) =>
  `pr-line-${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32)}`

export interface FollowerOptions {
  readonly log: WatcherOptions["log"]
  readonly state: Pick<State["Service"], "readFollower" | "saveFollower">
  /** Now, in milliseconds (tests set it). */
  readonly now?: () => number
}

const batchSize = 20
/** How many reads in a row, a minute apart, GitHub may fail on one PR before its lead is told. */
const unreadableLimit = 15
/** How long a PR that is done, and on no task followed, is remembered (for a label that moves back). */
const forgetAfter = Duration.days(7)
/** How many times a write is tried, twice a minute, before it is given up (and logged). */
const maxTries = 10

const terminal = (pr: Pr.PrState | undefined) => pr?.state === "merged" || pr?.state === "closed"

export class GitHubForFollower extends Context.Service<GitHubForFollower, Pick<GitHub["Service"], "login" | "pulls">>()(
  "@orchestration/cli/Follower/GitHub"
) {}

/**
 * The follower's state and steps, for one caller at a time: `run` drives them, and the tests call them one by one.
 */
export const make = Effect.fnUntraced(function* (options: FollowerOptions) {
  const github = yield* GitHubForFollower
  const writes = yield* FollowerBoard
  const { log, state } = options
  const now = options.now ?? Date.now
  const iso = () => new Date(now()).toISOString()
  const { outbox, ...kept } = yield* state.readFollower.pipe(Effect.orDie)
  const told = new Set(kept.told)
  const save = Effect.suspend(() => state.saveFollower({ ...kept, told: [...told], outbox })).pipe(
    Effect.catchCause((cause) => Effect.sync(() => log("ERROR", `memory: ${Cause.pretty(cause)}`)))
  )
  const tasks = new Map<string, TaskView>()
  const refs = new Map<string, Pr.Ref>()
  // Tasks found canceled, or completed without a PR followed: not read again in this run.
  const gone = new Set<string>()
  let self: string | undefined

  const me = Effect.gen(function* () {
    if (self === undefined) self = yield* github.login
    return self
  })

  const unfinished = (key: string) => !terminal(kept.prs[key]?.last)
  // The task a PR's news goes to.
  const taskOf = (key: string) =>
    Option.flatMapNullishOr(Option.fromUndefinedOr(kept.owners[key]?.at(-1)), (id) => tasks.get(id))
  const waitsOf = (task: TaskView) => (isCompleted(task) ? [] : Pr.refsOf(task.labels).after)
  // The open tasks whose `after=` names the PR.
  const waitersOf = (key: string) => [...tasks.values()].filter((task) => waitsOf(task).some((ref) => ref.key === key))

  // --- What it owes the Board ---------------------------------------------------------------------------

  const reply = (to: string, text: string, ...why: ReadonlyArray<unknown>) => {
    const key = lineId(to, text, ...why)
    if (!outbox.some((item) => item.key === key)) outbox.push({ kind: "reply", to, text, key })
  }

  /** Makes the writes owed, in order, and stops at the first that fails (the rest wait for the next step). */
  const flush = Effect.gen(function* () {
    yield* save
    while (outbox.length > 0) {
      const item = outbox[0]
      if (item === undefined) return
      const write = Effect.gen(function* () {
        const comment = yield* writes.reply(item.to, item.text, item.key)
        if (Option.isNone(comment)) return
        const login = yield* me
        if (comment.value.by === login) yield* writes.withdrawReview(item.to, comment.value)
      })
      const done = yield* write.pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.sync(() => {
            item.tries = (item.tries ?? 0) + 1
            log("ERROR", `write (${item.tries} of ${maxTries}): ${error.message}`)
            if (item.tries < maxTries) return false
            log("ERROR", "given up:", JSON.stringify(item))
            return true
          })
        )
      )
      if (done) outbox.shift()
      yield* save
      if (!done) return
    }
  })

  // A line for the lead, said once (kept across restarts).
  const tellLeadOnce = (key: string, task: TaskView, subject: string, line: string) => {
    if (told.has(key) || Option.isNone(task.lead)) return
    told.add(key)
    reply(task.id, Pr.taskLine(task.principal, [task.lead.value], subject, line), "once", key)
  }

  const tellLeadOf = (ref: Pr.Ref, once: string, line: string) => {
    const task = Option.orElse(taskOf(ref.key), () => Option.fromUndefinedOr(waitersOf(ref.key)[0]))
    if (Option.isSome(task)) tellLeadOnce(once, task.value, Pr.short(ref), line)
  }

  /** The action and news lines of a PR, on its task: a completed one gets only those its lead must act on. */
  const tellTask = (task: TaskView, ref: Pr.Ref, lines: ReadonlyArray<Pr.Change>, before: unknown) => {
    const completed = isCompleted(task)
    for (const change of completed ? lines.filter(({ to }) => to === "lasting") : lines) {
      const told = change.kind === "news" ? Pr.newsFor(task) : Pr.toldFor(task, change.to === "everyone")
      const line = Pr.taskLine(task.principal, told, Pr.short(ref), change.line)
      // A GitHub excerpt can contain Markdown fences.
      const text = Option.match(change.event, {
        onNone: () => line,
        onSome: (event) => {
          const block = Schema.is(Owner.PrMerged)(event) ? Owner.prMergedBlock(event) : Owner.prLineBlock(event)
          return `${block}\n\n${line}`
        }
      })
      reply(task.id, text, ref.key, before)
    }
  }

  // --- Which PRs, on which tasks ----------------------------------------------------------------------

  /**
   * Each open task waiting on a PR now known merged or closed: a line for its worker and lead, and the PR off its
   * `after=` label. The line is keyed by task and PR alone, so a label write that fails is tried again at the next
   * sync without telling the PR twice, though what is left changed meanwhile.
   */
  const endWaits = Effect.gen(function* () {
    for (const task of [...tasks.values()]) {
      const done = waitsOf(task).flatMap((ref) => {
        const last = kept.prs[ref.key]?.last
        return last !== undefined && terminal(last) ? [{ ref, last }] : []
      })
      if (done.length === 0) continue
      const after = Pr.afterLeft(
        task.labels,
        done.map(({ ref }) => ref)
      )
      const still = after.left.length === 0 ? "" : `; still waiting on ${after.left.map(Pr.afterName).join(", ")}`
      for (const { ref, last } of done)
        outbox.push({
          kind: "reply",
          to: task.id,
          text: Pr.taskLine(
            task.principal,
            Pr.toldFor(task, true),
            Pr.short(ref),
            `${Pr.ended(last)}, no longer waited on${still}`
          ),
          key: lineId(task.id, "after", ref.key)
        })
      const dropped = yield* writes.label(task.id, after.change).pipe(
        Effect.as(true),
        Effect.catch((error) => Effect.sync(() => (log("ERROR", task.id, `after label: ${error.message}`), false)))
      )
      if (!dropped) continue
      tasks.set(task.id, { ...task, labels: after.labels })
      log("AFTER", task.id, ...done.map(({ ref }) => ref.key), `left: ${after.labels.after || "none"}`)
    }
  })

  /** Takes the open tasks as they stand now, with the completed ones whose PRs are not: what to follow, what moved. */
  const syncNow = Effect.fnUntraced(function* (open: ReadonlyArray<TaskView>) {
    tasks.clear()
    refs.clear()
    for (const task of open) {
      tasks.set(task.id, task)
      gone.delete(task.id)
      const { prs, after, invalid } = Pr.refsOf(task.labels)
      for (const ref of [...prs, ...after]) refs.set(ref.key, ref)
      for (const entry of invalid)
        tellLeadOnce(`invalid ${task.id} ${entry}`, task, entry, `label entry not understood: ${entry}`)
    }
    const follows = (key: string) => key in kept.owners && unfinished(key) && !told.has(`missing ${key}`)
    const left = Object.entries(kept.owners).flatMap(([key, ids]) => (follows(key) ? ids : []))
    const unread = [...new Set(left)].filter((id) => !tasks.has(id) && !gone.has(id))
    const found: ReadonlyArray<Option.Option<Pick<TaskView, "id" | "labels">>> = yield* Effect.forEach(
      unread.sort((a, b) => Number(a) - Number(b)),
      (id) =>
        writes.completed(id).pipe(
          Effect.map(Option.filter(({ labels }) => Pr.refsOf(labels).prs.some(({ key }) => follows(key)))),
          Effect.tap((task) => Effect.sync(() => (Option.isNone(task) ? gone.add(id) : tasks.set(id, task.value)))),
          Effect.tapError(({ message }) => Effect.sync(() => log("ERROR", id, `task: ${message}`))),
          // It stays on the PRs it was on, and those whose news it gets wait for the next pass.
          Effect.orElseSucceed(() => {
            const keys = Object.keys(kept.owners).filter((key) => kept.owners[key]?.includes(id))
            return Option.some({ id, labels: { pr: keys.join(",") } })
          })
        )
    )
    // The open tasks last: an open task hears a PR's news before a completed one, however new.
    // A completed task may name other PRs, which merged long ago and are forgotten: those are not read again.
    const byOpen = Pr.owners(open)
    const owners = [...Pr.owners([...found.flatMap(Option.toArray), ...open]).values()].filter(
      ({ ref }) => follows(ref.key) || byOpen.has(ref.key)
    )
    for (const move of Pr.moves(kept.owners, owners)) {
      const { ref } = move
      const to = tasks.get(move.to)
      const state = kept.prs[ref.key]?.last
      const now_ = state === undefined ? "" : `; now: ${Pr.word(state).word}`
      // The task it left may not be among the tasks read: its line goes by its ID, waking no one.
      const principal = tasks.get(move.from)?.principal ?? to?.principal
      if (principal !== undefined)
        reply(move.from, Pr.taskLine(principal, [], Pr.short(ref), `moved to #${move.to}`), "move")
      if (to !== undefined)
        reply(
          to.id,
          Pr.taskLine(to.principal, Pr.newsFor(to), Pr.short(ref), `moved here from #${move.from}${now_}`),
          "move"
        )
      log("MOVED", ref.key, move.from, "->", move.to)
    }
    // A key no longer named keeps its last tasks: a label put on another task later is still a move.
    for (const { ref, tasks } of owners) {
      kept.owners[ref.key] = tasks
      if (Option.isSome(taskOf(ref.key))) refs.set(ref.key, ref)
      else refs.delete(ref.key)
    }
    // What is done and on no task followed is forgotten after a week, so the memory does not grow without end.
    for (const [key, entry] of Object.entries(kept.prs))
      if (
        !refs.has(key) &&
        (entry.last === undefined || terminal(entry.last)) &&
        now() - (entry.readAt ?? 0) > Duration.toMillis(forgetAfter)
      ) {
        delete kept.prs[key]
        delete kept.owners[key]
      }
    yield* endWaits
    yield* flush
  })

  // --- Reading and telling ----------------------------------------------------------------------------

  const publish = Effect.fnUntraced(function* (
    ref: Pr.Ref,
    read: Pr.PrState,
    current: ReadonlyMap<string, Pr.PrState>
  ) {
    const entry = kept.prs[ref.key] ?? {}
    kept.prs[ref.key] = entry
    const login = yield* me
    const before = entry.last
    const state = Pr.settle(before, read)
    const changes = Pr.diff(before, state, login, entry.green)
    const quiet = Pr.quiet(state)
    // The root shows the status; it is edited when what it shows changes (a title, a thread resolved), told or not.
    // Including the version upgrades an active root on its first read after a schema change.
    const shown = JSON.stringify([Owner.statusVersion, Pr.status(state, { changed: [], quiet, at: "" })])
    const changed = [...(entry.changed ?? []), ...changes.map((change) => change.line)].slice(-4)
    const text = Pr.rootText(state, Pr.status(state, { changed, quiet, at: iso() }))
    if (entry.thread === undefined) {
      // A root made before (by a run whose memory is gone) comes back with its old text: it is brought up to date.
      const root = yield* writes.root(ref.key, text, { pr: ref.key })
      entry.thread = root.id
      if (root.text !== text) yield* writes.edit(root.id, text)
      entry.shown = shown
    } else if (changes.length > 0 || shown !== entry.shown) {
      const edited = yield* writes.edit(entry.thread, text).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.sync(() => {
            log("ERROR", ref.key, `edit: ${error.message}`)
            return false
          })
        )
      )
      if (edited) entry.shown = shown
    }
    entry.changed = changed
    const onTasks = changes.filter((change) => change.kind !== "progress")
    if (onTasks.length > 0)
      reply(entry.thread, onTasks.map((change) => change.line).join("\n"), ref.key, before ?? null)
    if (changes.length > 0)
      log("READ", ref.key, Pr.word(state).word, ...changes.map((change) => `[${change.kind}] ${change.line}`))

    // After a merge, a task with several PRs is told which are still open.
    const withLeft = (task: TaskView, change: Pr.Change): Pr.Change => {
      if (state.state !== "merged") return change
      const named = Pr.refsOf(task.labels).prs
      const others = named.map((other) => ({
        ref: other,
        state: Option.fromUndefinedOr(
          other.key === ref.key ? state : (current.get(other.key) ?? kept.prs[other.key]?.last)
        )
      }))
      const rest = Pr.left(others, iso())
      return rest !== undefined && named.length > 1 ? { ...change, line: `${change.line}; ${rest}` } : change
    }
    const task = taskOf(ref.key)
    if (Option.isSome(task)) {
      const lines = onTasks.map((change) => withLeft(task.value, change))
      tellTask(task.value, ref, lines, before ?? null)
    }
    // Without a complete comment read, keep the prior cursor so older comments do not replay when access returns.
    entry.last = Pr.memoryOf(
      state.comments === undefined && before?.comments !== undefined ? { ...state, comments: before.comments } : state
    )
    if (state.checks.state === "success") entry.green = state.head
  })

  /** Reads every PR followed that has not merged or closed (batched), and tells what changed. */
  const poll = Effect.gen(function* () {
    const wanted = [...refs.values()].filter(({ key }) => unfinished(key))
    for (let i = 0; i < wanted.length; i += batchSize) {
      const batch = wanted.slice(i, i + batchSize)
      const answer = yield* github.pulls(batch, iso()).pipe(
        Effect.tapError(({ message }) => Effect.sync(() => log("ERROR", `read: ${message}`))),
        Effect.option
      )
      if (Option.isNone(answer)) continue
      const { reads, errors } = answer.value
      for (const error of errors) log("ERROR", `read: ${error.message}`)
      const states = new Map(
        reads.flatMap(({ ref, result }) => (Pr.PullRead.guards.Read(result) ? [[ref.key, result.state]] : []))
      )
      for (const { ref, result } of reads) {
        const entry = kept.prs[ref.key] ?? {}
        kept.prs[ref.key] = entry
        entry.readAt = now()
        if (Pr.PullRead.guards.Unreadable(result)) {
          if (result.errors.length === 0) log("ERROR", ref.key, "GitHub's answer did not include usable PR data")
          else if (result.errors.every(({ path }) => !path?.length)) continue
          entry.unreadableReads = (entry.unreadableReads ?? 0) + 1
          if (entry.unreadableReads === unreadableLimit)
            tellLeadOf(
              ref,
              `unreadable ${ref.key} ${entry.readAt}`,
              `GitHub could not read this PR ${unreadableLimit} times in a row`
            )
          continue
        }
        delete entry.unreadableReads
        if (Pr.PullRead.guards.Missing(result)) {
          log("ERROR", ref.key, "GitHub answered no such PR")
          tellLeadOf(ref, `missing ${ref.key}`, "GitHub finds no such PR (or cannot see it): check the label")
          continue
        }
        told.delete(`missing ${ref.key}`)
        yield* publish(ref, result.state, states).pipe(
          Effect.catch((error) => Effect.sync(() => log("ERROR", ref.key, `publish: ${error.message}`)))
        )
      }
    }
    yield* flush
  })

  return { sync: syncNow, poll, kept }
})

export type Follower = Effect.Success<ReturnType<typeof make>>

/** Runs the follower: every minute it reads the open tasks (`openTasks`), then their PRs. */
export const run = (
  follower: Follower,
  openTasks: Effect.Effect<ReadonlyArray<TaskView>, BoardError>,
  log: FollowerOptions["log"]
) => {
  // A step that fails, or dies (a bug, a throw), is logged and tried again the next minute: the follower never stops
  // the watcher beside it.
  const guarded = (what: string, step: Effect.Effect<void, BoardError>) =>
    step.pipe(
      Effect.catch((error) => Effect.sync(() => log("ERROR", `${what}: ${error.message}`))),
      Effect.catchDefect((defect) => Effect.sync(() => log("ERROR", `${what}: ${String(defect)}`)))
    )
  return guarded("sync", Effect.flatMap(openTasks, follower.sync)).pipe(
    Effect.andThen(guarded("read", follower.poll)),
    Effect.andThen(Effect.sleep("1 minute")),
    Effect.forever
  )
}

/** The open tasks that name a PR (in `channel`, else every channel), read each time it is run. */
export const openTasks = (channel: string | undefined) =>
  Effect.map(Board, (board) =>
    Effect.gen(function* () {
      const found = yield* board.tasks({ ...(channel === undefined ? {} : { channel }), state: "open" })
      return found.flatMap(({ message }) => {
        const refs = Pr.refsOf(message.labels)
        if (refs.prs.length + refs.after.length + refs.invalid.length === 0) return []
        return Option.toArray(viewOf(message))
      })
    })
  )
