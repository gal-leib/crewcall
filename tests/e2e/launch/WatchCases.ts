/**
 * The watcher's cases, written from what it is for (apps/cli/src/Watcher.ts), on the tested checkout's
 * watcher (ShadowWatcher.ts) in a channel of the run's Board of its own, and real Haiku agents in a Rex session of
 * the run's:
 *
 * - Releases: four tasks parked until the same second. The watcher starts right after it, so that its first sweep
 *   finds them due: a later task and a worker's paused one are released (their holds lifted); on the other two the
 *   hold changes while they are due (Proxy.ts makes the change between the release's two reads), to other words, and
 *   to the same words with another kind, and neither is lifted.
 * - A wake reaching a listening agent: the watcher's unblock wakes the lead the task names and the paused task's
 *   worker, Haiku agents at rest on their Stop hooks' listeners; the listener logs the wake, and the agent's session
 *   takes it as a turn.
 * - Alerts to the lead, with the watcher running: a worker at a prompt (AskUserQuestion) is BLOCKED; its pane closed
 *   with its task ready or claimed is CRASHED.
 */
import * as Path from "node:path"
import { holdKind, type Thread } from "@orchestration/core/Domain"
import { Array, Clock, Duration, Effect, Equal, Exit, FileSystem, Option, Schema, Scope } from "effect"
import { listenerOf, type Pane, poll, transcriptOf, wokeAfter } from "./Agents.ts"
import { blocksOf, Board, repliesBy } from "./Board.ts"
import { launched, throwaway } from "./Cases.ts"
import { mismatch, NotYet, Unavailable, unavailable } from "./Errors.ts"
import { type LeadCall, leadOf } from "./Mcp.ts"
import * as Proxy from "./Proxy.ts"
import { type Group, proved, Recorder, type Spec } from "./Report.ts"
import { Rex } from "./Rex.ts"
import * as ShadowWatcher from "./ShadowWatcher.ts"
import { World } from "./World.ts"

const group: Group = "watcher"
const spec = (name: string): Spec => ({ group, name })

/**
 * The channel of the watcher's tasks, the run's own (the shadow watcher watches it alone), and its lead's profile:
 * `<channel>-lead`, the name a lead's listener hears (`wake=<channel>-lead`, a mention of it).
 */
const channelOf = (run: string) => `e2e${run}w`

/** A time to the second, as a park's `until` keeps it: `2026-01-31T09:00:05Z`. */
const utcSecond = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`

/** The reply by `profile` in `thread` whose text holds `marker`. */
const replyIn = (thread: Thread, marker: string, profile: string) =>
  Array.findFirst(thread.replies, (reply) => reply.text.includes(marker) && reply.by.profile === profile)

/** A task's hold now: its kind (none for the Board's plain hold) and words; none when it is not held. */
interface HoldNow {
  readonly kind: Option.Option<string>
  readonly words: string
}

const holdOf = (thread: Thread): Option.Option<HoldNow> =>
  Option.fromNullishOr(thread.message.task).pipe(
    Option.flatMap((task) => Option.fromNullishOr(task.blocked)),
    Option.map((hold) => ({ kind: Option.fromNullOr(holdKind(hold)), words: hold.words }))
  )

const holdWords = (hold: Option.Option<HoldNow>) =>
  Option.match(hold, {
    onNone: () => "not held",
    onSome: ({ kind, words }) => `${Option.getOrElse(kind, () => "no kind")}: ${words}`
  })

/** `task`'s hold, in words, and its version. */
const holdNow = (task: string) =>
  Effect.flatMap(Board, (board) =>
    Effect.map(board.read(task), (thread) => ({
      hold: holdOf(thread),
      version: Option.getOrElse(Option.fromUndefinedOr(thread.message.version), () => 0)
    }))
  )

/** The watcher's alert of `kind` on `task`, by `monitor`: `@[…] KIND: …`, within `limit`. */
const alertOf = (task: string, monitor: string, kind: string, limit: Duration.Input) =>
  poll(
    `${monitor}'s ${kind} on #${task}`,
    limit,
    Effect.flatMap(Board, (board) =>
      Effect.flatMap(board.read(task), (thread) =>
        Option.match(replyIn(thread, `] ${kind}: `, monitor), {
          onSome: Effect.succeedSome,
          // The task as it stands and what the watcher said on it so far, for the evidence if the alert never comes.
          onNone: () =>
            Effect.fail(
              new NotYet({
                message: `#${task} ${Option.getOrElse(stateOf(thread), () => "no task")}; ${monitor} said: ${Array.match(
                  repliesBy(thread, monitor),
                  {
                    onEmpty: () => "nothing",
                    onNonEmpty: (replies) => Array.map(replies, (reply) => reply.text.slice(0, 160)).join(" | ")
                  }
                )}`
              })
            )
        })
      )
    )
  )

