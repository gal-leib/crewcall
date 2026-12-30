/**
 * The wake listener (`wake.ts` is its entry): how a Board agent is woken without anyone typing into its pane. An
 * agent arms nothing: its Stop hook (Claude Code's or Codex's) runs `wake.sh --hook` at every turn end (`hook`), and
 * the event it exits on starts the session's next turn.
 */
import * as Fs from "node:fs"
import { BunServices } from "@effect/platform-bun"
import {
  Board,
  type BoardError,
  Domain,
  type EventFilters,
  eventsThrough,
  Labels as Label,
  Wake
} from "@orchestration/core"
import type { Message } from "@orchestration/core/Domain"
import type { Cursor, SessionId } from "@orchestration/core/Ids"
import { decodeSessionId, SessionAgent } from "@orchestration/core/LaunchRecord"
import { State } from "@orchestration/core/State"
import { databaseFile } from "@orchestration/core/state/Database"
import type { UsageLimit } from "@orchestration/core/state/Limits"
import { taskText } from "@orchestration/core/TaskText"
import { Cause, DateTime, Duration, Effect, Exit, Layer, ManagedRuntime, Option, References, Schema } from "effect"
import type { Agent, Places } from "./Agent.ts"
import * as Harness from "./Harness.ts"
import { type Again, Job, Registry, starter } from "./Registry.ts"
import { retryAt, retryEvery } from "./UsageLimit.ts"

export const help = `wake: an agent's Stop hook, which listens until a Board event needs the agent and starts its next turn.

  wake.sh --hook                  Claude Code Stop (asyncRewake). Exit 2 delivers the wake on stderr.
  wake.sh --hook --workers        Codex Stop, synchronous for workers only. Exit 2 continues the turn.
  wake.sh --hook --queue          Codex Stop, async for leads only. Queues the wake for the session UUID.
                                  Install both Codex commands together (scripts/README.md). Plain --hook still
                                  works with the old synchronous Codex setup. No agent arms a listener.
                                  The pane's launch or the session's binding names the profile. Its last cursor
                                  survives replacement. A broken wait retries. See bun run state log <profile>.
  wake.sh --stop                  cancels the listener of BOARD_PROFILE, and unbinds this session from it
                                  (CLAUDE_CODE_SESSION_ID, or Codex's CODEX_THREAD_ID).

A listener registers per profile in the state database ($XDG_STATE_HOME/orchestration/state.db, or ORCH_DB). A new one
stops the old one and goes on from where it stopped. \`lead.sh join\` binds a session started by hand to its profile.`

const USAGE = 2

/** The job an agent's launch gives it: none for a session bound by hand. */
const jobOf: (agent: Agent) => Job | undefined = SessionAgent.match({
  Lead: ({ channel }) => Job.cases.Lead.make({ channels: [channel] }),
  Worker: ({ task }) => Job.cases.Worker.make({ task }),
  Bound: () => undefined
})

/** Where a launch's first listener starts: none for a session bound by hand. */
const sinceOf: (agent: Agent) => Option.Option<Cursor> = SessionAgent.match({
  Lead: ({ since }) => since,
  Worker: ({ since }) => since,
  Bound: () => Option.none()
})

/**
 * What the hook's listener listens to, and from which cursor (none: the Board's head now). It goes on from where the
 * profile's last listener stopped, when that one did the same job: a worker's task, or a lead's channels, which a
 * lead widens with `lead.sh join`. Else it is what the launch says, from the launch on.
 */
export const startOf = (
  agent: Agent,
  before: Again | undefined
): { readonly job: Job; readonly cursor?: string } | undefined => {
  const job = jobOf(agent)
  const same =
    before !== undefined &&
    (job === undefined ||
      (Job.guards.Worker(job)
        ? Job.guards.Worker(before.job) && before.job.task === job.task
        : Job.guards.Lead(before.job)))
  if (same) return before
  if (job === undefined) return undefined
  return Option.match(sinceOf(agent), { onNone: () => ({ job }), onSome: (cursor) => ({ job, cursor }) })
}

