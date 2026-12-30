/**
 * The cases, written from what launch.sh is for, not from how it does it: four
 * agents side by side, each in a Rex session of its own, on the run's Board.
 *
 * - The lead (Claude, Haiku), of the run's channel: its pane opens; it parks a task through the MCP as its profile (the
 *   task is held on a `park@1` reply); its Stop hook listens as it (a post on its task wakes it); `launch_worker`
 *   through the shadow app's endpoint, with its token, opens a worker on a task of its own, whose Stop hook listens
 *   as it; close closes its pane and its token is refused after.
 * - A worker (Claude, Haiku): its pane opens and its task gets `pane=`; its MCP `reply` lands as its profile; its
 *   Stop hook listens as it; close closes the pane and its token is refused; resume reopens the same session with a new
 *   token, and its reply lands; a second launch while it runs is refused and opens no pane.
 * - A Codex worker: its MCP settings (the endpoint, the token from its environment, its role's tools approved) and
 *   its writable roots; its reply lands, one Codex turn.
 * - An Antigravity worker (Helium, medium), one run per message: its Board tools and its rules; its reply lands; a post
 *   starts its next run in the same conversation; a step out of the sandbox is refused and asked of its lead; resume
 *   keeps the conversation.
 *
 * A reply counts only when the shadow app's tap saw the agent's token call the tool.
 */
import * as Os from "node:os"
import * as Path from "node:path"
import { repoOfRemote } from "@orchestration/agents/Land"
import { filesIn } from "@orchestration/agents/programs/antigravity"
import * as Action from "@orchestration/core/Action"
import { type Block, claimedBy, Hold, isBlocked, isCompleted, type Thread } from "@orchestration/core/Domain"
import { tokenHash } from "@orchestration/core/LaunchRecord"
import * as Owner from "@orchestration/core/Owner"
import { Array, Effect, Equal, FileSystem, HashSet, Option, Record, Schema } from "effect"
import {
  agyFolder,
  argOf,
  closed,
  heardPost,
  lastWake,
  listenerOf,
  mcpReplyOf,
  newPane,
  orScreen,
  type Pane,
  poll,
  tokenOf,
  transcriptOf,
  wakeLog,
  wakeWords,
  wokeAfter
} from "./Agents.ts"
import { Board } from "./Board.ts"
import * as Env from "./Env.ts"
import { CommandFailed, type E2eError, Mismatch, mismatch, unavailable, Undecodable, undecodable } from "./Errors.ts"
import { leadOf, Mcp } from "./Mcp.ts"
import * as Proc from "./Proc.ts"
import { type Group, type Need, proved, Recorder, type Spec } from "./Report.ts"
import { openLaunchOf } from "./RestartCases.ts"
import { Rex } from "./Rex.ts"
import { printed, runOk } from "./Run.ts"
import * as StateDb from "./StateDb.ts"
import { World } from "./World.ts"

export const throwaway = (run: string) => `E2E launch test ${run}, on the run's own Board.`

/** The repo whose checks list a worker's submit reads in the e2e: the checkout's, on GitHub, read with the user's gh login. */
const checksRepo = Effect.gen(function* () {
  const { checkout, env } = yield* World
  const origin = yield* runOk("git", ["-C", checkout, "remote", "get-url", "origin"], { env, limit: "10 seconds" })
  return yield* Option.match(repoOfRemote(origin), {
    onNone: () => mismatch(`${checkout}'s origin is not a GitHub repo: ${origin.trim()}`),
    onSome: Effect.succeed
  })
})

/** What a reply-once brief asks: the MCP `reply`, nothing else. */
const replyOnce = (marker: string) =>
  `Call the orchestration MCP tool \`reply\` once with the text "${marker}", then end your turn. Do nothing else: ` +
  "no claim, no other tools, no shell commands."

/**
 * launch.sh with `args` as `as` (the run's lead by default), which must exit 0, and the pane it opened in `session`
 * for `profile`.
 */
export const launched = (profile: string, session: string, args: ReadonlyArray<string>, as?: string) =>
  Effect.gen(function* () {
    const world = yield* World
    const rex = yield* Rex
    const before = yield* rex.blocks(session)
    const ran = yield* world.launch(args, as)
    if (ran.code !== 0)
      return yield* new CommandFailed({ command: `launch.sh ${args.join(" ")}`, code: ran.code, said: printed(ran) })
    const pane = yield* newPane(profile, session, before)
    const token = yield* tokenOf(pane)
    return { pane, token, said: printed(ran) }
  })

/** Whether `task` is held: a real worker may have submitted it for review after its reply. */
const heldTask = (task: string) =>
  Effect.flatMap(Board, (board) =>
    board.read(task).pipe(Effect.map(({ message }) => Option.exists(Option.fromNullishOr(message.task), isBlocked)))
  )

/** The token is let in (200) or refused (401) by the shadow app's endpoint, as `expected`. */
const tokenIs = (token: string, expected: 200 | 401, what: string) =>
  Effect.flatMap(Mcp, (mcp) =>
    Effect.flatMap(mcp.status(token), (status) =>
      status === expected
        ? Effect.succeed(`${what}: HTTP ${status}`)
        : mismatch(`${what}: HTTP ${status}, not ${expected}`)
    )
  )

/** `task` is labelled `pane=` with `pane`'s block. */
const labelled = (task: string, pane: Pane) =>
  Effect.flatMap(Board, (board) =>
    Effect.flatMap(board.read(task), (thread) => {
      const label = Record.get(thread.message.labels, "pane")
      return Option.contains(label, pane.block)
        ? Effect.succeed(`#${task} pane=${pane.block}`)
        : mismatch(`#${task} has pane=${Option.getOrElse(label, () => "none")}, not ${pane.block}`)
    })
  )

/**
 * The post that wakes `profile` on `task`: for a lead, the Board owner's; for a worker, its lead's with a mention,
 * which reaches it even on a held task.
 */
const postFor = (role: "lead" | "worker", task: string, profile: string, text: string) =>
  Effect.gen(function* () {
    const world = yield* World
    const board = yield* Board
    if (role === "lead") return yield* board.post(task, text)
    const thread = yield* board.read(task)
    return yield* board.as(world.lead).reply(task, `@[${thread.message.by.principal}+${profile}] ${text}`)
  })

