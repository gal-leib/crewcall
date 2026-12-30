/**
 * lead: the Board steps a lead runs from its shell, each done whole as its profile (LeadSteps.ts, Land.ts).
 * `scripts/lead.sh` runs it. Its other steps are the MCP endpoint's tools.
 *
 *   lead.sh note --show                          the state note now, and its revision (on stderr)
 *   lead.sh note FILE [--notes FILE] [--base REV]  write the state note whole (REV: the revision you drafted from)
 *   lead.sh land TASK [--answer "THE DIRECTOR'S WORDS"] [--seen ID]
 *                                                after the director's accept: trial, merge, deploy, check, complete; run again
 *                                                after a failure, it goes on from where things are
 *   lead.sh land TASK --undoable "WHAT A REVERT DOES" --reviewed OWNER/REPO#N=HEAD [--seen ID]
 *                                                the same on the director's standing go, without a card (STANDING_GO=on)
 *   lead.sh join [CHANNEL...]                    a session made a lead by hand: the Stop hook listens for it from now on
 *
 * Exit status: 0 done, 1 refused or failed (nothing half-written that a rerun does not finish), 2 usage or no lead
 * profile.
 */
import * as Fs from "node:fs"
import { BunServices } from "@effect/platform-bun"
import { WorkDir } from "@orchestration/agents/Checkouts"
import { boardCli, ReleaseClaim } from "@orchestration/agents/Claims"
import { GitHub } from "@orchestration/agents/GitHub"
import * as Land from "@orchestration/agents/Land"
import { Launches } from "@orchestration/agents/Launches"
import { layerAs } from "@orchestration/agents/LeadBoard"
import * as Lead from "@orchestration/agents/LeadSteps"
import { fromBoard, LeadProfile, Words } from "@orchestration/agents/StepInputs"
import { Board, Domain, Labels } from "@orchestration/core"
import { BoardId, Channel, Profile } from "@orchestration/core/Ids"
import { SessionAgent } from "@orchestration/core/LaunchRecord"
import { State, type StateError } from "@orchestration/core/State"
import { Cause, Config, Console, Effect, Exit, Layer, Option, References, Schema } from "effect"
import { Argument, CliError, Command, Flag } from "effect/cli"
import type { SchemaError } from "effect/Schema"
import type { SqlError } from "effect/sql"
import * as Harness from "./Harness.ts"
import { startOf } from "./Listener.ts"
import { type Again, Job, Registry } from "./Registry.ts"
import * as Settings from "./Settings.ts"

const decodeLeadProfile = Schema.decodeUnknownOption(LeadProfile)

const USAGE = 2
const REFUSED = 1

/** What opening and using the state database fails with. */
const stateFailures = ["StateError", "SqlError", "SchemaError", "ConfigError"] as const
type StateFailure = StateError | SqlError.SqlError | SchemaError | Config.ConfigError
/** A failure of the state database, as the lead's error that says what it was doing. */
const failedTo = (doing: string) => (cause: StateFailure) =>
  Effect.fail(new Lead.LeadError({ message: `cannot ${doing}`, cause }))

const openFailed = failedTo("open the state database. Set ORCH_DB to the app's shared database and retry")

/** The launches, from the state database: which pane is whose, and one start of a task at a time. */
const launches = Launches.layer.pipe(Layer.provide(State.fromConfig()))

const readFile = (file: string) =>
  Effect.try({
    try: () => Fs.readFileSync(file === "-" ? 0 : file, "utf8"),
    catch: (cause) => new Lead.LeadError({ message: `cannot read ${file}: ${String(cause)}` })
  })

/** The wake point to register when a lead joins by hand. Read the head only for a fresh listener. */
export const joinFrom = (
  profile: Profile,
  channel: Channel,
  channels: ReadonlyArray<string>,
  before: Again | undefined,
  head: Board["Service"]["head"]
) => {
  const lead = SessionAgent.cases.Lead.make({ profile, channel, since: Option.none() })
  const job = Job.cases.Lead.make({ channels: channels.length ? channels : [channel] })
  return Option.match(Option.fromUndefinedOr(startOf(lead, before)?.cursor), {
    onSome: Effect.succeed,
    onNone: () => head.pipe(fromBoard)
  }).pipe(Effect.map((cursor) => ({ job, cursor })))
}

