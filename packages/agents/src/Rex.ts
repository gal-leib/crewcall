/**
 * Rex, the one typed client for it: the watcher's pane events and a pane's program and process, and the panes
 * `Launch` opens, names, reads and closes. A service, so the tests replace it with a recorder.
 */

import { RexSessionId } from "@orchestration/core/Ids"
import { Pane } from "@orchestration/core/LaunchRecord"
import { RexLink } from "@orchestration/core/Pane"
import {
  Context,
  type Duration,
  Effect,
  Formatter,
  Layer,
  Option,
  Result,
  Schema,
  SchemaGetter,
  SchemaIssue,
  SchemaTransformation,
  Stream
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { run } from "./Run.ts"

// A field Rex leaves out when it has none; null, as a serializer may write it, is none too.
const text = Schema.optional(
  Schema.NullOr(Schema.String).pipe(
    Schema.decodeTo(
      Schema.UndefinedOr(Schema.String),
      SchemaTransformation.transform({ decode: (value) => value ?? undefined, encode: (value) => value ?? null })
    )
  )
)

/**
 * One status record as Rex gives it (`program_status`, or a `program_status_changed` event's `record`); `app` is the
 * program that reports it ("claude-code", "codex"). A record with no `id` is the program's root.
 */
export const StatusRecord = Schema.Struct({ id: text, state: Schema.String, msg: text, updated_at: text, app: text })
export type StatusRecord = typeof StatusRecord.Type

/** The states of a turn going on: a pane in one is not at rest. */
export const BusyState = Schema.Literals(["working", "blocked"])
export const isBusy = Schema.is(BusyState)

/** Whether a status record is its pane's root, its program's own (no `id`); a child's has one. */
export const isRoot = (record: StatusRecord) => !record.id

/** The pane is gone: `rex` exits 3 for a block or session it does not find, and the watcher names both by the pane. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  message: Schema.String
}) {}

/** Rex did not say: it could not be run, timed out, exited otherwise, or its event stream ended. */
export class Unavailable extends Schema.TaggedError<Unavailable>()("Unavailable", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect())
}) {}

