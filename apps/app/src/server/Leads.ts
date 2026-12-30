/**
 * The app's Stop and Start of a lead, and its New project, Close and Open again: `launch.sh lead`, `close` and
 * `resume`, run by the app, and the project's note.
 */
import * as Allowances from "@orchestration/agents/Allowances"
import { launchSettings, newPanePath } from "@orchestration/agents/AppLaunch"
import { processCopies } from "@orchestration/agents/Copies"
import {
  closePaneOf,
  Endpoint,
  LaunchBoard,
  LaunchError,
  launchLead,
  type RecordedLead,
  Request,
  resumeLead,
  type Settings,
  TerminalBoard
} from "@orchestration/agents/Launch"
import { projectOf } from "@orchestration/agents/LaunchArgs"
import { LeadBoard } from "@orchestration/agents/LeadBoard"
import * as Levels from "@orchestration/agents/Levels"
import { installed, programs } from "@orchestration/agents/Programs"
import { isBusy, isEnded, isRoot, processStateOf, Rex, statusRecordsOf } from "@orchestration/agents/Rex"
import { Board, Labels, Pr } from "@orchestration/core"
import { BoardError } from "@orchestration/core/BoardError"
import type { Message } from "@orchestration/core/Domain"
import { Channel, channelNamed, Profile, type RexSessionId, type SessionId } from "@orchestration/core/Ids"
import { Runtime } from "@orchestration/core/LaunchRecord"
import { LeadAction, LeadState } from "@orchestration/core/LeadState"
import * as Owner from "@orchestration/core/Owner"
import { keysOf } from "@orchestration/core/PostKey"
import { isRunning } from "@orchestration/core/Proc"
import { State } from "@orchestration/core/State"
import { openWorkers } from "@orchestration/core/state/Launches"
import { listensIn } from "@orchestration/core/state/Listeners"
import * as Today from "@orchestration/core/Today"
import { hiddenChannels } from "@orchestration/core/TodaySource"
import * as Mcp from "@orchestration/mcp/Mcp"
import { Array, Context, DateTime, Effect, FileSystem, Layer, Option, Record, Ref, Schema, Semaphore } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import type { NewProject } from "../api/Api.ts"

const failed = (message: string) => new BoardError({ operation: "lead", message })
const refuse = (message: string) => Effect.fail(failed(message))
const worded = (error: { readonly message: string }) =>
  failed(error instanceof LaunchError ? error.sentence : error.message)

const REPLACED =
  "This project had a lead whose conversation is gone: go on from the project's note and its tasks on the Board."
const RESUMED =
  "The director started you again from the app. Do your start routine again (the orchestrator skill) and reread the Board."
const REOPENED =
  "The director opened this project again from the app. Do your start routine again (the orchestrator skill), reread the Board and resume the workers its open tasks had."

const isRunningLead = LeadState.isAnyOf(["Working", "Waiting", "Idle", "Starting", "Stuck"])

type Answer = Effect.Effect<LeadState, BoardError>

const unlessShown = (note: Message, shown: string) =>
  Today.shownNote(note) === shown ? Effect.void : refuse("This project changed since the page showed it.")

const ledBy = (notes: ReadonlyMap<string, Message>, lead: string) =>
  [...notes.values()].filter((note) => Option.contains(Today.noteLead(note), lead))

const purposeOf = (note: Message) => Option.map(Owner.noteOf(note), ({ direction }) => direction)

export class Leads extends Context.Service<
  Leads,
  {
    readonly state: (channel: string, lead: string) => Answer
    readonly act: (channel: string, lead: string, action: LeadAction) => Answer
    /** Makes a project: its note, then its lead. One whose lead does not start stays, with a Start on its page. */
    readonly create: (asked: NewProject) => Effect.Effect<{ readonly channel: string }, BoardError>
    /** The repos a new project may start in. */
    readonly folders: Effect.Effect<ReadonlyArray<string>, BoardError>
    /** Closes a project (`open` false) or opens it again, when its note is still the one the page showed. */
    readonly setOpen: (channel: string, open: boolean, shown: string) => Effect.Effect<void, BoardError>
  }