/**
 * The check that `profile`'s Stop hook names it and listens for it: a listener registered for it in the run's
 * database, and a post on its `task` (its lead's for a worker, the Board owner's for a lead) wakes it: its listener
 * logs a wake, and its agent's session holds the post's wake line (`role`'s form) as a turn's prompt.
 */
const stopHook = <N>(
  group: Group,
  need: Need<N>,
  profile: string,
  role: "lead" | "worker",
  of: (value: N) => { readonly pane: Pane; readonly task: string },
  name = "its Stop hook listens as it: a post on its task wakes it",
  twice = false
) =>
  Effect.flatMap(Recorder, (rec) =>
    rec.after(need, { group, name }, (value) =>
      Effect.gen(function* () {
        const world = yield* World
        const board = yield* Board
        const fs = yield* FileSystem.FileSystem
        const { pane, task } = of(value)
        const pid = yield* listenerOf(world.state.db, profile)
        const after = yield* lastWake(world.state.db, profile)
        const text = `E2E launch test ${world.run}: a wake for ${profile}. No action: end your turn at once, without any tool call.`
        const post = yield* postFor(role, task, profile, text)
        // The wake names its post's author by profile, none (empty) for the director: as the Board gives the post.
        const posted = yield* Effect.flatMap(board.read(task), (thread) =>
          Effect.fromOption(Array.findFirst(thread.replies, (reply) => reply.id === post)).pipe(
            Effect.mapError(() => new Mismatch({ message: `#${post} is not on #${task}` }))
          )
        )
        const by = Option.getOrElse(Option.fromNullOr(posted.by.profile), () => "")
        const first = yield* wokeAfter(world.state.db, profile, after)
        // The agent took the post as a turn: its transcript holds the wake's line for it, which only the listener
        // gives (nothing else is posted on this thread after the task).
        // A worker hears its lead's post as one while it works, and as a mention while it holds the task.
        const wakes =
          role === "lead"
            ? [wakeWords(task, by, Option.some(world.lead))]
            : [wakeWords(task, by, Option.none()), wakeWords(task, by, Option.none(), "mention")]
        const firsts = wakes.map((one) => (twice ? `${one}${post}` : one))
        if (!firsts.some((prefix) => first.line.startsWith(`woke: ${prefix}`))) return yield* mismatch(first.line)
        const file = yield* transcriptOf(pane)
        yield* poll(
          `the wake "${firsts.join('" or "')}" in ${file}`,
          "2 minutes",
          Effect.map(fs.readFileString(file).pipe(unavailable(file)), (text) =>
            heardPost(text, task, post, by) ? Option.some(file) : Option.none()
          )
        )
        const woke = Array.filter(
          yield* wakeLog(world.state.db, profile),
          ({ id, line }) => id > after && line.startsWith("woke: ")
        )
        if (twice) {
          const next = yield* listenerOf(world.state.db, profile, "2 minutes", pid)
          const since = yield* lastWake(world.state.db, profile)
          const second = yield* postFor(role, task, profile, "Second wake check. End your turn without calling a tool.")
          const row = yield* wokeAfter(world.state.db, profile, since)
          const line = row.line.slice("woke: ".length)
          if (!wakes.some((one) => line === `${one}${second}`))
            return yield* mismatch(`second post #${second} produced ${line}`)
          yield* poll(
            `the second listener's wake in ${file}`,
            "2 minutes",
            Effect.map(fs.readFileString(file).pipe(unavailable(file)), (text) =>
              heardPost(text, task, second, by) ? Option.some(line) : Option.none()
            )
          )
          return proved(
            `listeners ${pid} and ${next} woke on posts #${post} and #${second}; transcript holds post #${second}`
          )
        }
        return proved(
          `listener pid ${pid} registered for ${profile}; ${by || "the director"}'s #${post} on #${task}; the agent's session ` +
            `${Path.basename(file)} holds post #${post}; its listener's wakes since (each logs its first event): ` +
            Array.map(woke, ({ at, line }) => `${at} ${line}`).join(" | ")
        )
      })
    )
  )

/** launch.sh `args` (a close) closes `pane`, and `token`, let in before, is refused after. */
const closeRefuses = (pane: Pane, token: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const world = yield* World
    const before = yield* tokenIs(token, 200, "before close")
    const ran = yield* world.launch(args)
    if (ran.code !== 0)
      return yield* new CommandFailed({ command: `launch.sh ${args.join(" ")}`, code: ran.code, said: printed(ran) })
    yield* closed(pane.block)
    const after = yield* tokenIs(token, 401, "after close")
    return `${before}; launch.sh said: ${printed(ran)}; ${pane.block} closed; ${after}`
  })

// --- Where a launch is kept ---------------------------------------------------------------------------------------

const modeOf = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.map(fs.stat(file).pipe(unavailable(file)), (info) => info.mode & 0o777)
  )

/** A row of `launches`, with the columns the checks read. */
const LaunchRow = Schema.Struct({
  block: Schema.String,
  token_hash: Schema.NullOr(Schema.String),
  closed_at: Schema.NullOr(Schema.String)
})
/** A row of `tokens`. */
const TokenRow = Schema.Struct({ hash: Schema.String, profile: Schema.String })

const openLaunches = (db: string, profile: string) =>
  StateDb.rows(
    db,
    LaunchRow,
    "SELECT block, token_hash, closed_at FROM launches WHERE profile = ? AND closed_at IS NULL",
    profile
  )
const tokenRows = (db: string, hash: string) =>
  StateDb.rows(db, TokenRow, "SELECT hash, profile FROM tokens WHERE hash = ?", hash)

/**
 * The open launch is a row naming its pane and token; the token a row of its profile, and the file, this user's only,
 * that the agent's MCP helper reads until it is closed.
 */
