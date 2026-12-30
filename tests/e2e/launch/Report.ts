/** What a run found, as data: each check's verdict with its evidence, and the lines and markdown made from them. */
import { Array, Context, Effect, Layer, Option, Order, Ref, Schema } from "effect"
import type { E2eError } from "./Errors.ts"

export const Verdict = Schema.TaggedUnion({
  Pass: { evidence: Schema.String },
  Fail: { evidence: Schema.String },
  /** Not run: a step it needs failed. */
  Blocked: { evidence: Schema.String },
  /** Left out on purpose: this kind of run does not take it. */
  LeftOut: { evidence: Schema.String }
})
export type Verdict = typeof Verdict.Type

/** The checks' groups, in the order the report lists them. */
export const groups = [
  "lead (Claude)",
  "worker (Claude)",
  "worker (Codex)",
  "worker (Antigravity)",
  "lead from the app (Claude)",
  "lead from the app (Codex)",
  "lead from New project (Claude)",
  "Rex restart",
  "watcher",
  "the director's actions",
  "state migrations"
] as const
export type Group = (typeof groups)[number]

/** What a check proved: the value later checks need, and the evidence. */
export interface Proved<A> {
  readonly value: A
  readonly evidence: string
}

/** A check that proves `evidence` and gives later checks nothing. */
export const proved = (evidence: string): Proved<void> => ({ value: undefined, evidence })

/** Which check: its group and what it says. */
export interface Spec {
  readonly group: Group
  readonly name: string
}

export interface Check extends Spec {
  readonly verdict: Verdict
}

/** A step a check needs: its name, and what it gave (none when it failed). */
export interface Need<A> {
  readonly step: string
  readonly value: Option.Option<A>
}

export interface RecorderShape {
  /** Runs `body` and records its verdict. Gives the value, or none when it failed. */
  readonly check: <A, R>(
    spec: Spec,
    body: Effect.Effect<Proved<A>, E2eError, R>
  ) => Effect.Effect<Option.Option<A>, never, R>
  /** `check`, run on what `need` gave; recorded as not run when it gave nothing. */
  readonly after: <N, A, R>(
    need: Need<N>,
    spec: Spec,
    body: (value: N) => Effect.Effect<Proved<A>, E2eError, R>
  ) => Effect.Effect<Option.Option<A>, never, R>
  /** Records what this run leaves out, and why. */
  readonly leaveOut: (spec: Spec, why: string) => Effect.Effect<void>
  /** The checks so far, by group, each group's in the order they ended. */
  readonly all: Effect.Effect<ReadonlyArray<Check>>
}

export class Recorder extends Context.Service<Recorder, RecorderShape>()("e2e/Recorder") {
  static readonly layer = Layer.effect(
    Recorder,
    Effect.gen(function* () {
      const ref = yield* Ref.make<ReadonlyArray<Check>>([])
      const record = (entry: Check) => Ref.update(ref, Array.append(entry))
      const check: RecorderShape["check"] = (spec, body) =>
        Effect.matchEffect(body, {
          onFailure: (error) =>
            record({ ...spec, verdict: Verdict.cases.Fail.make({ evidence: error.message }) }).pipe(
              Effect.as(Option.none())
            ),
          onSuccess: ({ value, evidence }) =>
            record({ ...spec, verdict: Verdict.cases.Pass.make({ evidence }) }).pipe(Effect.as(Option.some(value)))
        })
      return Recorder.of({
        check,
        after: (need, spec, body) =>
          Option.match(need.value, {
            onNone: () =>
              record({
                ...spec,
                verdict: Verdict.cases.Blocked.make({ evidence: `not run: ${need.step} failed` })
              }).pipe(Effect.as(Option.none())),
            onSome: (value) => check(spec, body(value))
          }),
        leaveOut: (spec, why) => record({ ...spec, verdict: Verdict.cases.LeftOut.make({ evidence: why }) }),
        all: Effect.map(Ref.get(ref), (all) =>
          Array.sort(
            all,
            Order.mapInput(Order.Number, (entry: Check) => groups.indexOf(entry.group))
          )
        )
      })
    })
  )
}

const mark = Verdict.match({
  Pass: () => "PASS",
  Fail: () => "FAIL",
  Blocked: () => "SKIP",
  LeftOut: () => "LEFT OUT"
})

/** Whether the run failed: a check failed or could not run. */
export const failed = (checks: ReadonlyArray<Check>) =>
  checks.some(({ verdict }) => !Verdict.isAnyOf(["Pass", "LeftOut"])(verdict))

/** One line per check, for the terminal. */
export const lines = (checks: ReadonlyArray<Check>) =>
  checks.map(
    (entry) =>
      `${mark(entry.verdict)}  ${entry.group}: ${entry.name}\n      ${entry.verdict.evidence.split("\n").join("\n      ")}`
  )

const cell = (text: string) => text.split("|").join("\\|").split("\n").join("<br>")

/** The run as markdown: what was tested, and the checks. */
export const markdown = (head: ReadonlyArray<string>, checks: ReadonlyArray<Check>) =>
  [
    ...head,
    "",
    "| | Check | Evidence |",
    "|---|---|---|",
    ...checks.map(
      (entry) =>
        `| ${mark(entry.verdict)} | ${cell(`${entry.group}: ${entry.name}`)} | ${cell(entry.verdict.evidence)} |`
    )
  ].join("\n")