>()("app/server/Leads") {
  static readonly live = (readOnly: boolean) =>
    Layer.effect(
      Leads,
      Effect.gen(function* () {
        // A resumed lead gets this app's own Board and endpoint, also when the app serves them on other ports.
        const listen = yield* Mcp.listenerConfig
        const env = yield* launchSettings(
          Option.match(listen, {
            onNone: () => ({}),
            onSome: ({ board, port }) => ({ BOARD_URL: board, BOARD_MCP_URL: Mcp.endpointOf(port) })
          })
        )
        const board = yield* Board
        const hidden = yield* hiddenChannels
        const { launches, wake } = yield* State
        const rex = yield* Rex
        const context = yield* Effect.context<
          FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner | Rex | State
        >()
        const fs = yield* FileSystem.FileSystem
        // Why a new project's lead did not start, until another try.
        const failures = yield* Ref.make<Readonly<Record<string, string>>>({})

        const newest = (lead: string) =>
          Schema.decodeEffect(Profile)(lead).pipe(
            Effect.flatMap((profile) => launches.newestOf(profile)),
            Effect.map(Option.filter((record): record is RecordedLead => record.role === "lead"))
          )

        const stateOf = Effect.fnUntraced(function* (channel: string, record: RecordedLead) {
          if (record.channel !== channel) return LeadState.cases.Elsewhere.make({ channel: record.channel })
          const { block: pane, agent_session, profile, opened_at } = record
          const listener = yield* wake.listener(profile)
          // One listening from another pane was run by hand since: a Start would open a second lead beside it.
          const byHand = Option.exists(listener, (row) => !row.cancelled && row.pane !== pane && isRunning(row))
          const gone = byHand ? LeadState.cases.ByHand.make({}) : LeadState.cases.Stopped.make({ pane })
          if (Option.isSome(record.closed_at)) return gone
          const process = yield* processStateOf(rex, pane)
          if (isEnded(process)) return gone
          if (process === "shell") return byHand ? gone : LeadState.cases.Shell.make({ pane })
          if (process === "unknown") return yield* refuse(`Rex does not say what runs in ${pane}.`)
          const records = yield* statusRecordsOf(rex, pane)
          // A subagent still at work is the lead at work: a Stop would end it.
          if (Array.some(records, ({ state }) => isBusy(state))) return LeadState.cases.Working.make({ pane })
          const listening = Option.exists(Option.product(listener, agent_session), ([row, session]) =>
            listensIn(row, pane, session)
          )
          if (listening) return LeadState.cases.Waiting.make({ pane })
          if (Array.some(records, isRoot)) return LeadState.cases.Idle.make({ pane })
          // Long enough for a first turn to begin: after that, the page says it has not started.
          const now = yield* DateTime.now
          const late = DateTime.isGreaterThan(now, DateTime.add(opened_at, { minutes: 1 }))
          return late ? LeadState.cases.Stuck.make({ pane }) : LeadState.cases.Starting.make({ pane })
        })

        const listens = Effect.fnUntraced(function* (profile: Profile) {
          return Option.exists(yield* wake.listener(profile), (row) => !row.cancelled && isRunning(row))
        })

        /**
         * The note and folder of the app's own project, when none of its lead listens. One made by hand may have a
         * lead the app knows nothing of; the app's own is `<channel>-lead`, its folder the `made` label.
         */
        const unstarted = Effect.fnUntraced(function* (channel: string, lead: string) {
          const own = lead === Labels.leadOf(channel, {})
          if (!own || (yield* listens(yield* Schema.decodeEffect(Profile)(lead))))
            return Option.none<{ readonly note: Message; readonly folder: string }>()
          const notes = yield* board.stateNotes(channel)
          return Option.fromUndefinedOr(Today.currentNotes(notes).get(channel)).pipe(
            Option.filter((note) => Option.contains(Today.noteLead(note), lead)),
            Option.flatMap((note) => Option.map(Record.get(note.labels, "made"), (folder) => ({ note, folder })))
          )
        })

        const unrecorded = Effect.fnUntraced(function* (channel: string, made: Option.Option<unknown>) {
          if (Option.isNone(made)) return LeadState.cases.ByHand.make({})
          const why = yield* Effect.map(Ref.get(failures), Record.get(channel))
          return LeadState.cases.Unstarted.make({ why })
        })

        const state = Effect.fnUntraced(function* (channel: string, lead: string) {
          const record = yield* newest(lead)
          if (Option.isNone(record)) return yield* unrecorded(channel, yield* unstarted(channel, lead))
          return yield* stateOf(channel, record.value)
        }, Effect.mapError(worded))

        // The lead keeps the PATH it was launched with, not the app's.
        const settingsOf = (record: { readonly env: RecordedLead["env"] }): Settings => ({
          ...env,
          panePath: Option.getOrElse(Record.get(record.env, "PATH"), () => env.panePath)
        })
        // A worktree's `.git` is a file: only a repo of its own counts.
        const folders = Effect.gen(function* () {
          const cwds = yield* Effect.map(launches.all, (all) => new Set(all.map(({ cwd }) => cwd)))
          const repos = yield* Effect.filter(
            cwds,
            (cwd) =>
              fs.stat(`${cwd}/.git`).pipe(
                Effect.map(({ type }) => type === "Directory"),
                Effect.orElseSucceed(() => false)
              ),
            { concurrency: 16 }
          )
          return repos.sort()
        }).pipe(Effect.mapError(worded))

        // The form offers these; a note's label can be rewritten, so a folder is checked each time.
        const checked = Effect.fnUntraced(function* (folder: string) {
          if (folder !== env.home && !(yield* folders).includes(folder))
            return yield* refuse(`A project starts in your home folder or a repo the form lists, not ${folder}.`)
          return folder
        })

        // Two copies of a lead answer each wake twice: before a fresh one, look in every pane and for a listener.
        const notRunning = Effect.fnUntraced(function* (lead: string, session: Option.Option<SessionId>) {
          const profile = yield* Schema.decodeEffect(Profile)(lead)
          // A runtime's scan, not the launch's, also sees a bare `claude` or `codex`; any runtime's matches them all.
          // As a launch does, it passes over processes it cannot read.
          const copies = yield* processCopies(
            fs,
            env.proc,
            Runtime.literals[0] ?? "launch"
          )(session, profile).pipe(Effect.orElseSucceed(() => []))
          if (copies.length > 0 || (yield* listens(profile)))
            return yield* refuse(`${lead} is already running, so no lead was started.`)
        })

        /** `launch.sh lead` on the Hard list, as for new work, in a Rex session of the project's own. */
        const newLead = Effect.fnUntraced(function* (
          channel: string,
          profile: string,
          cwd: string,
          session: Option.Option<RexSessionId>,
          goal: Option.Option<string>
        ) {
          const levels = yield* Levels.read(env.home)
          const models = levels.hard.models.filter(({ runtime }) => programs[runtime].leads)
          if (models.length === 0)
            return yield* refuse("Your Hard list has no program that can lead: add one under Settings.")
          const settings = { ...env, panePath: yield* newPanePath }
          const on = installed(settings)
          const left = yield* Allowances.read(
            settings,
            models.map(({ runtime }) => runtime).filter((runtime) => on[runtime])
          )
          const { runtime, model, effort } = yield* Levels.choose(
            { ...levels, hard: { ...levels.hard, models } },
            "hard",
            { byDirector: Option.none(), byLead: Option.none(), model: Option.none() },
            left,
            on
          )
          const named = yield* Schema.decodeEffect(Channel)(channel)
          const request = Request.cases.Lead.make({
            profile: yield* Schema.decodeEffect(Profile)(profile),
            channel: named,
            goal,
            runtime,
            model,
            title: Option.none(),
            cli: programs[runtime].effort(effort),
            cwd: Option.some(cwd),
            session,
            newSession: Option.some(projectOf(named))
          })
          yield* launchLead(request, settings)
        })

        const start = Effect.fnUntraced(function* (record: RecordedLead, prompt: string) {
          const kept = yield* Option.match(record.agent_session, {
            onNone: () => Effect.succeed(false),
            onSome: (session) => programs[record.runtime].conversation(session, env.homes[record.runtime])
          })
          const { channel, profile, cwd, rex_session } = record
          if (!kept) {
            yield* notRunning(profile, record.agent_session)
            return yield* newLead(channel, profile, cwd, rex_session, Option.some(`${REPLACED} ${prompt}`))
          }
          yield* resumeLead(record, settingsOf(record), prompt)
        })

        // Each does nothing when the lead already is as asked: a second tap, or another tab, finds what the first did.
        const change = Effect.fnUntraced(function* (channel: string, lead: string, action: LeadAction) {
          const record = yield* newest(lead)
          if (Option.isNone(record)) {
            const made = yield* unstarted(channel, lead)
            if (!LeadAction.guards.StartFirst(action) || Option.isNone(made)) return yield* unrecorded(channel, made)
            const folder = yield* checked(made.value.folder)
            yield* notRunning(lead, Option.none())
            yield* Ref.update(failures, Record.remove(channel))
            yield* newLead(channel, lead, folder, Option.none(), purposeOf(made.value.note))
            return yield* state(channel, lead)
          }
          const notes = yield* board.stateNotes(channel)
          const named = Option.fromUndefinedOr(Today.currentNotes(notes).get(channel)).pipe(
            Option.flatMap(Today.noteLead)
          )
          if (!Option.contains(named, lead))
            return yield* refuse("This project's note does not name this lead, so nothing was done.")
          const before = yield* stateOf(channel, record.value)
          const stop = closePaneOf(record.value, settingsOf(record.value))
          const run = LeadAction.match(action, {
            Start: () => (LeadState.guards.Stopped(before) ? Option.some(start(record.value, RESUMED)) : Option.none()),
            Stop: () => (isRunningLead(before) ? Option.some(stop) : Option.none()),
            // Rex may resume an agent in that very pane: what runs in it is read right before the close.
            CloseTab: () =>
              Option.some(
                closePaneOf(
                  record.value,
                  settingsOf(record.value),
                  stateOf(channel, record.value).pipe(
                    Effect.map(LeadState.guards.Shell),
                    Effect.mapError((error) => new LaunchError({ message: error.message, notes: [] }))
                  )
                )
              ),
            // It has a record: a lead of this project has started.
            StartFirst: () => Option.none()
          })
          if (Option.isNone(run) || LeadAction.guards.StartFirst(action)) return before
          if (record.value.block !== action.pane)
            return yield* refuse("It changed after this page read it, so nothing was done.")
          yield* run.value
          return yield* state(channel, lead)
        })

        /** The channel's lead as its note names it, when the app launched it there. */
        const leadOf = Effect.fnUntraced(function* (channel: string, note: Message) {
          const named = Today.noteLead(note)
          if (Option.isNone(named)) return Option.none<RecordedLead>()
          const record = yield* newest(named.value)
          return Option.filter(record, (found) => found.channel === channel)
        })

        // The lead first, so it does not react to its workers stopping; then the label, once all have stopped.
        const close = Effect.fnUntraced(function* (channel: string, shown: string) {
          const all = yield* board.stateNotes()
          const notes = all.filter((note) => note.channel === channel)
          const note = Option.fromUndefinedOr(Today.currentNotes(notes).get(channel))
          if (Option.isNone(note)) return
          yield* unlessShown(note.value, shown)
          const lead = yield* leadOf(channel, note.value)
          if (Option.isSome(lead)) {
            const now = yield* stateOf(channel, lead.value)
            if (isRunningLead(now) || LeadState.guards.Shell(now)) {
              // Stopping it would stop its other projects too.
              const also = ledBy(Today.currentNotes(all), lead.value.profile).filter(
                (other) => other.channel !== channel
              )
              if (also.length > 0)
                return yield* refuse(
                  `Its lead also leads ${also.map((other) => other.channel).join(" and ")}, so nothing was closed.`
                )
              yield* closePaneOf(lead.value, settingsOf(lead.value))
            }
          }
          const launched = yield* launches.all
          for (const worker of openWorkers(launched, channel, env.board)) {
            yield* closePaneOf(worker, settingsOf(worker)).pipe(
              Effect.mapError((error) =>
                failed(`The project is still open: ${worker.profile} did not stop. ${error.sentence}`)
              )
            )
          }
          for (const { id } of notes) yield* board.relabel(channel, id, "current", "closed-project")
        })

        // The label first, so the lead finds its note; a lead that then fails to start has its Start on the page.
        const reopen = Effect.fnUntraced(function* (channel: string, shown: string) {
          const [current, closed] = yield* Effect.all(
            [board.stateNotes(channel), board.stateNotes(channel, "closed-project")],
            { concurrency: "unbounded" }
          )
          const note = Option.fromUndefinedOr(Today.currentNotes(closed, "closed-project").get(channel))
          if (Today.currentNotes(current).has(channel) || Option.isNone(note)) return
          yield* unlessShown(note.value, shown)
          yield* board.relabel(channel, note.value.id, "closed-project", "current")
          const lead = yield* leadOf(channel, note.value)
          if (Option.isNone(lead)) return
          const now = yield* stateOf(channel, lead.value)
          if (LeadState.guards.Stopped(now)) yield* start(lead.value, REOPENED)
        })

        const create = Effect.fnUntraced(function* (asked: NewProject) {
          const channel = channelNamed(asked.name)
          if (channel === "") return yield* refuse("Give it a name with letters in it.")
          const lead = Labels.leadOf(channel, {})
          const note = yield* Schema.decodeEffect(Owner.Note)({
            direction: asked.purpose.trim(),
            stuck: [],
            next: "Plan the first tasks with you."
          }).pipe(Effect.mapError(() => failed("Say what it is for in one line of at most 220 characters.")))
          const folder = yield* checked(Option.getOrElse(asked.folder, () => env.home))
          const current = Today.currentNotes(yield* board.stateNotes())
          const closed = yield* board.stateNotes(undefined, "closed-project")
          const open = Option.fromUndefinedOr(current.get(channel))
          // The same tap again, or one retried after a lost connection: the first one made it. Its lead may have
          // rewritten the note since, so a label says what was asked.
          const wanted = keysOf("lead")("new", channel, note.direction, folder)
          if (Option.exists(open, (found) => found.labels.asked === wanted)) return { channel }
          if (Option.isNone(open) && closed.some((found) => found.channel === channel))
            return yield* refuse(
              `${channel} is a closed project: open it again under Projects, Closed, or choose another name.`
            )
          // Also taken: a lead of that profile anywhere, closed too, and a channel the app keeps or hides.
          if (
            channel === Pr.channel ||
            hidden.has(channel) ||
            ledBy(current, lead).length > 0 ||
            ledBy(Today.currentNotes(closed, "closed-project"), lead).length > 0 ||
            Option.isSome(yield* newest(lead)) ||
            (yield* board.hasThreads(channel))
          )
            return yield* refuse(`The name ${channel} is taken: choose another.`)
          yield* notRunning(lead, Option.none())
          // Written as the new lead, so the note is its own to rewrite.
          yield* LeadBoard.writingAs(lead).post(
            channel,
            `${Owner.noteBlock(note)}\n`,
            { state: "current", wake: lead, made: folder, asked: wanted },
            keysOf("lead")("note", channel, lead)
          )
          yield* newLead(channel, lead, folder, Option.none(), Option.some(note.direction)).pipe(
            Effect.catch((error) => Ref.update(failures, Record.set(channel, worded(error).message)))
          )
          return { channel }
        })

        const lock = yield* Semaphore.make(1)
        // One change at a time, seen through once begun.
        const write = <A, E extends { readonly message: string }>(
          change: Effect.Effect<A, E, Effect.Services<ReturnType<typeof start>>>
        ) =>
          readOnly
            ? refuse("this copy only reads.")
            : change.pipe(
                Effect.provideService(LaunchBoard, LaunchBoard.cursorOnly(board)),
                Effect.provideService(Endpoint, Endpoint.self),
                // The new project's note made its channel.
                Effect.provideService(TerminalBoard, TerminalBoard.of({ createChannel: () => Effect.void })),
                Effect.provide(context),
                Effect.mapError(worded),
                Effect.uninterruptible,
                lock.withPermits(1)
              )
        return Leads.of({
          state: (channel, lead) => state(channel, lead).pipe(Effect.provide(context)),
          act: (channel, lead, action) => write(change(channel, lead, action)),
          create: (asked) => write(create(asked)),
          folders,
          setOpen: (channel, open, shown) => write(open ? reopen(channel, shown) : close(channel, shown))
        })
      })
    )

  /** Sample leads, held in memory: a Stop or Start lasts as long as the server. */
  static readonly sample = Layer.effect(
    Leads,
    Effect.gen(function* () {
      const pane = "block:sample"
      const leads = yield* Ref.make<Readonly<Record<string, LeadState>>>({
        recipes: LeadState.cases.Working.make({ pane }),
        billing: LeadState.cases.Shell.make({ pane }),
        orchestration: LeadState.cases.ByHand.make({})
      })
      const state = (channel: string) =>
        Effect.map(Ref.get(leads), (all) =>
          Option.getOrElse(Record.get(all, channel), () => LeadState.cases.Waiting.make({ pane }))
        )
      return Leads.of({
        state,
        act: (channel, _, action) =>
          Ref.update(leads, (all) => ({
            ...all,
            [channel]: LeadAction.isAnyOf(["Start", "StartFirst"])(action)
              ? LeadState.cases.Waiting.make({ pane })
              : LeadState.cases.Stopped.make({ pane })
          })).pipe(Effect.andThen(state(channel))),
        // The sample's projects do not change.
        setOpen: () => Effect.void,
        create: () => refuse("this copy holds sample projects."),
        folders: Effect.succeed(["/home/sample/toy-shop-site"])
      })
    })
  )
}
