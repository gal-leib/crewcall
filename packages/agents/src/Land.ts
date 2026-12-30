/**
 * `land`: a reviewed PR landed in one step that can be run again. It checks the director's go (`Go`), the heads that
 * were reviewed, the trial merge, merges what is still open, deploys, checks the live release holds each merge, and
 * completes the task with the result. Nothing about its progress is stored: each run reads where the PRs
 * and the live release are, so a run after a deploy that failed finds the PRs merged and deploys again.
 *
 * `lead.sh land` runs it, never the MCP endpoint: `deploy.sh` restarts the Board app, which serves MCP, and would end
 * the call that started it.
 */
import * as Path from "node:path"
import { Action, Board, Domain, Labels, Latest, Pr, Today } from "@orchestration/core"
import type { BoardId } from "@orchestration/core/Ids"
import { Array, Context, type Duration, Effect, FileSystem, Layer, Option, Record, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { liveOf, repository } from "./Checkout.ts"
import { GitHub, Merge, type Pull } from "./GitHub.ts"
import { LeadBoard } from "./LeadBoard.ts"
import { accept, acceptable, answerable, answered, LeadError, taskThread } from "./LeadSteps.ts"
import { type RunOptions, runWithError } from "./Run.ts"
import { fromBoard, fromGitHub, keysOf, refuse, withCause, Words } from "./StepInputs.ts"

export { Merge, Pull } from "./GitHub.ts"

export interface Verdict {
  readonly ok: boolean
  readonly out: string
}

/**
 * GitHub, git and this project's scripts, as `land` uses them. It lands one repo, the one its checkout was cloned from,
 * which has a trial merge and a deploy (`live`). Another repo is landed by hand.
 */
export class Landing extends Context.Service<
  Landing,
  {
    /** The repo it lands. */
    readonly repo: Effect.Effect<Pr.Repo, LeadError>
    readonly pull: (ref: Pr.Ref) => Effect.Effect<Pull, LeadError>
    /** Whether merging `approved` into main and merging `head` into main give the same files, both without a conflict. */
    readonly sameFiles: (ref: Pr.Ref, approved: string, head: string) => Effect.Effect<boolean, LeadError>
    readonly trial: (prs: ReadonlyArray<number>) => Effect.Effect<Verdict, LeadError>
    /** Merges `ref`, whose head must still be `head`. */
    readonly merge: (ref: Pr.Ref, head: string, how: Merge) => Effect.Effect<void, LeadError>
    readonly deploy: Effect.Effect<Verdict, LeadError>
    /** Whether the repo's live release holds every commit. */
    readonly deployed: (commits: ReadonlyArray<string>) => Effect.Effect<boolean, LeadError>
  }
>()("@orchestration/agents/Land/Landing") {}

/** The director's go a landing stands on. */
export const Go = Schema.TaggedUnion({
  /** For this task: their Accept in the app, or `answer`, their words at the terminal or in a note. */
  Given: { answer: Schema.Option(Schema.String) },
  /** Their standing one, for work a plain revert undoes (the skill's "Merging"); `undoable` says what a revert does. */
  Standing: { undoable: Words, reviewed: Labels.Heads }
})
export type Go = typeof Go.Type

const key = keysOf("lead")

export interface LandInput {
  readonly task: BoardId
  readonly go: Go
  /** The newest post on the task the lead has read, when the director wrote with or after their go and it changes nothing. */
  readonly seen: Option.Option<BoardId>
}

/**
 * The director's go for the task, as `answered` takes their answer (`answerable`, which checks the task can be completed too),
 * and the post it counts from: their accept of the newest ask, or with their words, their newest note after that ask, else
 * the ask. An accept with a note counts from the ask too, so the lead must name it in `seen` once read.
 */
const goOf = Effect.fnUntraced(function* (thread: Domain.Thread, answer: Option.Option<string>) {
  const found = yield* answerable(thread, answer)
  const id = thread.message.id
  const newestAsk = Option.match(Today.newestAsk(thread), { onNone: () => id, onSome: (post) => post.id })
  if (Option.isSome(answer)) return Option.match(found.note, { onNone: () => newestAsk, onSome: (post) => post.id })
  const latest = found.latest
  if (Option.isNone(latest))
    return yield* refuse(
      `The director has not accepted #${id} in the app; with their go at the terminal or in a note, pass their words with --answer`
    )
  const { id: accept, action } = latest.value
  if (!Action.Action.guards.Accept(action))
    return yield* refuse(`The director's answer on #${id} (#${accept}) is ${Action.label(action)}, not an accept`)
  return action.note === null ? accept : newestAsk
})

/** Refuses while the director has posted on the task since `seen`: their newer word may change what lands. */
const nothingNewer = (thread: Domain.Thread, principal: string, seen: string, before: string) =>
  Option.match(Latest.newer(thread, seen, Latest.instructsLead(principal)), {
    onNone: () => Effect.void,
    onSome: (post) =>
      refuse(
        `The director wrote #${post.id} on #${thread.message.id}, newer than the go you are acting on: read it before ` +
          `${before}. If it does not change the go, run land again with --seen ${post.id}`
      )
  })

/** The same, on the thread as it is now, which it gives: after the trial and the merges, which take minutes. */
const nothingNewerNow = Effect.fnUntraced(function* (id: string, principal: string, seen: string, before: string) {
  const board = yield* Board
  const thread = yield* board.thread(id)
  yield* nothingNewer(thread, principal, seen, before)
  return thread
})

/** A PR still to merge, its head checked against the reviewed one. */
interface ToMerge {
  readonly ref: Pr.Ref
  readonly head: string
  /** None when the merge of a PR above it in its stack takes it along. */
  readonly how: Option.Option<Merge>
}

/**
 * How `pull` merges: plainly into main, or with `gh stack merge` when nothing below it is outside `scope`. A stack
 * merges once, from its highest PR in `scope`: GitHub would rebase the PRs left above a lower one.
 */
const howOf = (name: string, pull: Pull, scope: ReadonlySet<number>) => {
  if (Option.isNone(pull.stack)) {
    if (pull.baseRefName !== "main")
      return refuse(`${name} merges into ${pull.baseRefName}, not main: land merges into main only`)
    return Effect.succeedSome(Merge.cases.Plain.make({}))
  }
  const stack = pull.stack.value
  if (Option.isNone(pull.stackEntry))
    return refuse(`GitHub puts ${name} in stack #${stack.number} without its place there: read it again`)
  // Position 1 is the bottom, based on main: `gh stack merge` merges the PR and every open one below it.
  const at = pull.stackEntry.value.position
  const unmerged = stack.entries.nodes.filter((entry) => entry.pullRequest.state === "OPEN")
  const outside = unmerged.filter((entry) => entry.position < at && !scope.has(entry.pullRequest.number))
  if (Array.isReadonlyArrayNonEmpty(outside))
    return refuse(
      `${name} is in stack #${stack.number} above ${outside.map((entry) => `#${entry.pullRequest.number}`).join(", ")}, ` +
        "which this task does not land and which would merge with it: land those first"
    )
  return unmerged.some((entry) => entry.position > at && scope.has(entry.pullRequest.number))
    ? Effect.succeedNone
    : Effect.succeedSome(Merge.cases.Stacked.make({}))
}

/**
 * The PRs still open, each checked against the head that was reviewed: refused when one moved past it, or when a stack
 * would merge more with it. A merged PR is past checking.
 */
const toMerge = Effect.fnUntraced(function* (refs: ReadonlyArray<Pr.Ref>, reviewed: typeof Labels.Heads.Type) {
  const landing = yield* Landing
  const scope = new Set(refs.map((ref) => ref.number))
  const open: Array<ToMerge> = []
  for (const ref of refs) {
    const pull = yield* landing.pull(ref)
    const name = `#${ref.number}`
    if (pull.state === "CLOSED") return yield* refuse(`${name} is closed without a merge: nothing of it can land`)
    if (pull.state === "MERGED") continue
    const approved = yield* Option.match(Record.get(reviewed, ref.key), {
      onNone: () =>
        refuse(
          `no reviewed head of ${name}: with --undoable name it, --reviewed ${ref.key}=<head>; else put the review to the director again`
        ),
      onSome: Effect.succeed
    })
    if (!pull.headRefOid.startsWith(approved)) {
      const same = yield* landing.sameFiles(ref, approved, pull.headRefOid)
      if (!same)
        return yield* refuse(
          `${name}'s head ${Pr.sha(pull.headRefOid)} moved past ${approved}, the head that was reviewed, and does ` +
            "not merge into main cleanly with the same files: review it again. Nothing was merged"
        )
    }
    const how = yield* howOf(name, pull, scope)
    open.push({ ref, head: pull.headRefOid, how })
  }
  return open
})

/**
 * Lands the reviewed PRs on the task's `pr=`, in their order, and completes the task with what landed. Each
 * run starts from where things are: a merged PR is not merged again, and the deploy runs until it is healthy.
 */
export const land = Effect.fn("Lead.land")(function* (input: LandInput) {
  const board = yield* Board
  const landing = yield* Landing
  const id = input.task
  const thread = yield* taskThread(id)
  const root = thread.message
  const completed = Option.filter(Option.fromNullishOr(root.task), Domain.isCompleted)
  if (Option.isSome(completed))
    return Option.match(Option.fromNullishOr(completed.value.result), {
      onNone: () => `#${id} is completed already`,
      onSome: (result) => `#${id} is completed already: ${result}`
    })
  const { principal } = yield* board.me
  const { go, reviewed } = yield* Go.match(input.go, {
    Given: ({ answer }) => Effect.map(goOf(thread, answer), (go) => ({ go, reviewed: Labels.reviewedOf(root.labels) })),
    // Older than anything on the task: whatever the director wrote here, the lead names it in `seen`.
    Standing: ({ reviewed }) => Effect.as(acceptable(thread), { go: id, reviewed })
  })
  // The later of their go and what the lead has read since: a post of theirs it has read and judged is not newer.
  const seen = Option.match(input.seen, {
    onNone: () => go,
    onSome: (read) => (Latest.later(read, go) ? read : go)
  })
  yield* nothingNewer(thread, principal, seen, "landing it")
  const { prs } = Pr.refsOf(root.labels)
  if (!Array.isReadonlyArrayNonEmpty(prs))
    return yield* refuse(`#${id} names no PR (pr=): nothing to merge. Complete it with answered and complete`)
  const repo = yield* landing.repo
  const other = prs.find((ref) => Pr.repoOf(ref) !== repo)
  if (other !== undefined) return yield* refuse(`land does not land ${Pr.repoOf(other)}: merge and deploy it by hand`)

  const open = yield* toMerge(prs, reviewed)
  if (Array.isReadonlyArrayNonEmpty(open)) {
    const trial = yield* landing.trial(open.map(({ ref }) => ref.number))
    if (!trial.ok) return yield* refuse(`the trial merge failed, nothing was merged:\n${trial.out.trim()}`)
    const now = yield* nothingNewerNow(id, principal, seen, "merging")
    // An ask opened during the trial takes the merge out of the standing go.
    if (Go.guards.Standing(input.go)) yield* acceptable(now)
    // The trial took minutes: a push since then is not what was reviewed, nor what the trial merged.
    yield* Effect.forEach(
      open,
      ({ ref, head }) =>
        Effect.flatMap(landing.pull(ref), (pull) =>
          pull.state === "OPEN" && pull.headRefOid !== head
            ? refuse(
                `#${ref.number}'s head moved to ${Pr.sha(pull.headRefOid)} during the trial: nothing was merged. ` +
                  "Run land again"
              )
            : Effect.void
        ),
      { concurrency: "unbounded", discard: true }
    )
    for (const { ref, head, how } of open)
      if (Option.isSome(how))
        yield* landing.merge(ref, head, how.value).pipe(
          Effect.mapError(
            ({ message, cause }) =>
              new LeadError({
                message:
                  `${withCause(message, cause)}\nThe trial merged #${ref.number} cleanly. If GitHub calls it a conflict, ` +
                  "merge main into its branch, push, and run land again: the go still counts while the merged files " +
                  "are the same"
              })
          )
        )
  }
  // What landed, from GitHub: the same words on every run, so a rerun's reply finds the earlier one.
  const merges = yield* Effect.forEach(
    prs,
    (ref) =>
      Effect.flatMap(landing.pull(ref), (pull) =>
        Option.match(pull.mergeCommit, {
          onNone: () => refuse(`#${ref.number} is not merged after its merge: read it on GitHub`),
          onSome: ({ oid }) => Effect.succeed({ ref, commit: oid })
        })
      ),
    { concurrency: "unbounded" }
  )
  const commits = merges.map(({ commit }) => commit)
  const landed = merges.map(({ ref, commit }) => `#${ref.number} merged as ${Pr.sha(commit)}`).join("; ")

  yield* nothingNewerNow(id, principal, seen, "deploying")
  const deploy = yield* landing.deploy
  if (!deploy.ok)
    return yield* refuse(
      `${landed}. The deploy failed; run land again to deploy once it is fixed:\n${deploy.out.trim()}`
    )
  const live = yield* landing.deployed(commits)
  if (!live) return yield* refuse(`${landed}. The deploy said OK but the live release lacks a merge: run land again`)
  const result = `Merged and live: ${prs.map((ref) => `#${ref.number}`).join(", ")}`
  const line = yield* Go.match(input.go, {
    Given: ({ answer }) =>
      answered({
        task: id,
        did: result,
        complete: result,
        ...Option.match(answer, { onNone: () => ({}), onSome: (words) => ({ answer: words }) })
      }),
    Standing: Effect.fnUntraced(function* ({ undoable }) {
      const lead = yield* LeadBoard
      const text = `Landed on the standing go, without a card. A revert: ${undoable}`
      yield* lead.reply(id, text, key("land", id, text))
      return yield* accept({ task: id, result })
    })
  })
  return [result, line].join("\n")
}, fromBoard)

// --- The live Landing: gh, git and the repo's own scripts ------------------------------------------------------

const gitHubRemote = /^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[:/](.+?)(?:\.git)?\/?$/
/** The repo of a GitHub remote's URL, over SSH or HTTPS. */
export const repoOfRemote = (url: string): Option.Option<Pr.Repo> =>
  Option.flatMap(
    Option.fromNullishOr(gitHubRemote.exec(url.trim().toLowerCase())?.[1]),
    Schema.decodeUnknownOption(Pr.Repo)
  )

/** gh, git and the scripts of the project's git `checkout`, whose live release is `liveOf` it. */
export const layer = (checkout: string) =>
  Layer.effect(
    Landing,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fs = yield* FileSystem.FileSystem
      const github = yield* GitHub
      const exec = (command: string, args: ReadonlyArray<string>, options: RunOptions & { checkExit?: true }) =>
        runWithError(spawner, command, args, options, (failure) => new LeadError(failure))
      const git = (args: ReadonlyArray<string>, options: RunOptions & { checkExit?: true }) =>
        exec("git", ["-C", checkout, ...args], options)
      const script = (name: string, args: ReadonlyArray<string>, limit: Duration.Input) =>
        Effect.map(exec(Path.join(checkout, "scripts", name), args, { limit }), (ran): Verdict => ({
          ok: ran.code === 0,
          out: `${ran.out}${ran.err}`
        }))
      const repo = Effect.gen(function* () {
        const { out } = yield* git(["remote", "get-url", "origin"], { limit: "10 seconds", checkExit: true })
        return yield* Option.match(repoOfRemote(out), {
          onNone: () => refuse(`${checkout}'s origin is not a GitHub repo: ${out.trim()}`),
          onSome: Effect.succeed
        })
      })
      return Landing.of({
        repo,
        pull: (ref) => github.pull(ref).pipe(Effect.mapError(fromGitHub)),
        sameFiles: Effect.fnUntraced(function* (ref, approved, head) {
          // `reviewed=` holds a short ID, and git fetches only a full one. A branch can be named like an ID.
          const found = yield* github.tagCommit(ref.owner, ref.repo, approved).pipe(Effect.mapError(fromGitHub))
          const commit = Option.filter(found, (full) => full.startsWith(approved))
          if (Option.isNone(commit)) return false
          const main = "refs/remotes/origin/main"
          yield* git(["fetch", "-q", "origin", `+refs/heads/main:${main}`, commit.value, head], {
            limit: "2 minutes",
            checkExit: true
          })
          const merged = (one: string) => git(["merge-tree", "--write-tree", main, one], { limit: "1 minute" })
          const before = yield* merged(commit.value)
          const now = yield* merged(head)
          return before.code === 0 && now.code === 0 && before.out === now.out
        }),
        trial: (prs) =>
          script(
            "trial-merge.sh",
            prs.map((n) => String(n)),
            "30 minutes"
          ),
        merge: (ref, head, how) =>
          github.merge(Pr.repoOf(ref), ref.number, head, how, checkout).pipe(Effect.mapError(fromGitHub)),
        deploy: script("deploy.sh", [], "20 minutes"),
        deployed: Effect.fnUntraced(function* (commits) {
          const live = yield* fs
            .readLink(liveOf(checkout))
            .pipe(Effect.mapError((cause) => new LeadError({ message: "no live release to read", cause })))
          for (const commit of commits) {
            const held = yield* git(["merge-base", "--is-ancestor", commit, Path.basename(live)], { limit: "1 minute" })
            if (held.code !== 0) return false
          }
          return true
        })
      })
    })
  )

export const live = layer(repository)