const filtersOf = (job: Job): EventFilters =>
  Job.match(job, {
    Worker: ({ task }) => ({ re: task }),
    Lead: ({ channels }) => {
      const label = [`wake=${channels.map((channel) => `${channel}-lead`).join("|")}`]
      const [only] = channels
      return channels.length === 1 && only !== undefined ? { channel: only, label } : { label }
    }
  })

/** What a listener started on, for its log. */
const started = (job: Job, cursor: string) =>
  `listening: ${Job.match(job, { Lead: ({ channels }) => channels.join(" "), Worker: ({ task }) => `task #${task}` })} after ${cursor}`

const detailOf = (error: BoardError) =>
  JSON.stringify({ error: { ...(error.code === undefined ? {} : { code: error.code }), message: error.message } })

/** How a listen ends: its line for the profile's log, and the cursor the next listener goes on from. */
export const Ending = Schema.TaggedUnion({
  /** The agent has news: `lines` are its words. */
  Wake: { log: Schema.String, lines: Schema.Array(Schema.String), cursor: Schema.String },
  Failed: { log: Schema.String, cursor: Schema.String },
  /** A worker's task is finished. */
  Stopped: { log: Schema.String, cursor: Schema.String }
})

/**
 * Waits for the first event after `from` that `profile` must hear.
 * Board reads are retried by the Board service after a 401; a wait refused again after running a while is tried
 * once more, as a restarted local Board's is.
 */