/** The newest park `lead` posted on `task`: its reply with a `park@1` block. */
const parkOf = (task: string, lead: string) =>
  Effect.flatMap(Board, (board) =>
    Effect.flatMap(board.read(task), (thread) =>
      Option.match(
        Array.findLast(
          thread.replies,
          (reply) => reply.by.profile === lead && Array.some(blocksOf(reply), (block) => block.schema === "park")
        ),
        {
          onNone: () => mismatch(`#${task} has no park@1 by ${lead}`),
          onSome: (reply) => Effect.succeed(reply.id)
        }
      )
    )
  )

/** The task's state, when it is a task. */
const stateOf = (thread: Thread) => Option.map(Option.fromNullishOr(thread.message.task), (task) => task.state)

// --- Releases -----------------------------------------------------------------------------------------------------

/** The four tasks, parked until `until`. */
interface Round {
  readonly until: string
  readonly plain: string
  readonly paused: string
  readonly reworded: string
  readonly same: string
  /** The words the third task is held with, before and after its change. */
  readonly sameWords: string
  readonly rewordedWords: string
}

/** The round's tasks and the `paused` one parked, the changes armed: all with the park tool but the one held by hand. */
const parkRound = (proxy: Proxy.Proxy, call: LeadCall, channel: string, lead: string, paused: string) =>
  Effect.gen(function* () {
    const world = yield* World
    const board = yield* Board
    const until = utcSecond((yield* Clock.currentTimeMillis) + 80_000)
    const when = `e2e release ${world.run}`
    const create = (what: string) =>
      board.create(
        `${throwaway(world.run)} A later task parked until a time: ${what}.`,
        { later: "1", wake: lead },
        channel
      )
    const [plain, reworded, same] = yield* Effect.all([
      create("the watcher releases it"),
      create("its hold changes to other words while it is due"),
      create("its hold changes to the same words, with another kind, while it is due")
    ])
    yield* Effect.forEach([plain, reworded, paused], (task) => call("park", { task, when, until }), { discard: true })
    // A park@1 of its lead's on a later task, then a hold with no kind: parked, as a lead parks by hand. The hold comes
    // last, as the park tool's does: with nothing after the park, the watcher reads no events and the proxy makes no change.
    const steps = board.as(lead)
    const sameWords = `e2e wait ${world.run}`
    const rewordedWords = `e2e another wait ${world.run}`
    const park = JSON.stringify({ when, until }, null, 2)
    yield* steps.reply(same, `Parked: ${when}, until ${until}\n\n\`\`\`json#park@1\n${park}\n\`\`\``)
    yield* steps.block(same, sameWords, Option.none())
    const change = (task: string, words: string, kind: Option.Option<string>) =>
      Effect.gen(function* () {
        const before = yield* holdNow(task)
        yield* steps.unblock(task)
        yield* steps.block(task, words, kind)
        const after = yield* holdNow(task)
        return `held as "${holdWords(before.hold)}" (version ${before.version}), then "${holdWords(after.hold)}" (version ${after.version})`
      }).pipe(Effect.provideService(Board, board))
    yield* proxy.arm(reworded, yield* parkOf(reworded, lead), change(reworded, rewordedWords, Option.none()))
    yield* proxy.arm(same, yield* parkOf(same, lead), change(same, sameWords, Option.some("blocked")))
    return { until, plain, paused, reworded, same, sameWords, rewordedWords } satisfies Round
  })

/** What the watcher logged on `task`: its RELEASE line or its SKIP line. */
const settled = (watcher: ShadowWatcher.ShadowWatcher, task: string) =>
  poll(
    `the watcher releases #${task} or skips it`,
    "150 seconds",
    Effect.gen(function* () {
      const released = Array.head(yield* watcher.said("RELEASE", task))
      const skipped = Array.head(yield* watcher.said("SKIP", task))
      return Option.isSome(released) || Option.isSome(skipped) ? Option.some({ released, skipped }) : Option.none()
    })
  )