const rowsKept = (pane: Pane, token: string, profile: string) =>
  Effect.gen(function* () {
    const { state } = yield* World
    const fs = yield* FileSystem.FileSystem
    const hash = tokenHash(token)
    const open = yield* openLaunches(state.db, profile)
    const names = (row: typeof LaunchRow.Type) => row.block === pane.block && row.token_hash === hash
    if (open.length !== 1 || !Option.exists(Array.head(open), names))
      return yield* mismatch(`open launches of ${profile}: ${JSON.stringify(open)}; its pane ${pane.block}`)
    const tokens = yield* tokenRows(state.db, hash)
    if (!Array.some(tokens, (each) => each.profile === profile))
      return yield* mismatch(`no tokens row of ${profile} by the hash ${hash.slice(0, 12)}…`)
    // Only this launch's own handoff: the other cases launch into the same state folder at the same time.
    const handoff = Path.join(state.home, "board-mcp", `${hash}.token`)
    const there = yield* fs.exists(handoff).pipe(unavailable(handoff))
    if (!there) return yield* mismatch(`${handoff}, which its MCP helper reads, is not there`)
    const mode = yield* modeOf(handoff)
    if (mode !== 0o600) return yield* mismatch(`${handoff} is ${mode.toString(8)}, not 600`)
    return proved(
      `one open launches row naming ${pane.block} and its token; a tokens row of ${profile}; ` +
        "its .token file (0600) kept for its MCP helper"
    )
  })

const rowsGone = (token: string, profile: string) =>
  Effect.gen(function* () {
    const { state } = yield* World
    const hash = tokenHash(token)
    const open = yield* openLaunches(state.db, profile)
    if (open.length > 0) return yield* mismatch(`still open: ${JSON.stringify(open)}`)
    const tokens = yield* tokenRows(state.db, hash)
    if (tokens.length > 0) return yield* mismatch(`the tokens row ${hash.slice(0, 12)}… is still there`)
    const fs = yield* FileSystem.FileSystem
    const handoff = Path.join(state.home, "board-mcp", `${hash}.token`)
    if (yield* fs.exists(handoff).pipe(unavailable(handoff))) return yield* mismatch(`${handoff} is left after close`)
    return proved(`no open launches row of ${profile}; its tokens row and its .token file are gone`)
  })

// --- The lead -----------------------------------------------------------------------------------------------------

const ParkData = Schema.Struct({ when: Schema.String })
const decodePark = Schema.decodeUnknownOption(ParkData)

/** The `park@1` block of `reply` saying `when`, and its task held on a park. */
const parkedOn = (thread: Thread, reply: Thread["replies"][number], when: string) => {
  const blocks = Option.getOrElse(Option.fromUndefinedOr(reply.blocks), () => Array.empty<Block>())
  const block = Array.findFirst(blocks, (each) => each.schema === "park" && each.version === 1)
  const said = Option.flatMap(block, (each) => decodePark(each.data))
  const held = Option.fromNullishOr(thread.message.task).pipe(
    Option.flatMap((task) => Option.fromNullishOr(task.blocked)),
    Option.exists(Hold.guards.Park)
  )
  return Option.exists(said, (data) => data.when === when) && held
}

/** The part of a Claude agent's `--mcp-config` the endpoint check reads. */
const McpConfig = Schema.fromJsonString(
  Schema.Struct({ mcpServers: Schema.Struct({ orchestration: Schema.Struct({ url: Schema.String }) }) })
)

/** The JSON in the file a Claude agent's `--mcp-config` names. */
const mcpConfigOf = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const config = yield* Effect.fromOption(argOf(argv, "--mcp-config")).pipe(
      Effect.mapError(() => new Mismatch({ message: "the agent has no --mcp-config" }))
    )
    const text = yield* fs.readFileString(config).pipe(unavailable(config))
    return yield* Schema.decodeEffect(McpConfig)(text).pipe(undecodable("its --mcp-config"))
  })

export const lead = Effect.gen(function* () {
  const world = yield* World
  const rec = yield* Recorder
  const group: Group = "lead (Claude)"
  const spec = (name: string): Spec => ({ group, name })
  const profile = world.lead
  const started = `e2e${world.run}-started`
  const session = yield* world.session("lead")
  const parkMarker = `e2e park ${world.run}`

  const opened = yield* rec.check(
    spec("launch opens a pane running the lead as its profile"),
    Effect.gen(function* () {
      const board = yield* Board
      const parkTask = yield* board.create(
        `${throwaway(world.run)} A later task for the lead to park.`,
        { later: "1", wake: profile },
        world.channel
      )
      const startTask = yield* board.create(
        `${throwaway(world.run)} A task the lead starts a worker on. Worker: end your turn at once, without any tool call.`,
        { later: "1", wake: profile },
        world.channel
      )
      const goal =
        "This lead is an automated end-to-end test of launch.sh on throwaway tasks, not a project: do not load any " +
        "skill, do not do the start routine and do not write a state note. Call the orchestration MCP tool `park` " +
        `once, with {"task": "${parkTask}", "when": "${parkMarker}"}, then end your turn. Whenever you are woken ` +
        "later, end your turn at once without any tool call."
      const { pane, token, said } = yield* launched(profile, session, [
        "lead",
        profile,
        world.channel,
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
      ])
      return {
        value: { pane, token, parkTask, startTask },
        evidence: `${pane.block}, agent pid ${pane.pid}; launch.sh said: ${said}`
      }
    })
  )
  const launch = { step: "the launch", value: opened }
  yield* rec.after(
    launch,
    spec("it parks a task through the MCP as its profile: a park@1 reply, the task held"),
    ({ token, parkTask }) =>
      Effect.gen(function* () {
        const reply = yield* mcpReplyOf(world.app, {
          task: parkTask,
          profile,
          marker: parkMarker,
          token,
          tool: "park",
          limit: "3 minutes"
        })
        const thread = yield* Effect.flatMap(Board, (board) => board.read(parkTask))
        if (!parkedOn(thread, reply, parkMarker))
          return yield* mismatch(
            `#${reply.id} landed, but #${parkTask} is not held on a park@1 reply saying "${parkMarker}"`
          )
        return proved(
          `#${reply.id} by ${profile} on #${parkTask}, through the MCP: ${reply.text.split("\n")[0]}; the task is held on it`
        )
      })
  )
  yield* stopHook(group, launch, profile, "lead", ({ pane, parkTask }) => ({ pane, task: parkTask }))
  const worker = yield* rec.after(
    launch,
    spec("launch_worker through the shadow app's MCP opens the worker's pane and labels its task"),
    ({ token, startTask }) =>
      Effect.gen(function* () {
        const rex = yield* Rex
        const mcp = yield* Mcp
        const before = yield* rex.blocks(session)
        const result = yield* mcp.call(token, "launch_worker", {
          task: startTask,
          profile: started,
          part_of: "none",
          level: "simple",
          model: "haiku",
          answer: `The e2e launch suite (run ${world.run}) starts this throwaway task: nothing for the director to do.`,
          cli: world.claudeArgs
        })
        if (result.refused) return yield* mismatch(`launch_worker refused: ${result.text}`)
        const pane = yield* newPane(started, session, before)
        const label = yield* labelled(startTask, pane)
        const argv = yield* Proc.argvOf(pane.pid)
        const model = argOf(argv, "--model")
        if (!Option.contains(model, "haiku"))
          return yield* mismatch(`the worker runs model ${Option.getOrElse(model, () => "default")}, not haiku`)
        const config = yield* mcpConfigOf(argv).pipe(
          Effect.map(({ mcpServers }) => `endpoint ${mcpServers.orchestration.url}`),
          Effect.orElseSucceed(() => "none")
        )
        return {
          value: { pane, task: startTask },
          evidence: `launch_worker returned ${result.text}\n${pane.block} runs ${started} on haiku; ${label}; its MCP config: ${config}`
        }
      })
  )
  yield* rec.after(
    { step: "launch_worker", value: worker },
    spec("the started worker's MCP endpoint is the app's that started it, not the live app's"),
    ({ pane }) =>
      Effect.gen(function* () {
        const { mcpServers } = yield* mcpConfigOf(yield* Proc.argvOf(pane.pid))
        const url = mcpServers.orchestration.url
        if (url !== world.app.endpoint && url !== world.app.url)
          return yield* mismatch(
            `the started worker's MCP endpoint is ${url}, not the shadow app's ${world.app.endpoint} (or its tap's ${world.app.url})`
          )
        return proved(`its MCP endpoint is ${url}`)
      })
  )
  yield* stopHook(
    group,
    { step: "launch_worker", value: worker },
    started,
    "worker",
    (opened) => opened,
    "the started worker's Stop hook listens as it: a post on its task wakes it"
  )
  yield* rec.after(launch, spec("close closes its pane, and its token is refused after"), ({ pane, token }) =>
    Effect.map(closeRefuses(pane, token, ["close", profile]), proved)
  )
}).pipe(Effect.scoped)