export const listen = Effect.fnUntraced(function* (
  from: Again,
  profile: string,
  options: {
    readonly onCursor?: (cursor: string) => void
    readonly note?: (line: string) => Effect.Effect<void>
  } = {}
) {
  const { onCursor = () => {}, note = () => Effect.void } = options
  const board = yield* Board
  const { job } = from
  let cursor = from.cursor
  const stopped = (why: string) => Ending.cases.Stopped.make({ log: `STOPPED ${why} cursor=${cursor}`, cursor })
  const failed = (detail: string, at: string) =>
    Ending.cases.Failed.make({ log: `FAILED wait ended: ${detail.slice(0, 300)} cursor=${at}`, cursor: at })
  const taskOf = (id: string) => board.thread(id).pipe(Effect.map((thread) => thread.message))

  if (Job.guards.Worker(job)) {
    const task = yield* taskOf(job.task).pipe(Effect.option)
    const state = Option.isSome(task) ? task.value.task?.state : undefined
    if (Wake.finished(state)) return stopped(`task #${job.task} is ${state}`)
  }

  const filters = filtersOf(job)
  const timeout = "8760h"
  // A mention reaches the one named in any thread: one more wait per lead, and one for a worker, on the Board's
  // mentions filter (`me` for the listener's own profile; another lead's actor is read from the principal it shares).
  const leads = Job.guards.Lead(job) ? job.channels.map((channel) => `${channel}-lead`) : []
  interface Feed {
    readonly filters: EventFilters
    readonly who?: string
  }
  const feeds: Array<Feed> = [{ filters }]
  if (Job.guards.Worker(job) || leads.includes(profile)) feeds.push({ filters: { mentions: "me" }, who: profile })
  const others = leads.filter((lead) => lead !== profile)
  if (others.length > 0) {
    const me = yield* board.me.pipe(Effect.exit)
    if (Exit.isFailure(me)) {
      const error = Option.getOrUndefined(Cause.findErrorOption(me.cause))
      return failed(error === undefined ? "cannot read who this listener is" : detailOf(error), cursor)
    }
    for (const lead of others)
      feeds.push({ filters: { mentions: Domain.actorOf(me.value.principal, lead) }, who: lead })
  }
  const withMatch = (event: Wake.MatchedEvent, who: string | undefined): Wake.MatchedEvent =>
    who === undefined ? event : { ...event, mentionMatches: [...(event.mentionMatches ?? []), who] }
  // The first event any feed takes; when several have one, the earliest, so none is skipped: what every feed took up
  // to the race's winner.
  const next = Effect.fnUntraced(function* (after: string) {
    const [only] = feeds
    if (feeds.length === 1 && only !== undefined) return yield* board.wait(only.filters, { after, timeout })
    const first = yield* Effect.raceAllFirst(feeds.map((feed) => board.wait(feed.filters, { after, timeout })))
    if (first === undefined) return undefined
    const [earliest] = yield* backlog(after, first.cursor)
    return earliest ?? first
  })
  // Every event the feeds take after `after` up to `upTo`, oldest first, once each.
  const backlog = Effect.fnUntraced(function* (after: string, upTo: string) {
    const found = new Map<string, Wake.MatchedEvent>()
    yield* Effect.forEach(
      feeds,
      Effect.fnUntraced(function* (feed) {
        for (const event of yield* eventsThrough(feed.filters, after, upTo))
          found.set(event.cursor, withMatch(found.get(event.cursor) ?? event, feed.who))
      }),
      { concurrency: "unbounded", discard: true }
    )
    return [...found.values()].sort((a, b) => Wake.compareCursors(a.cursor, b.cursor))
  })

  /** The worker's task: its root, and its events since this listener started, read through `head`. */
  interface TaskRead {
    readonly head: string
    readonly message: Message
    readonly events: ReadonlyArray<Wake.MatchedEvent>
  }
  // Kept across the listener's events, and extended only by what came after it. Its events start at the listener's
  // cursor: the Board's newest-events window can miss the task's holds.
  let taskRead = Option.none<TaskRead>()
  /** The worker's task as of `cursor` or later. A failed read is logged and gives none. */
  const readTask = Effect.fnUntraced(function* (task: string, cursor: string) {
    if (Option.exists(taskRead, (read) => Wake.compareCursors(read.head, cursor) >= 0)) return taskRead
    const after = Option.match(taskRead, { onNone: () => from.cursor, onSome: (read) => read.head })
    const read = yield* Effect.gen(function* () {
      const head = yield* board.head
      const { events, message } = yield* Effect.all(
        { events: eventsThrough({ re: task }, after, head), message: taskOf(task) },
        { concurrency: 2 }
      )
      const earlier = Option.match(taskRead, { onNone: () => [], onSome: (one) => one.events })
      return { head, message, events: [...earlier, ...events] }
    }).pipe(
      Effect.tapError((error) => note(`no view of task #${task}, so every post on it is heard: ${detailOf(error)}`)),
      Effect.option
    )
    if (Option.isSome(read)) taskRead = read
    return read
  })
  const viewAt = ({ message, events }: TaskRead, cursor: string): Wake.WorkerView => {
    const now = Option.fromNullishOr(message.task)
    return {
      lead: Option.fromUndefinedOr(Label.wake(message.labels)),
      held: Wake.heldAt(events, cursor, Option.exists(now, Domain.isBlocked)),
      undone: Option.exists(now, (task) => Domain.isBlocked(task) || Wake.finished(task.state))
    }
  }

  /** Whether the caller hears `event`, and as what. A lead's thread roots are read once per wake (`roots`). */
  const decide = Effect.fnUntraced(function* (event: Wake.MatchedEvent, roots = new Map<string, Message>()) {
    const found = Option.fromUndefinedOr(Wake.rootOf(event))
    if (Option.isNone(found)) return Option.none<Wake.HookEvent>()
    const rootId = found.value
    const heard = (why: string, lead = Option.none<string>(), sentBack: ReadonlyArray<string> = []): Wake.HookEvent => {
      const source = roots.get(rootId)
      return {
        why,
        event,
        title: source?.task && Label.hasTaskText(source.labels) ? taskText(source).title : undefined,
        root: rootId,
        lead,
        sentBack
      }
    }
    if (Job.guards.Worker(job)) {
      if (rootId === job.task) {
        let read = Option.none<TaskRead>()
        if (Wake.needsView(event, profile)) read = yield* readTask(rootId, event.cursor)
        const view = Option.map(read, (one) => viewAt(one, event.cursor))
        if (Wake.workerHears(event, profile, view)) {
          const sentBack = Option.match(Option.all({ read, lead: Option.flatMap(view, (one) => one.lead) }), {
            onNone: () => [],
            onSome: ({ read, lead }) => Wake.sentBack(read.events, event, lead)
          })
          return Option.some(heard(event.type, Option.none(), sentBack))
        }
      }
      return Option.map(Wake.mentioned(event, [profile]), () => heard("mention"))
    }
    const root = roots.get(rootId) ?? (yield* taskOf(rootId))
    roots.set(rootId, root)
    if (Wake.landed(event, root)) return Option.none()
    // A thread of this listener's own leads is heard as leadWake says, naming its lead. Another project's thread,
    // which the mentions feed brings, only for a mention of one of them, naming the lead mentioned.
    const own = Option.filter(Option.fromUndefinedOr(Label.wake(root.labels)), (lead) => leads.includes(lead))
    const why = Option.flatMap(own, () => Wake.leadWake(event, root))
    return Option.match(why, {
      onSome: (reason) => Option.map(own, (lead) => heard(reason, Option.some(lead))),
      onNone: () => Option.map(Wake.mentioned(event, leads), (lead) => heard("mention", Option.some(lead)))
    })
  })

  let retried = false
  while (true) {
    // Every event up to here was skipped. One that is taken below is reported only once it is decided: a listener
    // interrupted between the two (the hook's daily refresh) must start again before it.
    onCursor(cursor)
    const started = Date.now()
    const waited = yield* next(cursor).pipe(Effect.exit)
    if (Exit.isFailure(waited)) {
      const error = waited.cause.reasons.find(Cause.isFailReason)?.error
      if (error === undefined) return failed("the wait was interrupted", cursor)
      if (error.code === "unauthorized" && (!retried || Date.now() - started > 5000)) {
        retried = true
        continue
      }
      return failed(detailOf(error), cursor)
    }
    const event = waited.value
    if (event === undefined) return failed("it timed out", cursor)
    const before = cursor
    cursor = event.cursor

    // The task's end stops a worker's listener: the worker is not woken to be told it is done.
    if (Job.guards.Worker(job) && Wake.rootOf(event) === job.task && Wake.ends(event))
      return stopped(`task #${job.task} is ${event.type.slice("task.".length)}`)
    const roots = new Map<string, Message>()
    const first = yield* decide(event, roots).pipe(Effect.exit)
    if (Exit.isFailure(first)) return failed(`cannot read thread #${Wake.rootOf(event)}`, before)
    if (Option.isNone(first.value)) continue
    // One wake lists everything heard up to the Board's head now, so a burst costs one turn. A read that fails here
    // wakes with what it has, from where that ends.
    let heard: ReadonlyArray<Wake.HookEvent> = [first.value.value]
    const rest = yield* Effect.gen(function* () {
      const head = yield* board.head
      const later = yield* backlog(cursor, head)
      const news = [...heard]
      // A burst that ends the worker's task (an accept: unblocked, then completed) stops it, as the end alone does.
      if (Job.guards.Worker(job) && later.some((one) => Wake.rootOf(one) === job.task && Wake.ends(one)))
        return { head, news, ended: true }
      for (const one of later) {
        const decided = yield* decide(one, roots)
        if (Option.isSome(decided)) news.push(decided.value)
      }
      return { head, news: news.filter((one) => !Wake.handled(one.event, later, profile)), ended: false }
    }).pipe(Effect.option)
    if (Option.isSome(rest) && rest.value.ended) return stopped(`task #${Wake.rootOf(event)} ended`)
    if (Option.isSome(rest)) {
      heard = rest.value.news
      if (Wake.compareCursors(rest.value.head, cursor) > 0) cursor = rest.value.head
    }
    const [earliest] = heard
    if (earliest === undefined) continue
    return Ending.cases.Wake.make({
      log: Wake.wakeLine(earliest),
      lines: Wake.hookLines(heard, Job.guards.Worker(job) ? job.task : undefined),
      cursor
    })
  }
})

