/**
 * What the rest of the code asks of the program an agent runs in, a launch above all: one entry each, in `programs/`,
 * which `Programs` lists.
 */
import * as Path from "node:path"
import { type Profile, type Runtime, SessionId } from "@orchestration/core/Ids"
import type { Agent, Role } from "@orchestration/core/LaunchRecord"
import { Effort, type Program as Listed } from "@orchestration/core/Levels"
import type { UsageLimit } from "@orchestration/core/state/Limits"
import { Array, type DateTime, Duration, Effect, FileSystem, Option, Schema } from "effect"
import type { LaunchError, Settings } from "./Launch.ts"

/**
 * The profiles' version: raised whenever what a profile renders changes, and recorded with each launch, so a session
 * says which policy it started under.
 */
export const VERSION = 8

export const skillsOf = (home: string) => `${home}/.agents/skills`

/** The pane's environment, as a launch gives it and a Claude agent's settings file carries it. */
export interface PaneEnv {
  readonly PATH: string
  readonly XDG_STATE_HOME: string
  readonly BOARD_URL: string
  readonly BOARD_PROFILE: Profile
}

export interface Mcp {
  readonly url: string
  readonly tokenFile: string
}

/** What one agent's files carry besides its role's policy. */
export interface Facts {
  readonly agent: Agent
  readonly standing: string
  /** The names of its Board tools. */
  readonly tools: ReadonlyArray<string>
  readonly env: PaneEnv
  /** None for an agent launched without its Board tools (a sandbox that cannot write tokens, the app down). */
  readonly mcp: Option.Option<Mcp>
}

export const Begin = Schema.TaggedUnion({
  New: { session: Schema.Option(SessionId) },
  Resume: { session: SessionId }
})
export type Begin = typeof Begin.Type

/** What a command line is made of besides its program's files. */
export interface Run {
  readonly begin: Begin
  readonly model: Option.Option<string>
  /** This launch's own CLI arguments. */
  readonly cli: ReadonlyArray<string>
  /** Its first message; none leaves a resumed session at its prompt, with no turn. */
  readonly prompt: Option.Option<string>
}

/** Where a launch keeps what it writes. */
export interface Places {
  /** This checkout's scripts/, whose hooks and helpers the files name. */
  readonly scripts: string
  readonly home: string
  /** The launches' own folder, where a program without a place for an agent's files keeps them. */
  readonly state: string
  /** The folders that a lead's launches of its workers write in. */
  readonly leadRoots: ReadonlyArray<string>
  /** Each program's own folder. */
  readonly homes: Readonly<Record<Runtime, string>>
}

/** How a launch writes, says and refuses. */
export interface Desk {
  readonly places: Places
  /** A file only this user reads, whole or not at all, in the program's `folder`. */
  readonly write: (file: string, text: string) => Effect.Effect<void, LaunchError>
  readonly say: (note: string) => Effect.Effect<void>
  readonly refuse: (message: string) => Effect.Effect<never, LaunchError>
}

/** What the pane runs. */
export interface Opening {
  /** The agent's own command line, as its launch records it. */
  readonly argv: ReadonlyArray<string>
  /** What goes before it in the pane alone. */
  readonly wrap: ReadonlyArray<string>
  /** Its environment besides the pane's. */
  readonly env: Readonly<Record<string, string>>
}

/** Where each program keeps its files. */
export type Homes = Pick<Settings, "home" | "homes">

export const Own = Schema.Struct({ model: Schema.OptionFromOptionalKey(Schema.NonEmptyString) })

/** How it lists its models, from its own command line. */
interface Lister {
  readonly args: ReadonlyArray<string>
  readonly input?: string
  /** Its own settings, which may name the model it runs when a launch names none. */
  readonly settings: (from: Homes) => Option.Option<string>
  readonly parse: (text: string) => Option.Option<typeof Own.Type>
  readonly read: (
    out: string,
    set: Option.Option<string>
  ) => Effect.Effect<Omit<Listed, "runtime" | "allowance" | "installed">, Schema.SchemaError>
}

/** How much of a window of the allowance is used. */
interface Used {
  readonly span: Duration.Duration
  readonly percent: number
  readonly resets: DateTime.Utc
}