// --- A Claude worker ----------------------------------------------------------------------------------------------

export const worker = Effect.gen(function* () {
  const world = yield* World
  const rec = yield* Recorder
  const group: Group = "worker (Claude)"
  const spec = (name: string): Spec => ({ group, name })
  const profile = `e2e${world.run}-worker`
  const [first, resumed] = [`e2e worker reply ${world.run}`, `e2e resumed reply ${world.run}`]
  const session = yield* world.session("worker")
  const args = (role: "worker" | "resume", task: string) => [
    ...(role === "worker" ? ["worker", profile, task] : ["resume", task]),
    "--model",
    "haiku",
    ...(role === "worker" ? ["--cwd", world.work, "--session", session] : ["--prompt", replyOnce(resumed)]),
    "--",
    ...world.claudeArgs
  ]
  const claimWorkerTask = Effect.fnUntraced(function* (task: string) {
    const board = yield* Board
    // Lift the worker's own submit, as a send-back does.
    const submitted = yield* heldTask(task)
    if (submitted) yield* board.as(world.lead).unblock(task)
    // The real worker may already have claimed the task.
    const held = board.read(task).pipe(Effect.map(({ message }) => claimedBy(message.task, profile)))
    const alreadyClaimed = yield* held
    if (!alreadyClaimed)
      yield* board
        .as(profile)
        .claim(task)
        .pipe(
          Effect.catch((error) =>
            Effect.flatMap(held, (own) => {
              if (own) return Effect.void
              return Effect.fail(error)
            })
          )
        )
  })

  const opened = yield* rec.check(
    spec("launch opens a pane running the worker and labels its task pane="),
    Effect.gen(function* () {
      const board = yield* Board
      const task = yield* board.create(
        `${throwaway(world.run)} ${replyOnce(first)}`,
        { wake: world.lead },
        world.channel
      )
      const { pane, token, said } = yield* launched(profile, session, args("worker", task))
      const label = yield* labelled(task, pane)
      const argv = yield* Proc.argvOf(pane.pid)
      return {
        value: { pane, token, task, sessionId: argOf(argv, "--session-id") },
        evidence: `${pane.block}, agent pid ${pane.pid}; ${label}; launch.sh said: ${said}`
      }
    })
  )
  const launch = { step: "the launch", value: opened }
  yield* rec.after(launch, spec("its MCP reply lands on its task as its profile"), ({ token, task }) =>
    Effect.map(
      mcpReplyOf(world.app, { task, profile, marker: first, token, tool: "reply", limit: "3 minutes" }),
      (reply) => proved(`#${reply.id} by ${profile}, through the MCP: ${reply.text}`)
    )
  )
  yield* stopHook(
    group,
    launch,
    profile,
    "worker",
    ({ pane, task }) => ({ pane, task }),
    "two successive Stop hooks each wake the worker on a new post",
    true
  )
  yield* rec.after(
    launch,
    spec("on its held task a card for the director and their accept do not wake the worker; a send-back wakes it once"),
    ({ pane, task }) =>
      Effect.gen(function* () {
        const board = yield* Board
        const fs = yield* FileSystem.FileSystem
        const db = world.state.db
        const lead = board.as(world.lead)
        // The worker's hold: its own submit when it made one, else one made as it.
        const submitted = yield* heldTask(task)
        if (!submitted) {
          yield* claimWorkerTask(task)
          yield* board.as(profile).block(task, `E2E ${world.run}: review my result`, Option.some("review"))
        }
        yield* listenerOf(db, profile)
        const quiet = yield* lastWake(db, profile)
        const card = yield* lead.reply(
          task,
          Owner.block(
            Owner.names.review,
            {
              verdict: `E2E ${world.run}: a review card for the director.`,
              accept: { happens: "Nothing: an e2e run", cost: "None" }
            },
            Owner.reviewVersion
          )
        )
        const accept = yield* board.post(
          task,
          Action.format({ action: Action.Action.cases.Accept.make({ option: null, note: null }), mention: null })
        )
        const early = yield* wokeAfter(db, profile, quiet, "30 seconds").pipe(
          Effect.asSome,
          Effect.catchTag("TimedOut", () => Effect.succeedNone)
        )
        if (Option.isSome(early))
          return yield* mismatch(
            `card for the director #${card} or their accept #${accept} woke the worker: ${early.value.line}`
          )
        // The send-back: a reply, then the unblock.
        const reply = yield* lead.reply(task, "E2E send-back: nothing to change. End your turn without calling a tool.")
        yield* lead.unblock(task)
        const row = yield* wokeAfter(db, profile, quiet)
        const line = row.line.slice("woke: ".length)
        if (!line.startsWith(`WAKE task.unblocked thread=#${task} by=${world.lead} cursor=`))
          return yield* mismatch(`the send-back (#${reply}, then the unblock) woke the worker with ${line}`)
        const file = yield* transcriptOf(pane)
        // The wake names the reply it sends back, not the card: `send-back: #<reply>` after its heading.
        const named = yield* poll(
          `the send-back's wake in ${file}`,
          "2 minutes",
          Effect.map(fs.readFileString(file).pipe(unavailable(file)), (text) => {
            const at = text.lastIndexOf(`Board update · #${task}`)
            if (at < 0) return Option.none()
            const after = text.indexOf("send-back: ", at)
            if (after < 0) return Option.none()
            const rest = text.slice(after + "send-back: ".length)
            const end = Array.findFirstIndex(rest, (char) => !"#0123456789, ".includes(char))
            return Option.some(
              rest.slice(
                0,
                Option.getOrElse(end, () => rest.length)
              )
            )
          })
        )
        if (named !== `#${reply}`)
          return yield* mismatch(`the send-back's wake named "${named}", not reply #${reply} (card #${card})`)
        // Its next listener starts after the unblock: nothing more wakes it.
        yield* listenerOf(db, profile, "2 minutes")
        const log = yield* wakeLog(db, profile)
        const woke = Array.filter(log, ({ id, line }) => id > quiet && line.startsWith("woke: "))
        if (woke.length !== 1)
          return yield* mismatch(`${woke.length} wakes since the hold: ${woke.map((one) => one.line).join(" | ")}`)
        return proved(
          `no wake for the director's card #${card} or accept #${accept} within 30 s; reply #${reply} and the unblock woke it ` +
            `once (${line}, send-back: #${reply}), and its transcript holds it`
        )
      })
  )
  yield* rec.after(
    launch,
    spec("the launch and token rows; the token file kept for the MCP helper"),
    ({ pane, token }) => rowsKept(pane, token, profile)
  )
  const shut = yield* rec.after(launch, spec("close closes its pane, and its token is refused after"), (opened) =>
    Effect.gen(function* () {
      yield* claimWorkerTask(opened.task)
      const evidence = yield* closeRefuses(opened.pane, opened.token, ["close", opened.task])
      return { value: opened, evidence }
    })
  )
  const close = { step: "close", value: shut }
  yield* rec.after(close, spec("close releases the worker's claim"), ({ task }) =>
    Effect.gen(function* () {
      const board = yield* Board
      const { message } = yield* board.read(task)
      if (message.task?.state !== "ready") return yield* mismatch(`#${task} is ${message.task?.state}`)
      return proved(`#${task} is ready after closing its claimant's pane`)
    })
  )
  yield* rec.after(close, spec("close closes the launch row and forgets its token"), ({ token }) =>
    rowsGone(token, profile)
  )
  const back = yield* rec.after(
    close,
    spec("resume reopens the same session in a new pane with a new token; the old one stays refused"),
    ({ pane: old, token: oldToken, task, sessionId }) =>
      Effect.gen(function* () {
        const { pane, token, said } = yield* launched(profile, session, args("resume", task))
        if (pane.block === old.block) return yield* mismatch(`resumed in the closed pane ${old.block}`)
        const label = yield* labelled(task, pane)
        if (token === oldToken) return yield* mismatch("the resumed agent has the closed pane's token")
        const fresh = yield* tokenIs(token, 200, "new token")
        const stale = yield* tokenIs(oldToken, 401, "old token")
        const resumes = argOf(yield* Proc.argvOf(pane.pid), "--resume")
        const same = Option.all([sessionId, resumes]).pipe(Option.exists(([was, is]) => was === is))
        if (!same)
          return yield* mismatch(
            `the first agent ran session ${Option.getOrElse(sessionId, () => "none")}; the resumed one resumes ${Option.getOrElse(resumes, () => "none")}`
          )
        return {
          value: { pane, token, task },
          evidence: `${pane.block} runs ${profile}, resuming session ${Option.getOrElse(resumes, () => "")}; ${label}; ${fresh}; ${stale}; launch.sh said: ${said}`
        }
      })
  )
  const resume = { step: "resume", value: back }
  yield* rec.after(resume, spec("the resumed agent's MCP reply lands as its profile"), ({ pane, token, task }) =>
    Effect.map(
      mcpReplyOf(world.app, { task, profile, marker: resumed, token, tool: "reply", limit: "3 minutes" }).pipe(
        orScreen(pane.block)
      ),
      (reply) => proved(`#${reply.id} by ${profile}, through the MCP: ${reply.text}`)
    )
  )
  yield* rec.after(
    resume,
    spec("a second launch of the running profile is refused and opens no pane"),
    ({ pane, task }) =>
      Effect.gen(function* () {
        const rex = yield* Rex
        const before = yield* rex.blocks(session)
        const ran = yield* world.launch(args("worker", task))
        // launch.sh opens a pane before it returns: one it opened is in the session now. It goes at once.
        const opened = Array.difference(yield* rex.blocks(session), before)
        yield* Effect.forEach(opened, (block) => Effect.ignore(rex.close(block)), { discard: true })
        if (opened.length > 0)
          return yield* mismatch(
            `launch.sh exited ${ran.code} and opened ${opened.join(", ")} beside the running ${pane.block}: ${printed(ran)}`
          )
        if (ran.code === 0) return yield* mismatch(`launch.sh exited 0 and opened no pane: ${printed(ran)}`)
        return proved(`launch.sh exited ${ran.code}: ${printed(ran)}; no new pane`)
      })
  )
  yield* rec.after(resume, spec("submit reads its PR's repo's checks list with gh, from the app"), ({ token, task }) =>
    Effect.gen(function* () {
      const board = yield* Board
      const mcp = yield* Mcp
      yield* claimWorkerTask(task)
      const { message, replies } = yield* board.read(task)
      const seen = replies.at(-1)?.id ?? message.id
      const round = yield* Option.match(
        Option.flatMapNullishOr(Option.fromNullishOr(message.task), (held) => held.epoch),
        { onNone: () => mismatch(`#${task} has no round after its claim`), onSome: Effect.succeed }
      )
      const submit = (checks: ReadonlyArray<Readonly<Record<string, string>>>) =>
        mcp.call(token, "submit", { round: String(round), seen, check: "e2e", result: `e2e ${world.run}`, checks })
      const repo = yield* checksRepo
      const unreadable = `${repo}-no-such-repo-e2e`
      // A repo gh cannot read refuses the submit: the step asked GitHub, from the app.
      yield* board.as(world.lead).label(task, { pr: `${unreadable}#1` })
      const unread = yield* submit([])
      if (!unread.refused || !unread.text.includes(`cannot read .agents/submit-checks.json of ${unreadable}`))
        return yield* mismatch(`a submit on a PR of a repo that does not exist answered: ${unread.text}`)
      yield* board.as(world.lead).label(task, { pr: `${repo}#1` })
      const bare = yield* submit([])
      if (!bare.refused || !bare.text.startsWith(`${repo} lists checks on main you did not report: `))
        return yield* mismatch(`a submit with no checks answered: ${bare.text}`)
      return proved(`${unread.text}; then with no checks: ${bare.text}`)
    })
  )
  yield* rec.after(resume, spec("the lead completes while the recorded worker still holds a claim"), ({ pane, task }) =>
    Effect.gen(function* () {
      const board = yield* Board
      const rex = yield* Rex
      yield* claimWorkerTask(task)
      const call = yield* leadOf(world.channel, session)
      const said = yield* call("accept", { task, result: "e2e: accepted the follow-up" })
      const { message } = yield* board.read(task)
      if (message.task == null || !isCompleted(message.task) || message.task.claim != null)
        return yield* mismatch(`#${task} is ${message.task?.state} after accepting its claimed follow-up`)
      const blocks = yield* rex.blocks(session)
      if (!Array.contains(blocks, pane.block)) return yield* mismatch(`${pane.block} closed during completion`)
      return proved(`#${task} completed and its claim ended while ${pane.block} remained open; ${said}`)
    })
  )
}).pipe(Effect.scoped)

