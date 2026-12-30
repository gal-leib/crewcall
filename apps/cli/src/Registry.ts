/**
 * Where wake listeners register, one per profile, in the state database (`State`'s `wake`): the `listeners` row
 * names the profile's newest listener by pid, the time its process started and the boot it started in, so a reused
 * pid, or a row from before a reboot, is never taken for it. Registering is one write transaction, so overlapping
 * starts leave exactly the newest registered, and the one it replaced is stopped once it commits.
 *
 * The wake point serves the listener the Stop hook starts (`wake.sh --hook`), which must work out with no help from
 * the model what a session listens to: what the profile's newest listener listened to and the cursor it stopped at
 * (`Again`). The hook's entry does not load this module (it loads Effect): what it reads first is `Sessions.ts`.
 */
import { Profile, SessionId } from "@orchestration/core/Ids"
import { Pane } from "@orchestration/core/LaunchRecord"
import { bootId, isRunning, startedAt, statOf } from "@orchestration/core/Proc"
import { State, StateError } from "@orchestration/core/State"
import { type Again, Job } from "@orchestration/core/state/Listeners"
import { DateTime, Duration, Effect, Option, Schema } from "effect"

export { type Again, Job }

/**
 * Whether the program that started this process still runs: its nearest ancestor that is not a shell (Claude Code
 * runs a hook's command through `sh -c`), as found now. `undefined` when there is none to ask about.
 */
export const starter = (): (() => boolean) | undefined => {
  let pid = process.ppid
  for (let depth = 0; depth < 4; depth++) {
    const stat = statOf(pid)
    if (stat === undefined) return undefined
    if (!/^(ba|da|z|fi)?sh$/.test(stat.name)) {
      const found = pid
      return () => startedAt(found) === stat.started
    }
    pid = stat.parent
  }
  return undefined
}

const terminate = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, "SIGTERM")
    } catch {}
  })

export interface Registrant {
  readonly session?: string | undefined
  readonly pane?: string | undefined
}

const decodePane = Schema.decodeUnknownOption(Pane)
const decodeProfile = Schema.decodeUnknownOption(Profile)
const decodeSession = Schema.decodeUnknownOption(SessionId)

/** Where a listener starts: its job, and the cursor it goes on from (none: the Board's head, read once it runs). */
export interface Start {
  readonly job: Job
  readonly cursor?: string
}

type Wake = State["Service"]["wake"]
/** Runs `f` on the state database's wake registry. */
const withWake = <A, E, R>(f: (wake: Wake) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.service(State), ({ wake }) => f(wake))

/** How long the listeners' log keeps a line. */
const LOG_KEPT = Duration.days(30)

export class Registry {
  constructor(readonly profile: string) {}

  /** The registered listener, live or not. */
  current() {
    return withWake((wake) => wake.listener(this.profile))
  }

  /** The pid of this profile's live listener: the registered process, still the one that registered. */
  listener() {
    return Effect.map(this.current(), (row) => Option.map(Option.filter(row, isRunning), ({ pid }) => pid))
  }

  /** Whether a live listener is registered for this profile. */
  listening() {
    return Effect.map(this.listener(), Option.isSome)
  }

  again() {
    return withWake((wake) =>
      Effect.map(wake.wakePoint(this.profile), (point) => Option.flatMap(point, ({ again }) => again))
    )
  }

  /**
   * Registers `pid` as the profile's listener, starting where `plan` says from what the newest listener left (none:
   * no listener), in one transaction, so no event falls between where the last one stopped and this one's start.
   * Once it commits, the listener it replaced is stopped. A process whose start time /proc does not give is refused:
   * no later listener could tell it is still running, nor stop it.
   */
  register(pid: number, by: Registrant, plan: (before: Again | undefined) => Start | undefined) {
    return Effect.gen({ self: this }, function* () {
      const { wake, launches } = yield* State
      const started = startedAt(pid)
      if (started === undefined)
        return yield* new StateError({ message: `cannot read when process ${pid} started`, cause: null })
      const registered = yield* wake.transaction(
        Effect.gen({ self: this }, function* () {
          const start = plan(Option.getOrUndefined(yield* this.again()))
          if (start === undefined) return undefined
          const old = yield* wake.register({
            profile: this.profile,
            pid,
            started,
            boot: bootId(),
            by_hook: true,
            agent_session: by.session ?? null,
            pane: by.pane ?? null,
            cancelled: false,
            registered_at: DateTime.formatIso(yield* DateTime.now)
          })
          if (start.cursor !== undefined)
            yield* wake.remember(this.profile, pid, { job: start.job, cursor: start.cursor })
          return { start, old }
        })
      )
      if (registered === undefined) return undefined
      // After the listener's own transaction, which a failed bind must not undo: the next turn's end binds again. The
      // hook's entry made sure the session is the pane's own launched one (`Agent.ts`).
      const bind = Option.all({
        block: decodePane(by.pane),
        profile: decodeProfile(this.profile),
        session: decodeSession(by.session)
      })
      if (Option.isSome(bind)) {
        const { block, profile, session } = bind.value
        yield* launches
          .bindSession(block, profile, session)
          .pipe(
            Effect.catch((error) => Effect.logWarning(`could not bind the session to its launch: ${error.message}`))
          )
      }
      const old = Option.filter(registered.old, (row) => row.pid !== pid && isRunning(row))
      if (Option.isSome(old)) yield* terminate(old.value.pid)
      return registered.start
    })
  }