/**
 * A hook's exit status that starts a turn: Claude Code wakes the model on exit 2 of an `asyncRewake` hook, and Codex
 * goes on with the turn on exit 2 of a Stop hook, its stderr the next prompt.
 */
export const REWAKE = 2

/**
 * How long the hook's listener runs before it may wake, in ms. Claude Code counts a rewake hook that exits 2 within
 * 2 seconds as a quick wake, and after 8 in a row (CLAUDE_CODE_STOP_HOOK_BLOCK_CAP) holds the next one's output for
 * a later turn and starts none: an agent with a backlog would go deaf. A hook that ran 2 seconds or more resets the
 * count.
 */
const FLOOR = 3000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))

/** The first listener without a saved cursor records the Board head before it enters its wait. */
export const hookCursor = <E, R>(
  saved: Option.Option<string>,
  remember: (first: string) => Effect.Effect<void, E, R>
) =>
  Effect.gen(function* () {
    if (Option.isSome(saved)) return saved.value
    const board = yield* Board
    const first = yield* board.head
    yield* remember(first)
    return first
  })

/** A hook can start another turn only after Claude's quick-wake window. */
export const waitForFloor = (elapsed: number, wait = sleep) => wait(Math.max(0, FLOOR - elapsed))

/** A moved or finished task leaves the next listener's registration alone. */
export const obsoleteWorker = (root: Message, block: Option.Option<string>) => {
  const pane = Option.fromUndefinedOr(Label.pane(root.labels))
  if (Option.isSome(pane) && !Option.contains(block, pane.value)) return Option.some(`in pane ${pane.value}`)
  return Option.filter(Option.fromUndefinedOr(root.task?.state), Wake.finished)
}