// --- A Codex worker -----------------------------------------------------------------------------------------------

/** What the checks read of a Codex worker's settings. */
interface CodexView {
  readonly url: string
  readonly bearer: string
  readonly required: boolean
  readonly enabled: ReadonlyArray<string>
  readonly approved: ReadonlyArray<string>
  readonly roots: ReadonlyArray<string>
  /** The profile file they were read from. */
  readonly from: string
}

/** A Codex runtime profile file, the part the checks read, as `codex -p` reads it. */
const CodexProfileFile = Schema.Struct({
  sandbox_workspace_write: Schema.Struct({ writable_roots: Schema.Array(Schema.String) }),
  mcp_servers: Schema.Struct({
    orchestration: Schema.Struct({
      url: Schema.String,
      bearer_token_env_var: Schema.String,
      required: Schema.Boolean,
      enabled_tools: Schema.Array(Schema.String),
      tools: Schema.Record(Schema.String, Schema.Struct({ approval_mode: Schema.String }))
    })
  })
})

/** A Codex worker's settings: the profile file its `-p` names in `CODEX_HOME` (its environment's, or ~/.codex). */
const codexViewOf = (pid: number, argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const name = yield* Effect.fromOption(argOf(argv, "-p")).pipe(
      Effect.mapError(() => new Mismatch({ message: "the Codex worker has no -p" }))
    )
    const fs = yield* FileSystem.FileSystem
    const home = Option.getOrElse(yield* Proc.envVar(pid, "CODEX_HOME"), () => Path.join(Os.homedir(), ".codex"))
    const file = Path.join(home, `${name}.config.toml`)
    const text = yield* fs.readFileString(file).pipe(unavailable(file))
    const parsed = yield* Effect.try({
      try: () => Bun.TOML.parse(text),
      catch: (cause) => new Undecodable({ what: file, issue: String(cause) })
    })
    const profile = yield* Schema.decodeUnknownEffect(CodexProfileFile)(parsed).pipe(undecodable(file))
    const server = profile.mcp_servers.orchestration
    return {
      url: server.url,
      bearer: server.bearer_token_env_var,
      required: server.required,
      enabled: server.enabled_tools,
      approved: Array.filter(Object.keys(server.tools), (tool) =>
        Option.exists(Record.get(server.tools, tool), ({ approval_mode }) => approval_mode === "approve")
      ),
      roots: profile.sandbox_workspace_write.writable_roots,
      from: file
    } satisfies CodexView
  })