  /** Removes the registration only while it still names `pid`: a newer listener may already own it. */
  unregister(pid: number) {
    return withWake((wake) => wake.unregister(this.profile, pid))
  }

  /**
   * Ends `pid`'s listening, while it is still the profile's listener: records where it stopped (`from`) and
   * unregisters it, in one transaction. Whether it was still the profile's.
   */
  finish<E = never, R = never>(pid: number, from: Again | undefined, deliver: Effect.Effect<void, E, R> = Effect.void) {
    return Effect.gen({ self: this }, function* () {
      const { wake } = yield* State
      return yield* wake.transaction(
        Effect.gen({ self: this }, function* () {
          const row = yield* wake.listener(this.profile)
          if (Option.isNone(row) || row.value.pid !== pid || row.value.cancelled) return false
          if (from !== undefined) yield* wake.remember(this.profile, pid, from)
          yield* wake.unregister(this.profile, pid)
          // A failed delivery rolls both writes back. A concurrent Stop can't register mid-delivery.
          yield* deliver
          return true
        })
      )
    })
  }

  /** Stops the live listener, marked as cancelled. */
  cancel() {
    return Effect.gen({ self: this }, function* () {
      const { wake } = yield* State
      const pid = yield* this.listener()
      if (Option.isNone(pid)) return `no listener for ${this.profile}`
      yield* wake.cancel(this.profile, pid.value)
      yield* terminate(pid.value)
      return `stopped listener ${pid.value} for ${this.profile}`
    })
  }

  /** How many times this profile's listeners told their agent that their wait only fails. */
  told() {
    return withWake((wake) =>
      Effect.map(wake.wakePoint(this.profile), Option.match({ onNone: () => 0, onSome: ({ failing }) => failing }))
    )
  }

  /** Counts one more telling, while `pid` is still the registered listener. */
  toldAgain(pid: number) {
    return withWake((wake) => wake.failed(this.profile, pid))
  }

  /** Forgets that count (its wait worked), while `pid` is still the registered listener. */
  worked(pid: number) {
    return withWake((wake) => wake.setFailing(this.profile, pid, 0))
  }

  /**
   * Hands the profile to the listener the Stop hook starts next (`lead.sh join`): `from` is what it starts from, and
   * the live listener stops now, as a newer one stops it; none takes its place until that hook runs.
   */
  handOver(from: Again) {
    return Effect.gen({ self: this }, function* () {
      const { wake } = yield* State
      const live = yield* wake.transaction(
        Effect.gen({ self: this }, function* () {
          yield* wake.handOver(this.profile, from)
          const listener = yield* wake.listener(this.profile)
          return Option.filter(listener, isRunning)
        })
      )
      if (Option.isSome(live)) yield* terminate(live.value.pid)
    })
  }

  /** Records where it stopped, while `pid` is still the registered listener: a replaced one leaves it. */
  remember(pid: number, from: Again) {
    return withWake((wake) => wake.remember(this.profile, pid, from))
  }

  /** Binds a Claude or Codex session to this profile: the Stop hook of that session listens as it. */
  bind(session: string) {
    return withWake((wake) => wake.bind(session, this.profile))
  }

  /** Adds a line to the profile's log (`bun run state log <profile>`). */
  note(pid: number, line: string) {
    return withWake((wake) => wake.note(this.profile, pid, line))
  }

  /** Forgets the log lines older than a month, of every profile. */
  static prune() {
    return Effect.gen(function* () {
      const { wake } = yield* State
      const now = yield* DateTime.now
      yield* wake.prune(DateTime.subtractDuration(now, LOG_KEPT))
    })
  }

  /** Forgets a session's binding: it stopped listening on purpose (`wake.sh --stop`). */
  static unbind(session: string) {
    return withWake((wake) => wake.unbind(session))
  }
}