/** Rex answered, in a shape the watcher does not read: the `SchemaError` is the cause. */
export class Unrecognised extends Schema.TaggedError<Unrecognised>()("Unrecognised", {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

/** Rex failed, and why (`Effect.catchReason("RexError", "NotFound", ...)`). */
export class RexError extends Schema.TaggedError<RexError>()("RexError", {
  reason: Schema.Union([NotFound, Unavailable, Unrecognised])
}) {
  override get message() {
    return this.reason.message
  }
}

const unavailable = (message: string, cause?: unknown) =>
  new RexError({ reason: new Unavailable(cause === undefined ? { message } : { message, cause }) })

// What Rex said that did not decode: Schema's issues, each with where it is, and the start of what Rex said, on one
// line for the log. Of an event's issues only the deepest are said: of the union's members, the one that read
// furthest is the one the line meant.
const standardIssues = SchemaIssue.makeFormatterStandardSchemaV1()
const describe = (what: string, text: string, cause: Schema.SchemaError, deepestOnly = false) => {
  const all = standardIssues(cause.issue).issues
  const deepest = Math.max(...all.map(({ path }) => path?.length ?? 0))
  const issues = all
    .filter(({ path }) => !deepestOnly || (path?.length ?? 0) === deepest)
    .map(({ message, path }) => (path?.length ? `${message} at ${Formatter.format(path)}` : message))
  return `rex ${what}: ${[...issues, `answer ${Formatter.format(text.slice(0, 80))}`].join("; ")}`
}
// A method's answer of another shape; the SchemaError stays as the cause.
const unrecognised = (what: string, text: string, cause: Schema.SchemaError) =>
  new RexError({ reason: new Unrecognised({ message: describe(what, text, cause), cause }) })

/** An answer of `rex <what>`, decoded: unrecognised when it is of another shape. */
const rexAnswer =
  <A>(schema: Schema.Codec<A, string>, what: string) =>
  (out: string) =>
    Schema.decodeEffect(schema)(out.trim()).pipe(Effect.mapError((cause) => unrecognised(what, out, cause)))

// What kind an event line is: its type, a session event's type, and a block event's name.
const Kind = Schema.Struct({
  type: Schema.String,
  payload: Schema.optionalKey(
    Schema.Struct({
      event: Schema.optionalKey(
        Schema.Struct({
          type: Schema.String,
          payload: Schema.optionalKey(Schema.Struct({ name: Schema.optionalKey(Schema.String) }))
        })
      )
    })
  )
})
const kindOf = ({ type, payload }: typeof Kind.Type) => {
  const event = payload?.event
  if (event === undefined) return type
  return event.type === "block_event" ? (event.payload?.name ?? event.type) : event.type
}

// The kinds the watcher reads; a line of another kind is `Other`, whatever else it holds.
const changed = ["program_status_changed"] as const
const ended = ["child_exited", "block_closed"] as const
const watched = new Set<string>([...changed, ...ended])

const sessionEvent = <E extends Schema.Top>(event: E) =>
  Schema.Struct({ type: Schema.Literal("session_event"), payload: Schema.Struct({ event }) })
const blockEvent = <const N extends ReadonlyArray<string>, P extends Schema.Top>(names: N, payload: P) =>
  sessionEvent(
    Schema.Struct({
      type: Schema.Literal("block_event"),
      payload: Schema.Struct({ block_id: Schema.String, name: Schema.Literals(names), payload })
    })
  )
const decoded = <S extends Schema.Top, T extends Schema.Top>(
  from: S,
  to: T,
  decode: (from: S["Type"]) => T["Encoded"]
) => from.pipe(Schema.decodeTo(to, { decode: SchemaGetter.transform(decode), encode: SchemaGetter.forbiddenEncoding }))

// How a pane's program exited, when Rex says: its exit event carries these two, and no payload is none.
const Exit = Schema.Struct({ exit_code: Schema.optionalKey(Schema.Finite), error: Schema.optionalKey(Schema.String) })

const Other = Schema.TaggedStruct("Other", { kind: Schema.String })
const StatusChanged = Schema.TaggedStruct("StatusChanged", {
  block: Schema.String,
  id: Schema.UndefinedOr(Schema.String),
  record: Schema.toType(StatusRecord)
})
const Ended = Schema.TaggedStruct("Ended", {
  block: Schema.String,
  kind: Schema.Literals(ended),
  exit: Schema.UndefinedOr(Exit)
})

/**
 * A Rex event, as `rex events --all --json` writes it a line, with only what the watcher reads: a pane's program
 * reporting its status, its program exiting or the pane closing; any other kind is `Other`. A line
 * of a kind the watcher reads that does not fit is no event.
 */
export const RexEvent = Schema.toTaggedUnion("_tag")(
  Schema.Union([
    // First: most lines are of kinds the watcher does not read.
    decoded(
      Kind.check(
        Schema.makeFilter((line) => !watched.has(kindOf(line)), { expected: "an event the watcher does not read" })
      ),
      Other,
      (line) => Other.make({ kind: kindOf(line) })
    ),
    decoded(
      blockEvent(changed, Schema.Struct({ id: Schema.optionalKey(Schema.String), record: StatusRecord })),
      StatusChanged,
      ({ payload: { event } }) =>
        StatusChanged.make({
          block: event.payload.block_id,
          id: event.payload.payload.id,
          record: event.payload.payload.record
        })
    ),
    decoded(
      Schema.Union([
        blockEvent(ended, Schema.optionalKey(Schema.NullOr(Exit))),
        sessionEvent(
          Schema.Struct({
            type: Schema.Literals(ended),
            payload: Schema.Struct({ block_id: Schema.String })
          })
        )
      ]),
      Ended,
      ({ payload: { event } }) =>
        event.type === "block_event"
          ? Ended.make({
              block: event.payload.block_id,
              kind: event.payload.name,
              exit: event.payload.payload ?? undefined
            })
          : Ended.make({ block: event.payload.block_id, kind: event.type, exit: undefined })
    )
  ])
)
export type RexEvent = typeof RexEvent.Type

const decodeEvent = Schema.decodeEffect(Schema.fromJsonString(RexEvent))
const decodeKind = Schema.decodeOption(Schema.fromJsonString(Kind))

/** A tab to open: its program, in `cwd`, named `title`; in `session`, else Rex's current one. */
export interface NewWindow {
  readonly session: Option.Option<RexSessionId>
  readonly title: string
  readonly cwd: string
  readonly argv: ReadonlyArray<string>
  /** A new session with this label, when `session` is none or gone; without it, none is Rex's current one. */
  readonly newSession: Option.Option<string>
}

/** How to run `rex`: the program and the arguments every call starts with. */
export interface RexCommand {
  readonly command: string
  readonly args: ReadonlyArray<string>
  /**
   * Whether a call may start the Rex server (no `--autostart=false`): then it runs in this process's group, since a
   * server it starts must outlive the call.
   */
  readonly autostart: boolean
  /** Its whole environment, for a call whose Rex server it may start; this process's when left out. */
  readonly env?: Record<string, string | undefined>
}

// The window and panes returned by session.new_window.
const Opened = Schema.fromJsonString(
  Schema.Struct({ window_id: Schema.String, block_ids: Schema.NonEmptyArray(Schema.OptionFromNullOr(Pane)) })
)
// What session.create answers, with its first window.
const Created = Schema.fromJsonString(
  Schema.Struct({
    session_id: RexSessionId,
    initial_windows: Schema.NonEmptyArray(
      Schema.Struct({ block_ids: Schema.NonEmptyArray(Schema.OptionFromNullOr(Pane)) })
    )
  })
)
// The session ID from session inspect or block inspect.
const Inspected = Schema.fromJsonString(Schema.Struct({ session_id: RexSessionId }))
const InspectedLink = Schema.fromJsonString(
  decoded(
    Schema.Struct({
      session_id: Schema.TemplateLiteral(["session:", Schema.String]),
      block: Schema.Struct({ window_id: Schema.TemplateLiteral(["window:", Schema.String]) })
    }),
    RexLink,
    ({ session_id, block }) => `rex://session/${session_id}?window_id=${block.window_id}` as const
  )
)
// What `config check --json` answers, of which the init.lua it loaded.
const Checked = Schema.fromJsonString(Schema.Struct({ path: Schema.String }))

/** Rex, as `rex` answers it (REX_SERVER names the server). */
/** What reads a pane: `rex block call` and its answer, as `Rex` has it (`processOf`, `statusRecordsOf`). */
export interface PaneReader {
  call(block: string, method: string): Effect.Effect<string, RexError>
}

export class Rex extends Context.Service<
  Rex,
  {
    /**
     * Every Rex event, in any session, as `rex events --all --json` gives them; it fails when the stream ends. A line
     * that is not an event is logged once for its kind, and left out.
     */
    readonly events: Stream.Stream<RexEvent, RexError>
    /** `rex block call` on a pane: the text it answers (`{}` for none), or why Rex gave none. */
    call(block: string, method: string): Effect.Effect<string, RexError>
    /** A background tab, kept open at exit: its pane and the session it opened in. */
    open(window: NewWindow): Effect.Effect<{ readonly pane: Pane; readonly session: RexSessionId }, RexError>
    /** The Rex session a pane is in. */
    sessionOf(block: Pane): Effect.Effect<RexSessionId, RexError>
    /** The link to the tab a pane is in. Rex has 2 seconds to say, since a page asks. */
    linkOf(block: Pane): Effect.Effect<RexLink, RexError>
    /** Closes a pane, and its program with it. */
    close(block: Pane): Effect.Effect<void, RexError>
    readonly configFile: Effect.Effect<string, RexError>
    readonly reloadConfig: Effect.Effect<void, RexError>
  }
>()("@orchestration/agents/Rex") {
  /** `rex` on PATH, which never starts a server: the watcher's. */
  static readonly layer = Layer.suspend(() =>
    Rex.layerWith({ command: "rex", args: ["--autostart=false"], autostart: false })
  )

  static readonly layerWith = (rex: RexCommand) =>
    Layer.effect(
      Rex,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const unread = new Set<string>() // the kinds of line logged as not decoding
        const event = (line: string) =>
          decodeEvent(line).pipe(
            Effect.map(Result.succeed),
            Effect.catch((cause) => {
              const kind = Option.match(decodeKind(line), { onNone: () => "unreadable", onSome: kindOf })
              if (unread.has(kind)) return Effect.succeed(Result.failVoid)
              unread.add(kind)
              const message = describe(`events ${kind}`, line, cause, true)
              return Effect.logWarning(`${message}; lines of this kind are left out`).pipe(Effect.as(Result.failVoid))
            })
          )
        const events = spawner
          .streamLines(ChildProcess.make(rex.command, [...rex.args, "events", "--all", "--json"]))
          .pipe(
            Stream.mapError((cause) => unavailable(String(cause), cause)),
            Stream.filterMapEffect(event),
            Stream.concat(Stream.fail(unavailable("rex events ended")))
          )
        /** `rex ARGS`: what it printed, or why it gave nothing. */
        const rexRun = (args: ReadonlyArray<string>, limit: Duration.Input = "15 seconds") =>
          run(spawner, rex.command, [...rex.args, ...args], {
            limit,
            ...(rex.autostart ? { detached: false } : {}),
            ...(rex.env === undefined ? {} : { env: rex.env })
          }).pipe(
            Effect.mapError((cause) => unavailable(String(cause), cause)),
            Effect.flatMap(({ code, out, err }) => {
              if (code === 0) return Effect.succeed(out)
              const message = err.trim() || `rex exited ${code}`
              // Exit 3 is Rex not finding the target, here the pane's session or the pane itself; a missing method
              // exits 1, no server or a timeout 4.
              return Effect.fail(
                code === 3 ? new RexError({ reason: new NotFound({ message }) }) : unavailable(message)
              )
            })
          )
        const call = (block: string, method: string) =>
          rexRun(["block", "call", "-s", block, "-b", block, method]).pipe(Effect.map((out) => out.trim() || "{}"))
        const inspectSession = (args: ReadonlyArray<string>, what: string) =>
          rexRun(args).pipe(
            Effect.flatMap(rexAnswer(Inspected, what)),
            Effect.map(({ session_id }) => session_id)
          )
        const open = Effect.fnUntraced(function* ({ session: given, newSession, title, cwd, argv }: NewWindow) {
          const block = {
            flavor: "com.superlogical.terminal.shell",
            label: title,
            options: { cwd, command: argv, exit: { on_completion: false } }
          }
          const inNew = Effect.fnUntraced(function* (label: string) {
            const request = JSON.stringify({ label, initial_windows: [{ window_label: title, layout: { block } }] })
            const made = yield* rexRun(["api", "call", "session.create", request], "2 minutes").pipe(
              Effect.flatMap(rexAnswer(Created, "api call session.create"))
            )
            const [pane] = made.initial_windows[0].block_ids
            if (Option.isNone(pane)) return yield* unavailable(`Rex made ${made.session_id} without a pane`)
            return { pane: pane.value, session: made.session_id }
          })
          const inSession = Effect.fnUntraced(function* (session: RexSessionId) {
            const request = JSON.stringify({
              session_id: session,
              window_label: title,
              focus: false,
              layout: { block }
            })
            const opened = yield* rexRun(["api", "call", "session.new_window", request], "2 minutes").pipe(
              Effect.flatMap(rexAnswer(Opened, "api call session.new_window"))
            )
            const [pane] = opened.block_ids
            if (Option.isNone(pane)) return yield* unavailable(`Rex opened ${opened.window_id} without a pane`)
            return { pane: pane.value, session }
          })
          if (Option.isNone(newSession)) {
            const current = inspectSession(["session", "inspect", "--json"], "session inspect")
            const session = yield* Option.match(given, { onSome: Effect.succeed, onNone: () => current })
            return yield* inSession(session)
          }
          if (Option.isNone(given)) return yield* inNew(newSession.value)
          return yield* inSession(given.value).pipe(
            Effect.catchReason("RexError", "NotFound", () => inNew(newSession.value))
          )
        })
        const sessionOf = (block: Pane) =>
          inspectSession(["block", "inspect", "--json", "-s", block, block], "block inspect")
        const linkOf = (block: Pane) =>
          rexRun(["block", "inspect", "--json", "-s", block, block], "2 seconds").pipe(
            Effect.flatMap(rexAnswer(InspectedLink, "block inspect"))
          )
        const close = (block: Pane) => Effect.asVoid(rexRun(["block", "close", "-s", block, block]))
        const configFile = rexRun(["config", "check", "--json"]).pipe(
          Effect.flatMap(rexAnswer(Checked, "config check")),
          Effect.map(({ path }) => path)
        )
        const reloadConfig = Effect.asVoid(rexRun(["config", "reload"]))
        return Rex.of({ events, call, open, sessionOf, linkOf, close, configFile, reloadConfig })
      })
    )
}