const command = (settings: Settings.Lead, profile: Profile) => {
  const root = Command.make("lead.sh").pipe(
    Command.withSharedFlags({
      channel: Flag.String("channel").pipe(
        Flag.withSchema(Channel),
        Flag.withDescription("the channel you lead, when it is not your profile without -lead"),
        Flag.optional
      )
    }),
    Command.withDescription(
      "The Board steps a lead runs from its shell, each done whole as BOARD_PROFILE. The orchestration MCP tools do " +
        "the others: asking the director, taking their answer, and starting, parking and accepting work."
    )
  )

  const channelOf = Effect.gen(function* () {
    const { channel } = yield* root
    return yield* Effect.fromOption(Option.orElse(channel, () => Lead.channelOf(profile))).pipe(
      Effect.mapError(() => new Lead.LeadError({ message: `pass --channel: ${profile} names none` }))
    )
  })

  const note = Command.make(
    "note",
    {
      file: Argument.String("FILE").pipe(
        Argument.withDescription("the whole note: markdown with one json#owner-note@2 block, or the block's JSON"),
        Argument.optional
      ),
      notes: Flag.String("notes").pipe(
        Flag.withDescription("with a JSON note: a markdown file, the ## Lead notes below the block"),
        Flag.optional
      ),
      base: Flag.Int("base").pipe(
        Flag.withSchema(Domain.Revision),
        Flag.withDescription("the note's revision your draft was made from (--show prints it); needed to rewrite"),
        Flag.optional
      ),
      show: Flag.Boolean("show").pipe(
        Flag.withDescription("print the note as it stands; its revision on stderr"),
        Flag.withDefault(false)
      )
    },
    Effect.fn(function* ({ file, notes, base, show }) {
      const channel = yield* channelOf
      if (show) {
        const current = yield* Lead.show(channel)
        yield* Console.log(current.text)
        yield* Console.error(
          `state note #${current.id} at revision ${current.revision}: write it with --base ${current.revision}`
        )
        return
      }
      if (Option.isNone(file)) return yield* new Lead.LeadError({ message: "note FILE, or note --show" })
      const text = yield* readFile(file.value)
      const below = Option.isSome(notes) ? yield* readFile(notes.value) : undefined
      const line = yield* Lead.note({
        channel,
        file: text,
        ...(below === undefined ? {} : { notes: below }),
        ...(Option.isSome(base) ? { base: base.value } : {})
      })
      yield* Console.log(line)
    })
  ).pipe(
    Command.withDescription(
      "Write your state note whole: post it if there is none, or rewrite it from the revision you drafted on " +
        "(--base; --show prints the note and its revision). Refuses a draft made from an older revision."
    )
  )

  const land = Command.make(
    "land",
    {
      task: Argument.String("TASK").pipe(Argument.withSchema(BoardId)),
      answer: Flag.String("answer").pipe(
        Flag.withDescription(
          "The director's words, when they gave the go at the terminal or in a note, not with Accept"
        ),
        Flag.optional
      ),
      undoable: Flag.String("undoable").pipe(
        Flag.withSchema(Words),
        Flag.withDescription(
          "land on the director's standing go, without a card: what a plain revert does, for the task"
        ),
        Flag.optional
      ),
      reviewed: Flag.KeyValuePair("reviewed").pipe(
        Flag.withSchema(Labels.Heads),
        Flag.withDescription("with --undoable: the reviewed head of each PR, owner/repo#n=<commit>"),
        Flag.withDefault({})
      ),
      seen: Flag.String("seen").pipe(
        Flag.withSchema(BoardId),
        Flag.withDescription("the director's newest post you have read since their go, when it does not change it"),
        Flag.optional
      )
    },
    Effect.fn(function* ({ task, answer, undoable, reviewed, seen }) {
      if (Option.isSome(undoable)) {
        const on = yield* Settings.standingGo
        if (!on)
          return yield* new Lead.LeadError({
            message:
              "the standing go is off, so --undoable lands nothing: put the review to the director with ask_owner. " +
              `Only the director turns it on, with the line STANDING_GO=on in ~/${Settings.appSettings}`
          })
      }
      const go = Option.match(undoable, {
        onNone: () => Land.Go.cases.Given.make({ answer }),
        onSome: (undoable) => Land.Go.cases.Standing.make({ undoable, reviewed })
      })
      const line = yield* Land.land({ task, go, seen }).pipe(
        Effect.provide([launches, Land.live.pipe(Layer.provide(GitHub.layer)), WorkDir.layer]),
        Effect.catchTag(stateFailures, openFailed)
      )
      yield* Console.log(line)
    })
  ).pipe(
    Command.withDescription(
      "After the director accepts a review of a task with pr=: checks their go is the newest ask's and nothing of theirs is newer, " +
        "each PR's head is the one they approved (reviewed=) or merges to the same files, the trial merge, then " +
        "merges what is open (a stacked PR with gh stack merge), deploys, checks the live release holds each merge " +
        "and completes the task with what landed. Run it again after a failure: it goes on from where things are. " +
        "With --undoable and --reviewed it needs no accept, and refuses while an ask is open or the standing go is off."
    )
  )

  const join = Command.make(
    "join",
    {
      channels: Argument.String("CHANNEL").pipe(
        Argument.variadic(),
        Argument.withDescription("the channels you lead (yours by default)")
      )
    },
    Effect.fn(function* ({ channels }) {
      const session = yield* Effect.fromOption(settings.session).pipe(
        Effect.mapError(
          () =>
            new Lead.LeadError({
              message: `run it in the session that leads: none of ${Harness.variables.join(", ")} is set`
            })
        )
      )
      const channel = yield* channelOf
      const registry = new Registry(profile)
      const { job, cursor } = yield* Effect.gen(function* () {
        const before = Option.getOrUndefined(yield* registry.again())
        const board = yield* Board
        const point = yield* joinFrom(profile, channel, channels, before, board.head)
        yield* registry.handOver(point)
        yield* registry.bind(session)
        return point
      }).pipe(Effect.provide(State.fromConfig()), Effect.catchTag(stateFailures, failedTo("write the wake registry")))
      yield* Console.log(
        `joined as ${profile}: from the end of this turn your Stop hook listens to ${job.channels.join(", ")} after ${cursor}`
      )
    })
  ).pipe(
    Command.withDescription(
      "For a session made a lead by hand (launch.sh's leads need none): your Stop hook listens as your profile from " +
        "the end of this turn, to your channel or the ones named, from where your last listener stopped."
    )
  )

  return root.pipe(Command.withSubcommands([note, land, join]))
}

