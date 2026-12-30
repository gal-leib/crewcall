/**
 * The checks a repo lists for a worker's result, and the worker's report of them: `submit` takes the report
 * and refuses one that leaves out a check the repo lists. A repo lists its checks in `.agents/submit-checks.json` on
 * its default branch, so a PR cannot drop one from its own list. The repos are those of the task's `pr=`: a task with
 * no tracked PR has no list to meet.
 */
import { type Domain, Pr } from "@orchestration/core"
import { checksHeading } from "@orchestration/core/TaskText"
import { Array, Context, Effect, Layer, Option, Order, Schema, String } from "effect"
import { GitHub } from "./GitHub.ts"
import { fromGitHub, LeadError, rule, Words } from "./StepInputs.ts"

export const FILE = ".agents/submit-checks.json"

const CheckName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u, { expected: "a check's name: lowercase words joined by hyphens" })
)

/** A check a repo lists: its name, how to run it, and, for one only some changes need, which. */
const Listed = Schema.Struct({
  name: CheckName,
  how: Words,
  when: Schema.OptionFromOptionalKey(Words)
})

const ChecksFile = Schema.Struct({ checks: Schema.Array(Listed) })
export const decodeChecksFile = Schema.decodeUnknownEffect(Schema.fromJsonString(ChecksFile))

/** Which repo, `owner/repo`, and the branch its list was read from. */
const where = { repo: Schema.String, branch: Schema.String }

/** A repo's list, as read from its default branch. */
export const RepoList = Schema.Struct({ ...where, ...ChecksFile.fields })
export type RepoList = typeof RepoList.Type

const Outcome = Schema.Literals(["passed", "not needed"])

const Report = Schema.Struct({
  name: CheckName.annotate({ description: "the check's name, as the repo's list names it" }),
  outcome: Outcome.annotate({
    description: 'passed, or "not needed" for a check the list says only some changes need'
  }),
  note: Schema.OptionFromOptionalKey(Words.annotate({ description: 'what it found or fixed; for "not needed", why' }))
})

/** A check as the worker reports it: "not needed" says why, in `note`. */
const Reported = Report.check(
  rule(
    (check: typeof Report.Type) => check.outcome === "passed" || Option.isSome(check.note),
    "a note on a check not needed"
  )
)
type Reported = typeof Reported.Type

/** submit's `checks`: each check once. */
export const ChecksInput = Schema.Array(Reported)
  .check(
    rule(
      (checks: ReadonlyArray<Reported>) => new Set(checks.map((check) => check.name)).size === checks.length,
      "each check once"
    )
  )
  .annotate({
    description: `the checks you ran, each with its outcome: every one the repos of your task's pr= list in ${FILE} on their default branch`
  })

const Names = Schema.Array(CheckName)

/** What a report leaves out or gets wrong against the lists. */
export const Gap = Schema.TaggedUnion({
  Missing: { ...where, names: Names },
  /** Reported names no list has. */
  Unlisted: { names: Names },
  /** "not needed" on checks a repo lists for every change. */
  Required: { ...where, names: Names }
})
type Gap = typeof Gap.Type

const gapOf = (names: ReadonlyArray<string>, make: (names: ReadonlyArray<string>) => Gap) =>
  Array.isReadonlyArrayNonEmpty(names) ? [make(names)] : []

/** The gaps in `reported` against `lists`: none when it reports every listed check and nothing else. */
export const gaps = (reported: ReadonlyArray<Reported>, lists: ReadonlyArray<RepoList>): ReadonlyArray<Gap> => {
  const outcomes = new Map(reported.map((check) => [check.name, check.outcome]))
  const perRepo = lists.flatMap(({ repo, branch, checks }) => {
    const missing = checks.filter((check) => !outcomes.has(check.name)).map((check) => check.name)
    const required = checks
      .filter((check) => Option.isNone(check.when) && outcomes.get(check.name) === "not needed")
      .map((check) => check.name)
    return [
      ...gapOf(missing, (names) => Gap.cases.Missing.make({ repo, branch, names })),
      ...gapOf(required, (names) => Gap.cases.Required.make({ repo, branch, names }))
    ]
  })
  const listed = new Set(lists.flatMap(({ checks }) => checks.map((check) => check.name)))
  // With no list, nothing names the checks: a report is shown as it is.
  const unlisted = Array.isReadonlyArrayNonEmpty(lists)
    ? reported.map((check) => check.name).filter((name) => !listed.has(name))
    : []
  return [...perRepo, ...gapOf(unlisted, (names) => Gap.cases.Unlisted.make({ names }))]
}

const gapWords = Gap.match({
  Missing: ({ repo, branch, names }) =>
    `${repo} lists checks on ${branch} you did not report: ${names.join(", ")}. Run them and report each`,
  Unlisted: ({ names }) => `no list has ${names.join(", ")}: use the name the list gives`,
  Required: ({ repo, branch, names }) =>
    `${repo} lists ${names.join(", ")} on ${branch} for every change: run them and report them passed`
})

export const refusal = (found: ReadonlyArray<Gap>) => `${found.map(gapWords).join("; ")}. Nothing was written`

const byName = Order.mapInput(String.Order, (check: Reported) => check.name)

/** The report as the lead reads it on the result, by name, so a resend in another order says the same. */
export const section = (reported: ReadonlyArray<Reported>) =>
  [
    checksHeading,
    ...Array.sort(reported, byName).map(
      (check) =>
        `- ${check.name}: ${check.outcome}${Option.match(check.note, { onNone: () => "", onSome: (note) => ` (${note.trim()})` })}`
    )
  ].join("\n")

/** A repo's checks, as `submit` reads them. A service, so the step's tests replace GitHub. */
export class RepoChecks extends Context.Service<
  RepoChecks,
  {
    /** `ref`'s repo's list on its default branch: none when the repo has no checks file. */
    listed(ref: Pr.Ref): Effect.Effect<Option.Option<RepoList>, LeadError>
  }
>()("@orchestration/agents/SubmitChecks/RepoChecks") {
  /** Reads with gh, as the Board app's user. */
  static readonly layer = Layer.effect(
    RepoChecks,
    Effect.map(GitHub, (github) =>
      RepoChecks.of({
        listed: (ref) =>
          Effect.gen(function* () {
            const repo = Pr.repoOf(ref)
            const { branch, text } = yield* github
              .fileOnDefault(ref.owner, ref.repo, FILE)
              .pipe(Effect.mapError(fromGitHub))
            const notAList = (error: Schema.SchemaError) =>
              new LeadError({
                message: `${repo}'s ${FILE} on ${branch} is not a checks list: ${error.message.replace(/\s+/g, " ")}`
              })
            return yield* Option.match(text, {
              onNone: () => Effect.succeedNone,
              onSome: (file) =>
                decodeChecksFile(file).pipe(
                  Effect.mapError(notAList),
                  Effect.map(({ checks }) => Option.some(RepoList.make({ repo, branch, checks })))
                )
            })
          })
      })
    )
  )
}

/** The lists of the repos of a task's `pr=`, each repo once. */
export const listsOf = Effect.fnUntraced(function* (labels: Domain.Labels) {
  const repoChecks = yield* RepoChecks
  const repos = Array.dedupeWith(Pr.refsOf(labels).prs, (a, b) => a.owner === b.owner && a.repo === b.repo)
  const read = yield* Effect.forEach(repos, (ref) => repoChecks.listed(ref), { concurrency: "unbounded" })
  return Array.getSomes(read)
})