/** What a sustained failure tells the agent once its next notice is due. */
export const failureNotice = (since: number, now: number, baseSeconds: number, notices: number, detail: string) =>
  now - since >= Math.min(baseSeconds * 1000 * 2 ** notices, 8 * 3600 * 1000)
    ? Option.some(Wake.hookFailingLines(new Date(since).toISOString(), detail))
    : Option.none()

/** A runtime that logs nothing: what a hook prints is read by its agent. */
const quiet = <A, E>(layer: Layer.Layer<A, E>) =>
  ManagedRuntime.make(layer.pipe(Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "None"))))

/** The Board as `profile` and the state database. */
const runtimeAs = (profile: string, database: string) =>
  quiet(Layer.mergeAll(Board.layerAs(profile), State.layer(database), BunServices.layer))

/** Why a listener that got a signal stops, when another one registered since: none when it was ended from outside. */
const replacedBy = (registry: Registry, pid: number) =>
  registry.current().pipe(
    Effect.map(
      Option.match({
        onNone: () => "replaced by listener",
        onSome: (row) => (row.pid === pid ? undefined : `replaced by listener ${row.pid}`)
      })
    )
  )

/**
 * Stops the listener with `stop` (which exits) on a TERM, INT or HUP, unless it is ending already. What it gives
 * returns a status once a stop under way has finished, which exits first: a listener that ends while it stops waits.
 */
const onSignals = (ending: () => boolean, stop: () => Promise<never>) => {
  let stopping: Promise<never> | undefined
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.on(signal, () => {
      if (!ending()) stopping = stop()
    })
  return async <A>(status: A): Promise<A> => {
    if (stopping !== undefined) await stopping
    return status
  }
}

/** The hook input of a turn that ended; a resumed session's start is none. */
const TurnEnd = Schema.Struct({
  hook_event_name: Schema.Literals(["Stop", "StopFailure"]),
  last_assistant_message: Schema.OptionFromOptionalNullOr(Schema.String)
})
const decodeTurnEnd = Schema.decodeUnknownOption(TurnEnd)

/**
 * A failure normally stays silent to avoid a turn that just starts the failing hook again.
 * `stop_hook_active` is true after a woken turn, which needs its listener like any other.
 */