// --- The wake, in the agent's own session -------------------------------------------------------------------------

const userTurn = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({ type: Schema.Literal("user"), message: Schema.Struct({ content: Schema.String }) })
  )
)

/** Whether one user turn says, under `task`, that `monitor` lifted its hold. */
const heardRelease = (text: string, task: string, monitor: string) =>
  Array.some(text.split("\n"), (row) =>
    Option.exists(userTurn(row), ({ message }) => {
      const header = `Board update · #${task}`
      let here = false
      for (const line of message.content.split("\n")) {
        if (line.startsWith("Board update · #")) here = line === header || line.startsWith(`${header} · `)
        if (here && line === `${monitor} lifted the hold.`) return true
      }
      return false
    })
  )

// --- The cases ----------------------------------------------------------------------------------------------------

/** launch.sh's arguments for a worker on `task`, on Haiku, in `session`. */
const workerArgs = (profile: string, task: string, session: string, work: string, cli: ReadonlyArray<string>) => [
  "worker",
  profile,
  task,
  "--model",
  "haiku",
  "--cwd",
  work,
  "--session",
  session,
  "--",
  ...cli
]

export const all = Effect.gen(function* () {
  const world = yield* World
  const board = yield* Board
  const rec = yield* Recorder
  const rex = yield* Rex
  const session = yield* world.session("watch")
  const channel = channelOf(world.run)
  const lead = `${channel}-lead`
  const call = yield* leadOf(channel, session)
  const monitor = `e2e${world.run}-monitor`
  const worker = (profile: string, task: string) =>
    launched(profile, session, workerArgs(profile, task, session, world.work, world.claudeArgs), lead)

  const leadUp = rec.check(
    spec("a lead for the watcher's tasks is launched and listens on its Stop hook"),
    Effect.gen(function* () {
      const goal =
        "This lead is an automated end-to-end test of the Board watcher on throwaway tasks, not a project: do not " +
        "load any skill, do not do the start routine and do not write a state note. End your turn now, without any " +
        "tool call. Whenever you are woken later, end your turn at once without any tool call."
      const { pane } = yield* launched(
        lead,
        session,
        [
          "lead",
          lead,
          channel,
          "--model",
          "haiku",
          "--cwd",
          world.work,
          "--session",
          session,
          "--prompt",
          goal,
          "--",
          ...world.claudeArgs
        ],
        lead
      )
      const listener = yield* listenerOf(world.state.db, lead, "3 minutes")
      return { value: pane, evidence: `${pane.block}, agent pid ${pane.pid}; listener pid ${listener}` }
    })
  )

  const pausedProfile = `e2e${world.run}-paused`
  const pausedUp = rec.check(
    spec("a worker gives its task back and listens on its Stop hook"),
    Effect.gen(function* () {
      const task = yield* board.create(
        `${throwaway(world.run)} Do nothing: no claim, no reply, no tool. End your turn now, and at once whenever you ` +
          "are woken later.",
        { wake: lead },
        channel
      )
      const { pane } = yield* worker(pausedProfile, task)
      const listener = yield* listenerOf(world.state.db, pausedProfile, "3 minutes")
      const steps = board.as(pausedProfile)
      yield* steps.claim(task)
      yield* steps.release(task)
      return { value: { pane, task }, evidence: `#${task}: ${pane.block}; listener pid ${listener}` }
    })
  )
  const [leadPane, pausedWorker] = yield* Effect.all([leadUp, pausedUp], { concurrency: "unbounded" })

  const proxy = yield* rec.check(
    spec("a proxy of the run's Board runs for the watcher"),
    Effect.map(Proxy.make(board.url, Path.join(world.root, "proxy.log")), (proxy) => ({
      value: proxy,
      evidence: `${proxy.url} in front of ${board.url}`
    }))
  )
  const round = yield* rec.after(
    { step: "the proxy and the paused worker", value: Option.all({ proxy, paused: pausedWorker }) },
    spec("four tasks are parked until the same second; two armed with a change of hold"),
    ({ proxy, paused }) =>
      Effect.map(parkRound(proxy, call, channel, lead, paused.task), (round) => ({
        value: round,
        evidence: `#${round.plain}, #${round.paused}, #${round.reworded}, #${round.same} until ${round.until}`
      }))
  )

  // Only the park races need the proxy.
  const parks = yield* Scope.fork(yield* Effect.scope)
  const watching = yield* rec.after(
    { step: "the proxy", value: proxy },
    spec("the watcher runs on the run's state and its own channel, from just past the parks' time"),
    (proxy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const due = Option.map(round, ({ until }) => Date.parse(until) + 1500 - now)
        yield* Effect.sleep(
          Duration.millis(
            Math.max(
              0,
              Option.getOrElse(due, () => 0)
            )
          )
        )
        const token = yield* Proxy.localToken(board.url)
        const watcher = yield* ShadowWatcher.start(proxy.url, token, monitor, channel).pipe(Scope.provide(parks))
        return { value: watcher, evidence: `${monitor} on ${channel}, its log ${watcher.log}` }
      })
  )
  const both = { step: "the parks and the watcher", value: Option.all({ round, watcher: watching, proxy }) }

  const released = yield* rec.after(
    both,
    spec("a timed park is released once its time passes: its hold lifted, on a later task and on a paused one"),
    ({ round, watcher }) =>
      Effect.gen(function* () {
        const lines = yield* Effect.forEach([round.plain, round.paused], (task) =>
          Effect.gen(function* () {
            const done = yield* settled(watcher, task)
            const now = yield* holdNow(task)
            if (Option.isSome(now.hold)) return yield* mismatch(`#${task} is still held: ${holdWords(now.hold)}`)
            return yield* Option.match(done.released, {
              onNone: () => mismatch(`#${task} was skipped, not released: ${Option.getOrElse(done.skipped, () => "")}`),
              onSome: Effect.succeed
            })
          })
        )
        return { value: round, evidence: `neither is held; the watcher logged: ${lines.join(" | ")}` }
      })
  )

  const notLifted = (name: string, pick: (round: Round) => readonly [string, HoldNow]) =>
    rec.after(both, spec(name), ({ round, watcher, proxy }) =>
      Effect.gen(function* () {
        const [task, expected] = pick(round)
        const done = yield* settled(watcher, task)
        const change = yield* Effect.flatMap(proxy.fired(task), (fired) =>
          Option.match(fired, {
            onNone: () => mismatch(`the change on #${task} was never made`),
            onSome: Effect.succeed
          })
        )
        yield* Option.match(done.released, {
          onNone: () => Effect.void,
          onSome: (line) => mismatch(`released all the same: ${line}; the change: ${change}`)
        })
        const now = yield* holdNow(task)
        const same = Option.exists(
          now.hold,
          (hold) => hold.words === expected.words && Equal.equals(hold.kind, expected.kind)
        )
        if (!same)
          return yield* mismatch(
            `#${task} is ${holdWords(now.hold)}, not held as "${holdWords(Option.some(expected))}"`
          )
        return proved(
          `${change}; the watcher logged: ${Option.getOrElse(done.skipped, () => "")}; #${task} is still ${holdWords(now.hold)}`
        )
      })
    )
  yield* notLifted("a hold changed while due, to other words, is not lifted", (round) => [
    round.reworded,
    { kind: Option.none(), words: round.rewordedWords }
  ])
  yield* notLifted("a hold changed while due, to the same words with another kind, is not lifted", (round) => [
    round.same,
    { kind: Option.some("blocked"), words: round.sameWords }
  ])

  /** The watcher's unblock of `task` wakes `profile` in `pane`: its listener logs it, its session takes it as a turn. */
  const wokenBy = (profile: string, pane: Pane, task: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      // The log names only the wake's first event, maybe another task's release: the transcript says which it carried.
      const row = yield* wokeAfter(world.state.db, profile, 0, "2 minutes", Option.some(monitor))
      const file = yield* transcriptOf(pane)
      yield* poll(
        `the wake on #${task} in ${file}`,
        "2 minutes",
        Effect.map(fs.readFileString(file).pipe(unavailable(file)), (text) =>
          heardRelease(text, task, monitor) ? Option.some(file) : Option.none()
        )
      )
      return proved(
        `${row.at} ${row.line}; the agent's session ${Path.basename(file)} says ${monitor} lifted the hold of #${task}`
      )
    })
  yield* rec.after(
    { step: "the lead and the release", value: Option.all({ pane: leadPane, round: released }) },
    spec("the unblock wakes the listening lead: its listener logs the wake, and its agent takes it as a turn"),
    ({ pane, round }) => wokenBy(lead, pane, round.plain)
  )
  yield* rec.after(
    { step: "the paused worker and the release", value: Option.all({ paused: pausedWorker, round: released }) },
    spec("the unblock wakes the paused worker: its listener logs the wake, and its agent takes it as a turn"),
    ({ paused, round }) => wokenBy(pausedProfile, paused.pane, round.paused)
  )

  // Exit attribution requires the exact Board URL saved by launch.sh.
  yield* Scope.close(parks, Exit.void)
  const alerts = yield* rec.check(
    spec("the alert watcher uses the same Board URL as the workers"),
    Effect.gen(function* () {
      const token = yield* Proxy.localToken(board.url)
      const watcher = yield* ShadowWatcher.start(board.url, token, `e2e${world.run}-alerts`, channel)
      return { value: watcher, evidence: `${watcher.profile} on ${channel} at ${board.url}` }
    })
  )
  const up = { step: "the alert watcher", value: alerts }
  const blocked = Effect.gen(function* () {
    const profile = `e2e${world.run}-blocked`
    const atPrompt = yield* rec.after(
      up,
      spec("a worker at a prompt (AskUserQuestion) is reported to its lead: BLOCKED"),
      (watcher) =>
        Effect.gen(function* () {
          const task = yield* board.create(
            `${throwaway(world.run)} Use the AskUserQuestion tool once, to ask "Shall the e2e check go on?" with ` +
              "the options Yes and No. Do nothing else: no claim, no reply, no other tool.",
            { wake: lead },
            channel
          )
          const { pane } = yield* worker(profile, task)
          const alert = yield* alertOf(task, watcher.profile, "BLOCKED", "4 minutes")
          return { value: { pane, task }, evidence: `#${alert.id}: ${alert.text}` }
        })
    )
    yield* rec.after(
      { step: "BLOCKED", value: Option.all({ at: atPrompt, watcher: alerts }) },
      spec("a worker pane that closes with its task ready is CRASHED before claim"),
      ({ at: { pane, task }, watcher }) =>
        Effect.gen(function* () {
          // A worker may claim before it asks, whatever its brief says: closing its pane then is a crash (CRASHED,
          // checked above). Its claim is given back first, as the worker, so the pane closes with the task ready.
          const claimed = Option.contains(stateOf(yield* board.read(task)), "claimed")
          if (claimed) yield* board.as(profile).release(task)
          yield* rex.close(pane.block)
          const alert = yield* alertOf(task, watcher.profile, "CRASHED", "2 minutes")
          if (!alert.text.includes(pane.block) || !alert.text.includes("verify no worker is still running"))
            return yield* mismatch(`expected the ready-pane exit: ${alert.text}`)
          return proved(
            `${claimed ? `#${task}'s claim given back as ${profile}; ` : ""}closed ${pane.block}; #${alert.id}: ${alert.text}`
          )
        })
    )
  })
  const crashed = rec.after(
    up,
    spec("a worker whose agent dies while it holds its task is reported to its lead: CRASHED"),
    (watcher) =>
      Effect.gen(function* () {
        const profile = `e2e${world.run}-crashed`
        const task = yield* board.create(
          `${throwaway(world.run)} Call the orchestration MCP tool \`claim\` once, then end your turn. Do nothing ` +
            "else: no reply, no other tool.",
          { wake: lead },
          channel
        )
        const { pane } = yield* worker(profile, task)
        yield* poll(
          `#${task} claimed by ${profile}`,
          "3 minutes",
          Effect.map(board.read(task), (thread) => Option.filter(stateOf(thread), (state) => state === "claimed"))
        )
        yield* Effect.try({
          try: () => process.kill(pane.pid, "SIGKILL"),
          catch: (cause) => new Unavailable({ what: `killing ${pane.pid}`, cause: String(cause) })
        })
        const alert = yield* alertOf(task, watcher.profile, "CRASHED", "2 minutes")
        return proved(`#${task} claimed; agent ${pane.pid} killed; #${alert.id}: ${alert.text}`)
      })
  )
  yield* Effect.all([blocked, crashed], { concurrency: "unbounded", discard: true })
}).pipe(Effect.scoped)