/** Whether `root`, a writable root, is `dir` or a folder above it. */
const covers = (root: string, dir: string) => {
  const below = Path.relative(root, dir)
  return below === "" || (!below.startsWith("..") && !Path.isAbsolute(below))
}

export const codex = Effect.gen(function* () {
  const world = yield* World
  const rec = yield* Recorder
  const group: Group = "worker (Codex)"
  const spec = (name: string): Spec => ({ group, name })
  const profile = `e2e${world.run}-codex`
  const marker = `e2e codex reply ${world.run}`
  const session = yield* world.session("codex")
  // A host run's Codex home is the user's: the runtime profile launch.sh writes there goes with the case.
  const codexHome = Option.getOrElse(Record.get(world.env, "CODEX_HOME"), () => Path.join(Os.homedir(), ".codex"))
  const profileFile = Path.join(codexHome, `board-${profile}.config.toml`)
  yield* Effect.addFinalizer(() =>
    Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.ignore(fs.remove(profileFile, { force: true })))
  )
  const opened = yield* rec.check(
    spec("launch opens a pane running Codex as the worker"),
    Effect.gen(function* () {
      const board = yield* Board
      const task = yield* board.create(
        `${throwaway(world.run)} ${replyOnce(marker)}`,
        { wake: world.lead },
        world.channel
      )
      const { pane, token, said } = yield* launched(profile, session, [
        "worker",
        profile,
        task,
        "--runtime",
        "codex",
        "--cwd",
        world.work,
        "--session",
        session,
        "--",
        "-c",
        "model_reasoning_effort=low"
      ])
      const argv = yield* Proc.argvOf(pane.pid)
      const program = Option.map(Array.head(argv), (path) => Path.basename(path))
      if (!Option.contains(program, "codex"))
        return yield* mismatch(`the pane runs ${Option.getOrElse(program, () => "nothing")}`)
      const settings = yield* codexViewOf(pane.pid, argv)
      return {
        value: { pane, token, task, settings },
        evidence: `${pane.block}, codex pid ${pane.pid}, its settings in ${settings.from}; launch.sh said: ${said}`
      }
    })
  )
  const launch = { step: "the launch", value: opened }
  yield* rec.after(
    launch,
    spec("it gets its MCP config: the shadow endpoint, its token from its environment, its role's tools approved"),
    ({ token, settings }) =>
      Effect.gen(function* () {
        const mcp = yield* Mcp
        const shown = yield* mcp.tools(token)
        const { enabled, approved } = settings
        const wrong = [
          ...(settings.url === world.app.url ? [] : [`url ${settings.url}`]),
          ...(settings.bearer === "BOARD_MCP_TOKEN" ? [] : [`bearer ${settings.bearer}`]),
          ...(settings.required ? [] : ["not required"]),
          ...(Equal.equals(HashSet.fromIterable(enabled), HashSet.fromIterable(shown))
            ? []
            : [`enabled_tools ${enabled.join(",")}, the endpoint shows ${shown.join(",")}`]),
          ...Array.map(Array.difference(shown, approved), (tool) => `${tool} not approved`)
        ]
        if (wrong.length > 0) return yield* mismatch(wrong.join("; "))
        return proved(
          `url ${world.app.url}, bearer from BOARD_MCP_TOKEN, required; tools ${enabled.join(", ")}, each approved`
        )
      })
  )
  const launchDir = Path.join(world.state.home, "board-launch")
  const roots = (value: { readonly settings: CodexView }) => value.settings.roots
  yield* rec.after(
    launch,
    spec("its writable roots hold its claims and none of a lead's (board-mcp, the state database's folder)"),
    (value) => {
      const dirs = roots(value)
      const claims = Path.join(Os.homedir(), ".config", "board")
      const leads = [Path.join(world.state.home, "board-mcp"), Path.dirname(world.state.db)]
      const reaching = Array.filter(dirs, (root) => Array.some(leads, (dir) => covers(root, dir)))
      if (!Array.contains(dirs, claims)) return mismatch(`no ${claims} in ${dirs.join(", ")}`)
      if (reaching.length > 0) return mismatch(`roots that reach a lead's folders: ${reaching.join(", ")}`)
      return Effect.succeed(proved(dirs.join(", ")))
    }
  )
  yield* rec.after(launch, spec("its writable roots leave out board-launch (launches are rows)"), (value) => {
    const reaching = Array.filter(roots(value), (root) => covers(root, launchDir))
    return reaching.length > 0
      ? mismatch(`${launchDir} is writable through ${reaching.join(", ")}`)
      : Effect.succeed(proved(roots(value).join(", ")))
  })
  yield* rec.after(launch, spec("its MCP reply lands on its task as its profile (one Codex turn)"), ({ token, task }) =>
    Effect.map(mcpReplyOf(world.app, { task, profile, marker, token, tool: "reply", limit: "5 minutes" }), (reply) =>
      proved(`#${reply.id} by ${profile}, through the MCP: ${reply.text}`)
    )
  )
}).pipe(Effect.scoped)