export const hook = async (
  agent: Agent,
  at: Places,
  session?: string,
  mode?: "--queue" | "--workers",
  input?: unknown,
  now = DateTime.nowUnsafe()
): Promise<number> => {
  const ended = decodeTurnEnd(input)
  const turnFailed = Option.exists(ended, (end) => end.hook_event_name === "StopFailure")
  const thread = mode === "--queue" ? decodeSessionId(session) : Option.none<SessionId>()
  if (mode === "--queue" && Option.isNone(thread)) return 0
  // The programs' files load only for the hook that needs one. This one now, not at its wake hours later.
  const codex = Option.isSome(thread) ? await import("@orchestration/agents/programs/codex") : undefined
  const { profile } = agent
  const registry = new Registry(profile)
  const pid = process.pid
  const starting = starter()

  const runtime = runtimeAs(profile, at.database)
  const run = <A, E>(effect: Effect.Effect<A, E, Board | State>) => runtime.runPromise(effect)
  /** What the registry is told or asked that must never stop the listener: `fallback` when it fails. */
  const attempt = <A, E, B>(effect: Effect.Effect<A, E, Board | State>, fallback: B) =>
    run(effect).catch(() => fallback)
  /** A line in the profile's log; one that cannot be written is lost, never the listener. */
  const note = (...words: ReadonlyArray<unknown>) => attempt(registry.note(pid, words.join(" ")), undefined)

  // A worker's session whose task is finished, or now names another pane (the lead moved it there), is no longer
  // the profile's: it leaves the listener, and where that one stopped, alone. A Board that does not say in time is
  // asked again by the listener itself.
  if (SessionAgent.guards.Worker(agent)) {
    const { task } = agent
    const thread = await attempt(
      Effect.gen(function* () {
        return yield* (yield* Board).thread(task)
      }).pipe(Effect.timeoutOption("3 seconds")),
      Option.none()
    )
    if (Option.isSome(thread)) {
      const reason = obsoleteWorker(thread.value.message, Option.fromUndefinedOr(process.env.REX_BLOCK))
      if (Option.isSome(reason)) {
        await note(`not listening: task #${task} is ${reason.value}`)
        return 0
      }
    }
  }

  // The newest listener is the profile's one: a hook still pending from an earlier turn end (a typed turn does not
  // end it) is stopped once this one has registered. Where the last one stopped is read in the same transaction, so
  // no event falls between the two.
  const registered = await runtime.runPromiseExit(
    registry.register(pid, { session, pane: process.env.REX_BLOCK }, (before) => {
      const plan = startOf(agent, before)
      // A session bound by hand has its role only in the saved job.
      if (plan && mode && Job.guards.Lead(plan.job) !== (mode === "--queue")) return undefined
      return plan
    })
  )
  if (Exit.isFailure(registered)) {
    // Such as a full disk. The profile's log is in the same database, so the journal gets it.
    const why = `${profile} cannot register, trying again: ${Cause.pretty(registered.cause)}`
    Bun.spawnSync(["logger", "-t", "board-wake", why])
    await sleep((Number(process.env.WAKE_REGISTER_SECONDS) || 60) * 1000)
    // A later turn's listener may have registered meanwhile.
    const done = (starting && !starting()) || (await attempt(registry.listening(), false))
    await runtime.dispose() // a runtime keeps a database it could not open
    return done ? 0 : hook(agent, at, session, mode, input, now)
  }
  const start = registered.value
  if (start === undefined) return 0
  await attempt(Registry.prune(), undefined)
  const job = start.job
  let cursor = start.cursor
  // When it tries again, for an agent whose last turn failed on a usage limit with a known reset: also one resumed since.
  const limitEnds = await attempt(
    Effect.gen(function* () {
      const { limits } = yield* State
      const words = Option.flatMap(ended, (end) => end.last_assistant_message)
      let limit = Option.none<UsageLimit>()
      if (turnFailed && Option.isSome(words)) {
        const { programs } = yield* Effect.promise(() => import("@orchestration/agents/Programs"))
        limit = Option.firstSomeOf(Object.values(programs).map(({ limitIn }) => limitIn(words.value, now)))
      }
      if (Option.isSome(limit)) yield* limits.stop({ profile, job, limit: limit.value, at: now })
      else if (Option.isSome(ended) && !turnFailed) yield* limits.clear(profile)
      const stopped = Option.fromUndefinedOr((yield* limits.stopped).find((one) => one.profile === profile))
      return Option.flatMap(stopped, (one) => one.limit.until).pipe(
        // A turn that fails past the reset failed on something else: it has the short retry.
        Option.filter((reset) => !turnFailed || DateTime.isGreaterThan(reset, now)),
        Option.map((reset) => retryAt(reset, now))
      )
    }),
    Option.none<DateTime.Utc>()
  )
  let ending = false
  // Once Codex accepts, the cursor must commit before a normal shutdown can unregister us.
  let delivery: Promise<unknown> | undefined
  // A TERM, INT or HUP ends it in silence: a newer listener took over, `--stop`, or Claude Code ending the hook
  // (Codex kills the hook's process group outright on Esc: the registry's pid is then dead, and the next one replaces it).
  const settled = onSignals(
    () => ending,
    async () => {
      ending = true
      if (delivery) await delivery
      await note("stopped:", (await attempt(replacedBy(registry, pid), undefined)) ?? "ended from outside")
      await attempt(registry.unregister(pid), undefined)
      process.exit(0)
    }
  )
  // After its signal handlers: whoever reads this line may stop the listener at once.
  if (cursor !== undefined) await note(started(job, cursor))

  // A killed TUI can leave an async hook waiting on a quiet Board indefinitely.
  if (Option.isSome(thread) && starting)
    setInterval(() => {
      if (!starting()) process.kill(pid, "SIGTERM")
    }, 30_000).unref()

  /** Ends the listener with `lines` for the model, if it is still the profile's own: a replaced one says nothing. */
  const wake = async (
    lines: ReadonlyArray<string>,
    from: string | undefined,
    diagnostic = lines[1] ?? lines[0]
  ): Promise<number> => {
    const point = from === undefined ? undefined : { job, cursor: from }
    if (Option.isNone(thread)) await waitForFloor(process.uptime() * 1000)
    let delay = 1000
    while (true) {
      if (ending) return settled(0)
      if (starting && !starting()) {
        await note("stopped: the session that started it is gone")
        await attempt(registry.unregister(pid), undefined)
        return 0
      }
      if (Option.isNone(thread) || !codex) break
      const deliver = codex
        .queue(thread.value, lines)
        .pipe(Effect.andThen(registry.note(pid, `queued: ${diagnostic}`).pipe(Effect.ignore)))
      const pending = runtime.runPromiseExit(registry.finish(pid, point, deliver))
      delivery = pending
      const result = await pending
      delivery = undefined
      if (ending || Exit.isSuccess(result)) return settled(0)
      await note("queue failed, retrying:", String(result.cause).slice(0, 500))
      await sleep(delay)
      delay = Math.min(delay * 2, 60_000)
    }
    ending = true
    // Where it stopped is kept and it unregisters in one transaction, only while it is still the profile's. A
    // database that cannot say does not cost the wake: the next listener at worst hears it again.
    const mine = await attempt(registry.finish(pid, point), true)
    if (!mine) {
      await note("stopped:", (await attempt(replacedBy(registry, pid), undefined)) ?? "replaced", "before its wake")
      return 0
    }
    Fs.writeSync(2, `${lines.join("\n")}\n`)
    await note("woke:", diagnostic)
    return REWAKE
  }

  const failed = turnFailed || Option.isSome(limitEnds)
  const refresh =
    (Number(process.env.WAKE_REFRESH_SECONDS) || Duration.toSeconds(turnFailed ? retryEvery : Duration.hours(23))) *
    1000
  // Past a limit's end it reads what the Board has for it, before it wakes the agent with or without news.
  let refreshAt = Option.match(limitEnds, {
    onNone: () => DateTime.toEpochMillis(now) + refresh,
    onSome: (at) => DateTime.toEpochMillis(at) + 10_000
  })
  if (failed) await note(`its turn failed: tries again in ${Math.round((refreshAt - Date.now()) / 60_000)}m`)
  // A wait that keeps failing (a refused token, a task that cannot be read) leaves the agent deaf while the
  // registry shows a live listener, so it is told: after 15 minutes of nothing but failures, then after twice as
  // long each time (the registry counts the tellings), up to 8 hours. A wait that worked forgets the count.
  const failureSeconds = Number(process.env.WAKE_FAILING_SECONDS) || 15 * 60
  const worked = () => attempt(registry.worked(pid), undefined)
  let failingSince: number | undefined
  let pause = 5000
  while (true) {
    const from = cursor
    const began = Date.now()
    const result = await runtime.runPromiseExit(
      Effect.gen(function* () {
        const after = yield* hookCursor(Option.fromUndefinedOr(from), (first) =>
          Effect.gen(function* () {
            cursor = first
            yield* registry.remember(pid, { job, cursor: first })
            yield* registry.note(pid, started(job, first)).pipe(Effect.ignore)
          })
        )
        // News would be lost on a turn that fails: it waits on the Board, after the cursor.
        if (Option.isSome(limitEnds)) yield* Effect.sleep(DateTime.distance(DateTime.nowUnsafe(), limitEnds.value))
        return yield* listen({ job, cursor: after }, profile, {
          onCursor: (next) => {
            cursor = next
          },
          note: (line) => Effect.promise(() => note(line))
        })
      }).pipe(Effect.timeoutOption(Math.max(0, refreshAt - Date.now())))
    )
    if (ending) return settled(0)
    let detail: string
    if (Exit.isSuccess(result)) {
      if (Option.isNone(result.value)) {
        if (Option.isSome(thread)) {
          refreshAt = Date.now() + refresh
          continue
        }
        await note("no news: ending to be started again")
        return wake(failed ? Wake.hookRetryLines() : Wake.hookRefreshLines(), cursor)
      }
      const end = result.value.value
      if (!Ending.guards.Failed(end)) await worked()
      if (Ending.guards.Wake(end))
        return wake(
          Option.isSome(thread)
            ? end.lines
            : [Wake.HOOK_WAKE, ...end.lines, ...(Option.isSome(limitEnds) ? Wake.hookRetryLines() : [])],
          end.cursor,
          end.log
        )
      if (Ending.guards.Stopped(end)) {
        ending = true
        await note(end.log)
        await attempt(registry.unregister(pid), undefined)
        return 0
      }
      cursor = end.cursor
      detail = end.log
    } else detail = `FAILED ${String(result.cause).slice(0, 300)}`
    await note(detail)
    // A wait that ran a while before it broke was a working one (the Board restarted under it): it starts over.
    if (Date.now() - began >= 60_000) {
      failingSince = Date.now()
      pause = 5000
      await worked()
    }
    failingSince ??= began
    const notice = failureNotice(failingSince, Date.now(), failureSeconds, await attempt(registry.told(), 0), detail)
    if (Option.isSome(notice)) {
      await attempt(registry.toldAgain(pid), undefined)
      return wake(notice.value, cursor)
    }
    // The wait broke (the Board is restarting, or refused it): the same wait again, a little later each time.
    await sleep(pause)
    pause = Math.min(pause * 2, 300_000)
  }
}

/** The forms run by hand: `--stop` and the help. */
export const main = async (args: ReadonlyArray<string>): Promise<number> => {
  if (args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(`${help}\n`)
    return 0
  }
  const profile = Option.filter(Option.fromUndefinedOr(process.env.BOARD_PROFILE), (name) => name !== "")
  if (args[0] !== "--stop" || Option.isNone(profile)) {
    process.stderr.write("usage: BOARD_PROFILE=PROFILE wake.sh --stop (wake.sh --help for more)\n")
    return USAGE
  }
  const stop = Effect.gen(function* () {
    const said = yield* new Registry(profile.value).cancel()
    const session = yield* Harness.session
    if (Option.isSome(session)) yield* Registry.unbind(session.value)
    return said
  })
  try {
    process.stdout.write(`${await quiet(State.layer(databaseFile())).runPromise(stop)}\n`)
    return 0
  } catch (error) {
    process.stderr.write(`cannot stop ${profile.value}'s listener: ${String(error)}\n`)
    return 1
  }
}