/**
 * `shell` is a login shell at its prompt: where a Rex restart leaves a pane whose program it cannot resume, and for a
 * moment one it can.
 */
export const ProcessState = Schema.Literals(["alive", "shell", "stopped", "unknown", "absent"])
export type ProcessState = typeof ProcessState.Type
/** Whether the pane may run its agent: a launch or a close takes no chance on a shell Rex may be resuming it from. */
export const mayRun = Schema.is(ProcessState.pick(["alive", "shell"]))
export const EndState = ProcessState.pick(["stopped", "absent"])
export const isEnded = Schema.is(EndState)
export const ProcessRead = Schema.Struct({
  state: ProcessState,
  pid: Schema.UndefinedOr(Schema.Finite)
})
export type ProcessRead = typeof ProcessRead.Type

// Missing or null last_exit can accompany a running child. A malformed exit is
// inconclusive even with a child, so retain its presence without an exit code.
const lastExit = Schema.NullOr(Exit).pipe(Schema.catchDecoding(() => Effect.succeedSome({})))
const pid = Schema.Finite.pipe(Schema.catchDecoding(() => Effect.succeedNone))
const argv0 = Schema.String.pipe(Schema.catchDecoding(() => Effect.succeedNone))
const foreground = Schema.NullOr(Schema.Struct({ pid: Schema.Finite })).pipe(
  Schema.catchDecoding(() => Effect.succeedNone)
)
const ProcessAnswer = decoded(
  Schema.NullOr(
    Schema.Struct({
      child: Schema.optionalKey(
        Schema.NullOr(Schema.Struct({ pid: Schema.optionalKey(pid), argv0: Schema.optionalKey(argv0) }))
      ),
      foreground: Schema.optionalKey(foreground),
      last_exit: Schema.optionalKey(lastExit)
    })
  ),
  ProcessRead,
  (answer): ProcessRead => {
    // Codex may still hold its session open in the last child's PID.
    const pid = answer?.child?.pid
    if (answer?.last_exit?.exit_code != null) return { state: "stopped", pid }
    if (answer?.child != null && answer.last_exit == null) {
      // A login shell's argv0 starts with `-`. An agent it runs is the foreground in its place.
      const atPrompt =
        pid !== undefined && pid === answer.foreground?.pid && answer.child.argv0?.startsWith("-") === true
      return { state: atPrompt ? "shell" : "alive", pid }
    }
    return { state: "unknown", pid }
  }
)

