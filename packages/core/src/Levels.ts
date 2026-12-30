/**
 * What each level of difficulty starts a worker with, as `~/.config/orchestration/levels.json` says: an effort, and the
 * models it may run on, the preferred one first. One entry: `"hard": { "effort": "high", "models": [{ "runtime": "codex" }] }`.
 * A level it leaves out, or all of them without the file, runs on the own model of Claude, then of Codex.
 */
import { Effect, Option, Schema, Struct } from "effect"
import { Allowance } from "./Allowance.ts"
import { Runtime } from "./Ids.ts"

/** Never below medium: a lower one in the file refuses the launch. */
export const Effort = Schema.Literals(["medium", "high", "xhigh"])
export type Effort = typeof Effort.Type

export const Entry = Schema.Struct({
  runtime: Runtime,
  /** As the CLI itself names it, passed on unchanged; none: the CLI's own. */
  model: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  /** In place of the level's. */
  effort: Schema.OptionFromOptionalKey(Effort)
})
export type Entry = typeof Entry.Type

/** A level holds a model once: this tells two of its models apart. */
export const keyOf = ({ runtime, model }: Entry) => `${runtime} ${Option.getOrElse(model, () => "")}`

// A program added later is in no list until the director puts it there.
const starting = [{ runtime: "claude" }, { runtime: "codex" }] as const
const levelAt = (effort: Effort, least: number) =>
  Schema.Struct({
    effort: Effort.pipe(Schema.withDecodingDefaultKey(Effect.succeed(effort))),
    models: Schema.Array(Entry)
      .check(Schema.isMinLength(least))
      .pipe(Schema.withDecodingDefaultKey(Effect.succeed(starting)))
  })
const standing = (effort: Effort) => levelAt(effort, 1).pipe(Schema.withDecodingDefaultKey(Effect.succeed({})))

/** In the order the Models page shows them. */
export const Levels = Schema.Struct({
  /** Only when the director asks for it: nothing, until the file has it. */
  "on-demand": levelAt("high", 0).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ models: [] }))),
  hard: standing("high"),
  normal: standing("medium"),
  simple: standing("medium")
})
export type Levels = typeof Levels.Type

/** What stands without the file. */
export const standingLevels = Schema.decodeSync(Levels)({})

export const Level = Schema.Literals(Struct.keys(Levels.fields))
export type Level = typeof Level.Type

/** A model as its CLI lists it: the name a launch gives the CLI, the one to show, and the efforts of ours it takes. */
export const Model = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.String,
  efforts: Schema.Array(Effort)
})

/** A CLI's models in its own order, none when it did not say, which of them it runs when none is named, and what is left. */
export const Program = Schema.Struct({
  runtime: Runtime,
  models: Schema.OptionFromNullOr(Schema.Array(Model)),
  standard: Schema.OptionFromNullOr(Schema.String),
  allowance: Schema.OptionFromNullOr(Allowance),
  installed: Schema.Boolean
})
export type Program = typeof Program.Type

/** The levels as the Models page changed them, and as it had read them: a save over anything else is refused. */
export const Save = Schema.Struct({ read: Levels, levels: Levels })
export type Save = typeof Save.Type

/** Where a model is: in a level, or in none of them. */
export const Where = Schema.Literals([...Level.literals, "unused"])
export type Where = typeof Where.Type

/** The levels with one of them changed; an emptied On demand is as if the file never had it. */
export const withLevel = (levels: Levels, level: Level, change: Partial<Levels[Level]>): Levels => {
  const next = { ...levels[level], ...change }
  return { ...levels, [level]: next.models.length === 0 ? standingLevels[level] : next }
}

/** Takes a model out of `from` and puts it above the model at `before` in `to`; a level that has it already keeps its own. */
export const move = (levels: Levels, entry: Entry, from: Where, to: Where, before = Infinity): Levels => {
  const isOther = (one: Entry) => keyOf(one) !== keyOf(entry)
  const left =
    from === "unused" || from === to ? levels : withLevel(levels, from, { models: levels[from].models.filter(isOther) })
  if (to === "unused") return left
  const { models } = levels[to]
  if (from !== to && !models.every(isOther)) return left
  return withLevel(left, to, {
    models: [...models.slice(0, before).filter(isOther), entry, ...models.slice(before).filter(isOther)]
  })
}