/** Where the allowance's numbers are: in the files its own use writes, or in what its command says. */
export type Reader = { readonly parse: (text: string) => ReadonlyArray<Used> } & (
  { readonly folder: (from: Homes) => string; readonly file: RegExp } | { readonly args: ReadonlyArray<string> }
)

export const week = Duration.weeks(1)
export const hours = Duration.hours(5)
export const Percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }))

/** Of a model's efforts, those a level can name. */
export const ours = (efforts: ReadonlyArray<string>) => Array.filter(efforts, Schema.is(Effort))

/** The agent a command line of a launch's runs: its session once it has one. */
interface Line {
  readonly profile: Profile
  readonly session: Option.Option<SessionId>
}

export interface Program {
  /** Whether it can run a lead, or workers only. */
  readonly leads: boolean
  readonly models: Lister
  readonly allowance: Reader
  /** The only arguments taken after `--`: each as a refusal names it, and what its value must be, when it has one. */
  readonly takes: ReadonlyMap<string, { readonly said: string; readonly value: Option.Option<RegExp> }>
  /** A lead's arguments for the CLI the level gave, without another program's words. */
  readonly argsFrom: (cli: ReadonlyArray<string>) => ReadonlyArray<string>
  /** A recorded launch's arguments, without those its resume does not take, and what to say when some were left out. */
  readonly resumable: (cli: ReadonlyArray<string>) => {
    readonly cli: ReadonlyArray<string>
    readonly left: Option.Option<string>
  }
  readonly effort: (effort: Effort) => ReadonlyArray<string>
  /** How a prompt names a skill. */
  readonly skill: (name: string, home: string) => string
  /** Whether a launch fixes the session: else the Stop hook binds it at the first turn's end. */
  readonly fixesSession: boolean
  /** Whether its Board tools must answer when it starts. */
  readonly needsTools: boolean
  /** The roles that show `working` while their Stop hook waits for a wake. */
  readonly waitsInTurn: ReadonlyArray<Role>
  /** The usage limit a failed turn's last words name; none when it failed on something else. */
  readonly limitIn: (words: string, now: DateTime.Utc) => Option.Option<UsageLimit>
  /** What a restart says; none for one that listens again without a turn. */
  readonly restarted: Option.Option<string>
  /** Whether `session`'s conversation is still on disk, under the program's own folder. */
  readonly conversation: (session: SessionId, home: string) => Effect.Effect<boolean, never, FileSystem.FileSystem>
  /** The folder an agent's files go in. */
  readonly folder: (profile: Profile, places: Places) => string
  /** The flags that name a session in its command line. */
  readonly sessionFlags: ReadonlyArray<string>
  /** Whose line it is, when only a launch can have written it so: none leaves an unreadable process ambiguous. */
  readonly launched: (argv: ReadonlyArray<string>) => Option.Option<Line>
  /**
   * Whether a line names the agent. Any form keeps the watcher from calling it gone; a launch closes the pane of a
   * match, so `closing` takes only the profile where a launch writes it.
   */
  readonly names: (argv: ReadonlyArray<string>, profile: Profile, closing: boolean) => boolean
  /** Writes the agent's files; what its pane runs, which names them. */
  readonly open: (facts: Facts, run: Run, desk: Desk) => Effect.Effect<Opening, LaunchError, FileSystem.FileSystem>
}

/** A file of a launch, as JSON. */
export const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

/** The folders the worktrees are in, each beside its clone. */
export const worktreesIn = Effect.fnUntraced(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const work = Path.join(home, "work")
  const entries = yield* fs.readDirectoryEntries(work).pipe(Effect.orElseSucceed(() => []))
  return entries
    .filter(({ name, type }) => type === "Directory" && name.endsWith("-worktrees"))
    .map(({ name }) => Path.join(work, name))
    .sort()
})

/** An argument's name: what comes before its first `=`. */
export const nameOf = (arg: string) => arg.split("=", 1)[0] ?? arg

/** A flag with its value, when there is one. */
export const flag = (name: string, value: Option.Option<string>): ReadonlyArray<string> =>
  Option.match(value, { onNone: () => [], onSome: (text) => [name, text] })