// A malformed root record must fail the read so close cannot mistake it for an idle pane.
const StatusAnswer = decoded(
  Schema.NullOr(Schema.Struct({ records: Schema.optionalKey(Schema.Array(StatusRecord)) })),
  Schema.Array(StatusRecord),
  (answer) => answer?.records ?? []
)

// A method's answer, decoded from Rex's text in one step: text that is not JSON, or JSON of another shape, is Rex
// not saying.
const answerOf = <S extends Schema.Decoder<unknown>>(schema: S, method: string) => {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema))
  return (rex: PaneReader, block: string): Effect.Effect<S["Type"], RexError> =>
    rex
      .call(block, method)
      .pipe(Effect.flatMap((text) => decode(text).pipe(Effect.mapError((cause) => unrecognised(method, text, cause)))))
}

/** A pane's process, read from Rex; an answer of another shape is Rex not saying, never a pane that exited. */
export const processOf = answerOf(ProcessAnswer, "process")

export const processStateOf = (rex: PaneReader, block: string) =>
  processOf(rex, block).pipe(
    Effect.map((read) => read.state),
    Effect.catchReason("RexError", "NotFound", () => Effect.succeed<ProcessState>("absent"))
  )

/** The status records a pane's programs reported to Rex (`{}`: none); an answer of another shape is Rex not saying. */
export const statusRecordsOf = answerOf(StatusAnswer, "program_status")