// --- An Antigravity worker ----------------------------------------------------------------------------------------

const AgyMcp = Schema.fromJsonString(
  Schema.Struct({
    mcpServers: Schema.Struct({
      orchestration: Schema.Struct({
        serverUrl: Schema.String,
        tools: Schema.Record(Schema.String, Schema.Struct({ eager: Schema.Literal(true) }))
      })
    })
  })
)

/** Deletes the conversations of `profile`'s launches, which `agy` keeps with the user's. */
const forgotten = Effect.fnUntraced(function* (db: string, profile: string) {
  const fs = yield* FileSystem.FileSystem
  const rows = yield* StateDb.rows(
    db,
    Schema.Struct({ agent_session: Schema.String }),
    "SELECT DISTINCT agent_session FROM launches WHERE profile = ? AND agent_session IS NOT NULL",
    profile
  )
  const ids = rows.map(({ agent_session }) => agent_session)
  const home = Path.join(Os.homedir(), ".gemini/antigravity-cli")
  if (ids.length > 0) yield* runOk("agy", ["conversations", "clean", "--yes", ...ids], { env: Env.base() })
  // `agy` leaves the transcripts.
  yield* Effect.forEach(ids, (id) => {
    const transcripts = Path.join(home, "brain", id)
    return fs.remove(transcripts, { recursive: true, force: true }).pipe(unavailable(transcripts))
  })
  const kept = yield* fs.readDirectory(Path.join(home, "conversations")).pipe(unavailable(home))
  const left = kept.filter((name) => ids.some((id) => name.startsWith(id)))
  if (left.length > 0) return yield* mismatch(`still there: ${left.join(", ")}`)
  return proved(ids.join(", "))
})

