/**
 * What an Antigravity worker's pane runs: it waits for the Board and starts `agy` once for each message, in one
 * conversation. The wait is the Stop hook's own listener (`wake.sh --hook`), so a worker hears what any other does,
 * and waiting costs nothing. A line typed in the pane is the next message, and Ctrl-C stops a run.
 */
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import * as Allowances from "@orchestration/agents/Allowances"
import { atomicWriter } from "@orchestration/agents/AtomicWrite"
import { boardCli, Claims } from "@orchestration/agents/Claims"
import { Endpoint, SCRIPTS, settings } from "@orchestration/agents/Launch"
import { flag, worktreesIn } from "@orchestration/agents/Program"
import { filesIn, mcpFile, Pane, settingsFile } from "@orchestration/agents/programs/antigravity"
import { run } from "@orchestration/agents/Run"
import { LeadError } from "@orchestration/agents/StepInputs"
import { Board, Domain, Labels, Time, Wake } from "@orchestration/core"
import { Profile, SessionId } from "@orchestration/core/Ids"
import * as LaunchRecord from "@orchestration/core/LaunchRecord"
import { keysOf } from "@orchestration/core/PostKey"
import { State } from "@orchestration/core/State"
import {
  Array,
  Config,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Queue,
  Result,
  Schema,
  Stdio,
  Stream
} from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

const optional = Schema.OptionFromOptionalKey

/** A line of `agy --output-format stream-json`: each has some of these. */
const Line = Schema.fromJsonString(
  Schema.Struct({
    conversation_id: optional(SessionId),
    step_update: optional(
      Schema.Struct({
        text_delta: optional(Schema.String),
        state: optional(Schema.String),
        tool_name: optional(Schema.String)
      })
    ),
    result: optional(
      Schema.Struct({
        status: Schema.String,
        error: optional(Schema.String),
        denied_actions: Schema.Array(Schema.Struct({ action: Schema.String })).pipe(
          Schema.withDecodingDefaultKey(Effect.succeed([]))
        )
      })
    )
  })
)
type Line = typeof Line.Type

const refusedWords = (actions: ReadonlyArray<string>) =>
  `A step of yours was refused (${actions.join(", ")}), and nobody can approve it here. Do not do the same another way. ` +
  "Say with ask_lead what you wanted to do and why, and go on with what does not need it."
const HALFWAY = "You were stopped halfway through this message. See what is done already, then finish it:"
const TYPED = "From the director, typed in your pane:"
// A wake that came in the same moment is dropped for the line, though the Board has it as heard.
const MISSED = "Read your task again too: a post you have not seen may be on it."
/** The longest message a run is given: an argument holds at most 128 KiB. */
const LONGEST = 40_000
const CUT = "[Cut here, as it was too long for one message. Read the rest on your task, or ask for it.]"

/** It does not update itself in the middle of a worker's day. */
const NO_UPDATE = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" }

// The model's words are not the terminal's commands.
const say = (text: string) => Effect.sync(() => process.stdout.write(text.replaceAll(/(?![\n\t])\p{Cc}/gu, "")))
/** What the pane shows of itself to Rex (its Program Status Protocol), which a resume and a close read. */
const status = (state: "working" | "idle") =>
  Effect.sync(() => process.stdout.write(`\u001b]7501;state=${state}:app=antigravity\u001b\\`))

/** What the listener says when no news ended its wait: no run starts for it. */
const QUIET = [...Wake.hookRetryLines(), ...Wake.hookRefreshLines()]

/** The listener's wait once the allowance is there again: long enough to read what was posted meanwhile. */
const SOON = { WAKE_REFRESH_SECONDS: "10" }

/** Set by Ctrl-C, which the terminal sends to `agy` and the listener as well. */
let stopped = false

const ownProfile = Config.schema(Profile, "BOARD_PROFILE")
const outside = Layer.mergeAll(Endpoint.probe, State.fromConfig(), Layer.unwrap(Effect.map(ownProfile, Board.layerAs)))