/**
 * The CLI: checks the profile, runs the step, and gives the exit status. Its settings come from the ConfigProvider
 * (the environment) and its output goes to the Console: a test gives its own of each.
 */
export const program = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  boardServices: typeof layerAs = layerAs
) {
  const settings = yield* Effect.orDie(Settings.lead)
  const help = args.length === 0 || args.includes("--help") || args.includes("-h")
  const lead = decodeLeadProfile(settings.profile)
  if (!help && Option.isNone(lead)) {
    yield* Console.error(
      `lead.sh: BOARD_PROFILE is ${settings.profile === "" ? "not set" : `"${settings.profile}"`}: set it to your ` +
        "lead profile (<channel>-lead). A Board write without one reads as the director's"
    )
    return USAGE
  }
  // Help runs no step: it needs no profile of the lead's.
  const profile = Option.getOrElse(lead, () => Profile.make("lead"))
  const releaseClaim = Layer.unwrap(
    Effect.gen(function* () {
      const cli = yield* boardCli
      const board = yield* Config.option(Config.NonEmptyString("BOARD_URL"))
      return ReleaseClaim.layer(cli, board)
    })
  )
  const services = Layer.mergeAll(
    boardServices(profile),
    releaseClaim,
    Layer.succeed(References.MinimumLogLevel, "None")
  )
  const exit = yield* Command.runWith(command(settings, profile), { version: "1" })(args).pipe(
    Effect.provide(services),
    Effect.exit
  )
  if (Exit.isSuccess(exit)) return 0
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
  if (CliError.isCliError(error)) return USAGE
  if (!(error instanceof Lead.LeadError)) yield* Console.error(`lead.sh: ${String(exit.cause)}`)
  return REFUSED
})

const main = (args: ReadonlyArray<string>) => {
  Effect.runPromise(program(args).pipe(Effect.provide(BunServices.layer))).then(
    (status) => process.exit(status),
    (error) => {
      process.stderr.write(`lead.sh: ${error}\n`)
      process.exit(REFUSED)
    }
  )
}

if (import.meta.main) main(process.argv.slice(2))
