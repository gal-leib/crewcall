# The Effect bar

The director reviews every diff in this repo against this bar. Most rules have a before/after pair from this repo: the
code a review flagged, and the shape it took. The `effect-bar` check (`.agents/submit-checks.json`) reviews a branch's
diff against this page with `.claude/agents/effect-bar.md`.

Read `node_modules/effect/AGENTS.md` for the idioms. This page lists what reviews of this repo keep finding.

## Decode once, into the real type

Decode at the boundary with Schema, straight into the type the code uses (`Schema.fromJsonString(X)`). Don't decode
to `Unknown` and decode it again later. Don't parse by hand what a Schema can decode.

```ts
// before
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))
// after
const decodeAnswer = Schema.decodeUnknownEffect(Schema.fromJsonString(Answer))
```

## Schema where data comes in, plain types where it only goes out

A Schema earns its place where the code reads data it did not make (a file, a CLI's answer, a request, a row), where it
writes a format it reads back (a row, a record, a label), and where the encoded form differs from the type (a `DateTime`
stored as millis, a brand, a transformation). What the code only builds and writes out, such as a settings file another
program reads, is plain: a Schema there checks nothing and grows with the other program's format. A field that only the
other program needs, such as `type`, is a sign of it. Keep that format out of our types too: the function that writes
the file builds its JSON (`type: "command"` and all) from our own model. A test that reads the file back decodes the
fields it checks with a Schema of its own.

```ts
// before: Claude's format as our type, encoded with the identity
export const ClaudeSettings = Schema.Struct({ env: ..., permissions: ..., hooks: Schema.Struct({ SessionStart: ... }) })
const text = JSON.stringify(Schema.encodeSync(ClaudeSettings)(settings), null, 2)
// after: our model, and the file built where it is written
export interface ClaudeSettings {
  readonly env: Readonly<Record<string, string>>
  readonly permissions: { readonly allow: ReadonlyArray<string>; readonly deny: ReadonlyArray<string> }
}
export const settingsFile = (facts: Facts, places: Places) =>
  jsonText({ ...claudeSettings(facts, places), hooks: { SessionStart: [{ matcher: "resume", hooks: [...] }] } })
```

## Carry meaning in types, not in text

A Board kind, a typed block, a label or a TaggedUnion carries what a thing means. Regex over text, a first line or a
prefix in prose does not: a meaning that needs a regex to read is not typed yet. A retired format gets no reader by
default. When open work still needs one, the PR that adds the reader names the date it goes.

```ts
// before: a hold's purpose read back from a tag at the start of its reason
const holdTag = /^\s*(decision|review|trigger|question)\s*:\s*/i
// after: the purpose is the hold's kind, decoded into a TaggedUnion
export const Hold = Schema.TaggedUnion({
  Decision: { words: Schema.String },
  Review: { words: Schema.String },
  Question: { words: Schema.String },
  Park: { words: Schema.String },
  Other: { kind: Schema.NullOr(BlockKind), words: Schema.String }
})
```

## Typed values, not strings and numbers

A value with units or a closed set of values gets its own type: `DateTime` or `Duration` for times, a `Literals` or a
TaggedUnion for a set, and a branded id for an id. A `string` or `number` field says nothing about what it holds.

```ts
// before
readonly key: string
readonly since: number
// after
readonly cause: typeof StuckCause.Type
readonly since: DateTime.Utc
```

## Branch with guards and match, not `_tag` compares

Branch on a TaggedUnion with its `.guards`, `.isAnyOf` and `.match`, and build values with `cases.X.make`. Don't
write `_tag` compares or `_tag:` object literals by hand. Choose between effects with `match` or an `if` statement,
not a ternary chain. Give each `yield*` its own statement; don't nest one inside another expression.

```ts
// before
const kind =
  latest.action._tag === "Start"
    ? "start"
    : latest.action._tag === "Accept" || latest.action._tag === "SendBack"
      ? "review"
      : kindOf(root)
// after
return Action.Action.match(action, {
  Start: (): AnsweredKind => "start",
  Accept: review,
  SendBack: review,
  Decision: asked,
  Decisions: asked,
  DecisionInWords: asked,
  QuestionFirst: asked,
  NoteFromOwner: asked
})
```

## Absence is Option

Absence is `Option`, never `""`, `null`, `undefined` or a `!== undefined` check. Schema gives it at the boundary
(`Schema.OptionFromOptionalKey`, `Schema.OptionFromNullOr`), and code then works with `Option.match`,
`Option.map` and `Option.getOrElse`.

```ts
// before
const hold = events.findLast((event) => event.type === "task.blocked")
const lifted = hold === undefined ? task.hold : holdOfEvent(hold.payload)
// after
const lifted = Option.match(Array.findLast(events, isBlockedEvent), {
  onNone: () => task.hold,
  onSome: (event) => holdOfEvent(event.payload)
})
```

## One list of names, derived from the domain type

A set of names, such as event types, block names or step names, lives in one place: the domain type that owns it. Every
other list is derived from it or checked against it with `satisfies Record<...>`, so a new name that one list lacks
fails typecheck. Where the Board already has the type, that is the one to use. Don't repeat the names in several lists
that nothing keeps in step.

```ts
// before: separate lists of event names in Wake.ts
const HoldChange = Schema.Literals(["task.blocked", "task.unblocked", "task.ready", "task.claimed", ...])
// after: one exhaustive table in Domain.ts, typed by the Board's own event type
const routing = {
  "message.posted": ["post", "mention"],
  "task.blocked": ["hold", "hold change", "lead news"],
  ...
} as const satisfies Record<EventType, ReadonlyArray<EventUse>>
```

## Imports keep their names

Import Effect modules under their own names (`Array`, `Option`, `Schema`). Don't alias them (`Array as Arr`). Where a
module's name shadows a global, use the module.

## Types flow from Schemas and constructors

Types come from Schemas (`typeof X.Type`) and constructors. `as` casts are out. A hand-written `interface` that
mirrors data from outside is a Schema instead. A TaggedError needs no brand of its own: its tag already tells it
apart.

## Built in before hand-made

Look for what Effect or the Board already gives before writing a helper: a Schema transformation, a `DateTime`
format, a `Schema.TaggedUnion`, or a Board event type.

## Core returns data; the page says it in words

Core returns data, such as counts and TaggedUnions. The page or the step that shows it turns the data into words with
`match`.

## Comments that earn their place

A comment says why, or something the code cannot say. Cut comments that restate the code, narrate the change or
repeat a rationale written elsewhere. Give the reason itself, not the number of the task, PR or review it came from.

## Abstract for the next harness

Code that branches on Claude or Codex keeps that choice behind one type or service, so a third harness is one more
case, not another `if` at each call site.