const worker = Effect.fnUntraced(function* (
  dir: string,
  resumed: Option.Option<SessionId>,
  args: ReadonlyArray<string>,
  prompt: Option.Option<string>
) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const endpoint = yield* Endpoint
  const board = yield* Board
  const { launches } = yield* State
  const env = yield* settings
  const profile = yield* ownProfile
  const cli = yield* boardCli
  const claims = Claims.make(spawner, cli, profile, Option.some(env.board))
  const block = yield* Config.schema(LaunchRecord.Pane, "REX_BLOCK")
  const files = filesIn(dir)
  const pane = yield* fs.readFileString(files.pane).pipe(Effect.flatMap(Schema.decodeEffect(Pane)))
  const token = yield* fs.readFileString(pane.tokenFile)
  yield* atomicWriter(fs)(files.mcp, mcpFile(pane, token), 0o600)

  const inHand = files.message(pane.task)
  const keep = (message: string) => atomicWriter(fs)(inHand, message, 0o600)

  let conversation = resumed
  /** Whether `agy` was started and has done nothing yet: no word of its model's and no tool. */
  let silent = false
  /** Whether the lead was told that it does not start, until it does something again. */
  let warned = false
  // From the first line on, so that a worker lost in its first run can be resumed.
  const begins = Effect.fnUntraced(function* (session: SessionId) {
    const first = Option.isNone(conversation)
    if (!first && !Option.contains(conversation, session))
      return yield* new LeadError({ message: `agy began another conversation, ${session}` })
    conversation = Option.some(session)
    if (first) yield* launches.bindSession(block, profile, session).pipe(Effect.ignore)
  })

  const show = ({ step_update }: Line) =>
    Option.match(step_update, {
      onNone: () => Effect.void,
      onSome: ({ text_delta, state, tool_name }) => {
        if (Option.isSome(text_delta) || Option.isSome(tool_name)) silent = warned = false
        if (Option.isSome(text_delta)) return say(text_delta.value)
        if (Option.isNone(tool_name) || Option.contains(state, "ACTIVE")) return Effect.void
        const failed = Option.match(state, { onNone: () => "", onSome: (it) => (it === "DONE" ? "" : ` (${it})`) })
        return say(`\n  · ${tool_name.value}${failed}\n`)
      }
    })

  /** One run of `agy`, on `message`: the steps it refused, none when Ctrl-C stopped it. */
  const runOne = Effect.fnUntraced(function* (message: string) {
    stopped = false
    // `agy` runs all the same without its Board tools, and its model then answers nobody.
    const up = yield* endpoint.up(pane.url)
    silent = up
    if (!up) return yield* new LeadError({ message: "the Board app does not answer" })
    if (stopped) return []
    const worktrees = yield* worktreesIn(env.home)
    yield* atomicWriter(fs)(files.settings, settingsFile(dir, env.home, worktrees), 0o600).pipe(
      Effect.mapError((cause) => new LeadError({ message: `could not write ${files.settings}: ${cause.message}` }))
    )
    const long = message.length > LONGEST
    if (long) yield* say(`(Too long for one message: only its first ${LONGEST} characters are sent.)\n`)
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(
          "agy",
          [
            ...["--add-dir", files.project, "--settings", files.settings],
            ...[...flag("--conversation", conversation), ...args, "--output-format", "stream-json"],
            // An argument holds no NUL, which a Board post may.
            ...["-p", `${message.replaceAll("\0", "\uFFFD").slice(0, LONGEST)}${long ? `\n\n${CUT}` : ""}`]
          ],
          // In the pane's own process group, where Ctrl-C reaches it.
          { cwd: files.work, env: NO_UPDATE, extendEnv: true, stdin: "ignore", stderr: "inherit", detached: false }
        )
      )
      .pipe(Effect.mapError(({ reason }) => new LeadError({ message: `agy could not be run (${reason._tag})` })))
    const last = yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runFoldEffect(
        () => Option.none<Option.Option.Value<Line["result"]>>(),
        Effect.fnUntraced(function* (before, text) {
          const line = Schema.decodeOption(Line)(text)
          if (Option.isNone(line)) return before
          yield* Option.match(line.value.conversation_id, { onNone: () => Effect.void, onSome: begins })
          yield* show(line.value)
          return Option.orElse(line.value.result, () => before)
        })
      )
    )
    const code = yield* handle.exitCode
    yield* say("\n")
    // `agy` may end on a Ctrl-C before this process has heard of it.
    yield* Effect.sleep("200 millis")
    if (stopped) return []
    if (Option.isNone(last)) return yield* new LeadError({ message: `agy exited ${code} without a result` })
    const { status, error, denied_actions } = last.value
    if (status !== "SUCCESS") return yield* new LeadError({ message: Option.getOrElse(error, () => status) })
    return denied_actions.map(({ action }) => action)
  }, Effect.scoped)

  /** Says it here and to its lead on the task, once for each `key`: whether the Board took it. */
  const tell = Effect.fnUntraced(
    function* (text: string, ...key: ReadonlyArray<string>) {
      yield* say(`${text}\n`)
      const { message } = yield* board.thread(pane.task)
      const lead = Domain.actorOf(message.by.principal, Labels.leadOf(pane.channel, message.labels))
      const id = keysOf("worker")(pane.task, ...key)
      yield* board.reply(pane.channel, pane.task, `${Domain.mention(lead)} ${text}`, { id })
    },
    (effect) => Effect.isSuccess(effect)
  )

  const holdRefused = Effect.fnUntraced(function* (actions: ReadonlyArray<string>) {
    const thread = yield* Effect.result(board.thread(pane.task))
    if (Result.isFailure(thread))
      return yield* say(`Could not check #${pane.task} after refusal: ${thread.failure.message}\n`)
    const claimed = Option.exists(
      Option.fromNullishOr(thread.success.message.task),
      (task) => Domain.isClaimed(task) && Domain.claimedBy(task, profile)
    )
    if (!claimed) return
    const list = Array.dedupe(actions).join(", ")
    const reason = `Refused step (${list}); the worker stopped without asking its lead.`
    const held = yield* Effect.result(claims.block(pane.task, Domain.Hold.cases.Question.make({ words: reason })))
    if (Result.isSuccess(held)) return yield* say(`${reason} Held the task on a question for the lead.\n`)
    const now = yield* DateTime.now
    const words = `Antigravity refused a step (${list}), stopped without asking, and could not hold the task: ${held.failure.message}.`
    yield* tell(words, "refused", block, DateTime.formatIso(now))
  })

  /** Its allowance as read now, and in it the window that is used up; none when there is no number. */
  const allowance = Effect.gen(function* () {
    const now = yield* DateTime.now
    const known = yield* Allowances.known("antigravity", env, now)
    return Option.map(known, ({ week, hours }) =>
      Array.findFirst([week, ...Option.toArray(hours)], (window) => window.left <= 0)
    )
  })
  /**
   * Waits until the allowance is there again. Nothing listens, so a post waits on the Board. A line typed joins the
   * message in hand, which it gives.
   */
  const untilReset = Effect.fnUntraced(function* (first: DateTime.Utc, message: string) {
    const zone = yield* Time.boardTimeZone
    const words = (at: string) =>
      `Antigravity's allowance is used up until ${Time.dayOf(at, zone)}, ${Time.timeOf(at, zone)}.`
    const iso = DateTime.formatIso(first)
    yield* tell(`${words(iso)} I stopped halfway and go on by myself then.`, "limit", iso)
    yield* status("idle")
    let reset = first
    let whole = message
    while (true) {
      const now = yield* DateTime.now
      const wait = DateTime.distance(now, DateTime.add(reset, { minutes: 1 }))
      const line = yield* typedMessage.pipe(Effect.timeoutOption(wait))
      if (Option.isNone(line)) return whole
      whole = `${whole}\n\n${line.value}`
      yield* keep(whole)
      // Perhaps there is more of it already.
      const spent = yield* allowance
      if (Option.isSome(spent) && Option.isNone(spent.value)) return whole
      reset = Option.match(Option.flatten(spent), { onNone: () => reset, onSome: ({ resets }) => resets })
      yield* say(`${words(DateTime.formatIso(reset))} Your message waits until then.\n`)
    }
  })

  /** Whether the task is held, which a Board that does not answer may hide. */
  const held = board.thread(pane.task).pipe(
    Effect.map(({ message }) => Option.exists(Option.fromNullishOr(message.task), Domain.isBlocked)),
    Effect.orElseSucceed(() => true)
  )

  /**
   * Waits on the Board as the Stop hook does: its news, none when it is only time to try a failed turn again, in about
   * 15 minutes or `soon`. A task that is finished or in another pane has neither, and one that is held only news.
   */
  const listen = Effect.fnUntraced(function* (failed: boolean, soon: boolean) {
    let extra = soon ? SOON : {}
    while (true) {
      stopped = false
      const { code, err } = yield* run(spawner, Path.join(SCRIPTS, "wake.sh"), ["--hook"], {
        limit: "1 day",
        detached: false,
        input: JSON.stringify({
          session_id: Option.getOrUndefined(conversation),
          hook_event_name: failed ? "StopFailure" : "Stop"
        }),
        env: extra,
        extendEnv: true
      }).pipe(Effect.orElseSucceed(() => ({ code: 1, err: "" })))
      if (code === 2) {
        const lines = err.split("\n").filter((line) => !QUIET.includes(line))
        const news = Option.liftPredicate(lines.join("\n").trim(), (text) => text !== "")
        if (!failed || Option.isSome(news)) return news
        const waits = yield* held
        if (!waits) return news
        extra = {}
        continue
      }
      // Ctrl-C ends the listener too.
      if (stopped) continue
      // Its task may be finished, or not yet be this pane's, as just after a resume.
      yield* Effect.sleep("1 minute")
    }
  })

  const typed = yield* Queue.unbounded<string>()
  const stdio = yield* Stdio.Stdio
  yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => line.trim() !== ""),
    Stream.runForEach((line) => Queue.offer(typed, line)),
    Effect.forkScoped
  )

  const typedMessage = Queue.peek(typed).pipe(
    // Lines pasted at once are one message.
    Effect.andThen(Effect.sleep("200 millis")),
    Effect.andThen(Queue.takeAll(typed)),
    Effect.map((lines) => `${TYPED} ${lines.join("\n")}\n\n${MISSED}`)
  )

  /** The next message: news from the Board, or what is typed here. */
  const next = Effect.fnUntraced(function* (failed: boolean, soon: boolean) {
    yield* status("idle")
    yield* say("\nWaits for the Board. Type a message here at any time; Ctrl-C stops a run.\n")
    return yield* Effect.raceFirst(listen(failed, soon), Effect.asSome(typedMessage))
  })

  const left = yield* fs.readFileString(inHand).pipe(
    Effect.option,
    // A new conversation has nothing to finish: the file is an earlier worker's.
    Effect.map(Option.filter(() => Option.isSome(resumed)))
  )
  const both = (one: Option.Option<string>, other: Option.Option<string>) =>
    Option.liftPredicate([...Option.toArray(one), ...Option.toArray(other)].join("\n\n"), (text) => text !== "")

  let message = both(left, prompt)
  let halfway = Option.isSome(left)
  let failed = false
  let soon = false
  let refused = Option.none<Array.NonEmptyReadonlyArray<string>>()
  /** A failed message that waits until its held task is given back, while news has a run of its own. */
  let aside = Option.none<string>()
  while (true) {
    if (Option.isNone(message) || failed) {
      const news: Option.Option<string> = yield* next(failed, soon)
      if (failed && Option.isSome(news)) {
        const waits = yield* held
        if (waits) {
          aside = message
          message = Option.none()
          halfway = false
        }
      }
      message = both(message, news)
    }
    // Neither news nor a message in hand.
    if (Option.isNone(message)) continue
    const whole = [...Option.toArray(aside), message.value].join("\n\n")
    yield* keep(whole)
    yield* status("working")
    yield* say(`\n> ${message.value}\n\n`)
    const end: Result.Result<ReadonlyArray<string>, { readonly message: string }> = yield* Effect.result(
      runOne(halfway ? `${HALFWAY}\n\n${message.value}` : message.value)
    )
    failed = Result.isFailure(end)
    soon = false
    halfway = failed
    if (Result.isFailure(end)) {
      message = Option.some(whole)
      aside = Option.none()
      yield* say(`Antigravity stopped: ${end.failure.message}\n`)
      const spent = yield* Effect.map(allowance, Option.flatten)
      if (Option.isSome(spent)) {
        message = yield* Effect.asSome(untilReset(spent.value.resets, whole))
        soon = true
      } else if (silent && !warned) {
        const now = yield* DateTime.now
        const words = `Antigravity did not start: ${end.failure.message}. I try again about every 15 minutes.`
        warned = yield* tell(words, "start", block, DateTime.formatIso(now))
      }
      continue
    }
    if (!stopped && Option.isNone(refused) && Array.isReadonlyArrayNonEmpty(end.success)) {
      refused = Option.some(end.success)
      message = Option.some(refusedWords(end.success))
      continue
    }
    if (Option.isSome(refused)) {
      const actions = [...refused.value, ...end.success]
      refused = Option.none()
      if (!stopped) yield* holdRefused(actions)
    }
    message = aside
    aside = Option.none()
    failed = halfway = Option.isSome(message)
    if (Option.isSome(message)) yield* keep(message.value)
    else yield* fs.remove(inHand, { force: true })
  }
}, Effect.scoped)

const command = Command.make(
  "agy.sh",
  {
    dir: Argument.String("FOLDER"),
    conversation: Flag.String("conversation").pipe(Flag.withSchema(SessionId), Flag.optional),
    model: Flag.String("model").pipe(Flag.optional),
    effort: Flag.String("effort").pipe(Flag.optional),
    message: Argument.String("MESSAGE").pipe(Argument.optional)
  },
  ({ dir, conversation, model, effort, message }) =>
    worker(dir, conversation, [...flag("--model", model), ...flag("--effort", effort)], message)
)

// It stops what runs in the pane, not the pane.
process.on("SIGINT", () => {
  stopped = true
})
await Effect.runPromise(
  Command.runWith(command, { version: "1" })(process.argv.slice(2)).pipe(
    Effect.provide(outside.pipe(Layer.provideMerge(BunServices.layer)))
  )
).catch((error) => {
  process.stderr.write(`agy.sh: ${error}\n`)
  process.exit(1)
})