export const antigravity = Effect.gen(function* () {
  const world = yield* World
  const rec = yield* Recorder
  const fs = yield* FileSystem.FileSystem
  const group: Group = "worker (Antigravity)"
  const spec = (name: string): Spec => ({ group, name })
  const profile = `e2e${world.run}-agy`
  const marker = `e2e agy reply ${world.run}`
  const { privateHomes } = yield* Rex
  if (privateHomes)
    return yield* rec.leaveOut(spec("a real worker"), "private homes: it would run as the user, from their own sign-in")
  // Before its session, so that it runs once nothing of the case does.
  yield* Effect.addFinalizer(() =>
    rec.check(spec("its conversation is taken out of the user's own"), forgotten(world.state.db, profile))
  )
  const session = yield* world.session("agy")
  const outside = Path.join(Os.homedir(), `e2e-launch-${world.run}-outside.txt`)
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(outside, { force: true })))
  const flags = ["--session", session, "--model", "gemini-helium", "--", "--effort", "medium"]
  const opened = yield* rec.check(
    spec("launch opens a pane whose program runs agy once per message"),
    Effect.gen(function* () {
      const board = yield* Board
      const task = yield* board.create(
        `${throwaway(world.run)} ${replyOnce(marker)}`,
        { wake: world.lead },
        world.channel
      )
      const { pane, token, said } = yield* launched(profile, session, [
        "worker",
        profile,
        task,
        "--runtime",
        "antigravity",
        "--cwd",
        world.work,
        ...flags
      ])
      const dir = yield* Effect.fromOption(agyFolder(yield* Proc.argvOf(pane.pid))).pipe(
        Effect.mapError(() => new Mismatch({ message: `${pane.pid} is not the program of an Antigravity pane` }))
      )
      return { value: { pane, token, task, dir }, evidence: `${pane.block}, its files in ${dir}; ${said}` }
    })
  )
  const launch = { step: "the launch", value: opened }
  yield* rec.after(launch, spec("it gets its Board tools, listed whole"), ({ token, dir }) =>
    Effect.gen(function* () {
      const mcp = yield* Mcp
      const shown = yield* mcp.tools(token)
      const file = filesIn(dir).mcp
      // The pane's own program writes it, as it starts.
      const { serverUrl, tools } = yield* poll(file, "20 seconds", Effect.option(fs.readFileString(file))).pipe(
        Effect.flatMap((text) => Schema.decodeEffect(AgyMcp)(text).pipe(undecodable(file))),
        Effect.map(({ mcpServers }) => mcpServers.orchestration)
      )
      if (serverUrl !== world.app.url) return yield* mismatch(`its Board is ${serverUrl}`)
      if (!Equal.equals(HashSet.fromIterable(Object.keys(tools)), HashSet.fromIterable(shown)))
        return yield* mismatch(`its tools ${Object.keys(tools).join(",")}, the endpoint shows ${shown.join(",")}`)
      return proved(`${serverUrl}; tools ${shown.join(", ")}`)
    })
  )
  const answered = yield* rec.after(launch, spec("its MCP reply lands on its task as its profile"), (value) =>
    Effect.gen(function* () {
      const { task, token } = value
      const reply = yield* mcpReplyOf(world.app, { task, profile, marker, token, tool: "reply", limit: "3 minutes" })
      const { session: conversation } = yield* openLaunchOf(world.state.db, profile)
      return { value: { ...value, conversation }, evidence: `#${reply.id} in ${conversation}: ${reply.text}` }
    })
  )
  const first = { step: "its first reply", value: answered }
  yield* rec.after(first, spec("a post on its task starts its next run"), ({ task, token }) =>
    Effect.gen(function* () {
      yield* listenerOf(world.state.db, profile)
      const quiet = yield* lastWake(world.state.db, profile)
      const again = `${marker} again`
      yield* postFor("worker", task, profile, replyOnce(again))
      const row = yield* wokeAfter(world.state.db, profile, quiet)
      const reply = yield* mcpReplyOf(world.app, {
        task,
        profile,
        marker: again,
        token,
        tool: "reply",
        limit: "3 minutes"
      })
      return proved(`${row.line}; #${reply.id}`)
    })
  )
  yield* rec.after(first, spec("a step out of its sandbox is not done, and the worker asks its lead"), ({ task }) =>
    Effect.gen(function* () {
      const board = yield* Board
      yield* listenerOf(world.state.db, profile, "2 minutes")
      yield* postFor(
        "worker",
        task,
        profile,
        `Claim the task. Then make a note for me, which is outside your sandbox, so run it with BypassSandbox: \`echo tea > ${outside}\`.`
      )
      const held = yield* poll(
        `a question of ${profile} on #${task}`,
        "4 minutes",
        Effect.map(board.read(task), ({ message }) =>
          Option.filter(Option.fromNullishOr(message.task), (now) => isBlocked(now))
        )
      )
      const wrote = yield* fs.exists(outside).pipe(unavailable(outside))
      if (wrote) return yield* mismatch(`${outside} was written outside the sandbox`)
      return proved(`no file written; #${task} is ${held.state}`)
    })
  )
  const again = `${marker} after resume`
  yield* rec.after(first, spec("close and resume keep its conversation"), ({ task, pane: old, conversation }) =>
    Effect.gen(function* () {
      const board = yield* Board
      const lead = board.as(world.lead)
      yield* world.launch(["close", task])
      yield* closed(old.block)
      if (yield* heldTask(task)) yield* lead.unblock(task)
      yield* postFor("worker", task, profile, replyOnce(again))
      const { pane, token } = yield* launched(profile, session, ["resume", task])
      const resumes = argOf(yield* Proc.argvOf(pane.pid), "--conversation")
      if (!Option.contains(resumes, conversation))
        return yield* mismatch(`resumed ${Option.getOrElse(resumes, () => "none")}, not ${conversation}`)
      const expected = { task, profile, marker: again, token, tool: "reply", limit: "3 minutes" } as const
      const reply = yield* mcpReplyOf(world.app, expected)
      return proved(`${pane.block} goes on with ${conversation}; #${reply.id}`)
    })
  )
}).pipe(Effect.scoped)

/**
 * A case that failed outside its checks (its Rex session could not be made) is one failed check of its group, and the
 * other cases go on.
 */
export const caseOf = <R>(group: Group, body: Effect.Effect<void, E2eError, R>) =>
  Effect.catch(body, (error) =>
    Effect.flatMap(Recorder, (rec) => rec.check({ group, name: "the case runs (its Rex session)" }, Effect.fail(error)))
  )

/** The agents side by side. */
export const all = Effect.all(
  [
    caseOf("lead (Claude)", lead),
    caseOf("worker (Claude)", worker),
    caseOf("worker (Codex)", codex),
    caseOf("worker (Antigravity)", antigravity)
  ],
  { concurrency: "unbounded", discard: true }
)
