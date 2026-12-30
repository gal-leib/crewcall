import type { GitHubError } from "@orchestration/agents/GitHub"
import { BoardError, Owner, Pr } from "@orchestration/core"
import { State } from "@orchestration/core/State"
import type { Kept } from "@orchestration/core/state/Follower"
import { findBlocks } from "@vercel/board/schemas"
import { Deferred, Effect, Layer, Option, Schema } from "effect"
import recorded from "../../../packages/core/test/fixtures/pr-batch.json"
import * as Follower from "../src/Follower.ts"

export const key = "acme/demo#2"

export const repo = "demo#2"

export type Node = Record<string, unknown>

export const open = (): Node => structuredClone(recorded.data.p2.pullRequest) as Node

export const approved = (node: Node): Node => ({
  ...node,
  reviewDecision: "APPROVED",
  updatedAt: "2026-11-05T23:00:00Z",
  reviews: {
    totalCount: 1,
    nodes: [
      {
        author: { login: "reviewer-a" },
        state: "APPROVED",
        submittedAt: "2026-11-05T23:00:00Z",
        comments: { totalCount: 0 }
      }
    ]
  },
  latestOpinionatedReviews: {
    nodes: [{ author: { login: "reviewer-a" }, state: "APPROVED", submittedAt: "2026-11-05T23:00:00Z" }]
  }
})

/** A stand-in GitHub: the PRs as `nodes` holds them now, and what was asked of it. */
export const fakeGitHub = (
  options: {
    readonly unscopedError?: string
  } = {}
) => {
  const nodes = new Map<string, Node>()
  const errors = new Map<
    string,
    { readonly message: string; readonly type: string; readonly path: ReadonlyArray<string | number> }
  >()
  const calls: Array<string> = []
  // A read can be held after GitHub answered (the answer is what it was when asked) until `gate` opens.
  const held: { gate?: Deferred.Deferred<void> | undefined } = {}
  // While set, GitHub refuses every read with it.
  const refusal: { error: Option.Option<GitHubError> } = { error: Option.none() }
  const layer = Layer.succeed(
    Follower.GitHubForFollower,
    Follower.GitHubForFollower.of({
      login: Effect.succeed("agent-bot"),
      pulls: (refs, now) =>
        Effect.gen(function* () {
          calls.push("graphql")
          if (Option.isSome(refusal.error)) return yield* refusal.error.value
          const data: Record<string, unknown> = {}
          for (const [index, ref] of refs.entries())
            data[`p${index}`] = { pullRequest: structuredClone(nodes.get(ref.key) ?? null) }
          const gate = held.gate
          if (gate !== undefined) {
            held.gate = undefined
            yield* Deferred.await(gate)
          }
          const reported = refs.flatMap(({ key }, index) => {
            const error = errors.get(key)
            return error === undefined ? [] : [{ ...error, path: [`p${index}`, ...error.path] }]
          })
          const global = options.unscopedError === undefined ? [] : [{ message: options.unscopedError }]
          const answer = yield* Schema.decodeUnknownEffect(Pr.BatchAnswer)({
            data,
            errors: [...reported, ...global]
          }).pipe(Effect.orDie)
          return Pr.batchOf(answer, refs, now)
        })
    })
  )
  return { nodes, errors, calls, held, refusal, layer }
}

/**
 * A recorder of the follower's Board writes, as the Board takes them: a root or a reply whose client ID it has seen
 * returns the first (the root with its text then), and `fail` makes the next write of a kind to an ID fail once
 * (`reply 100`, `root <key>`).
 */
export const recorder = () => {
  const writes: Array<string> = []
  // Writes refused, once each; `service.down` refuses every one.
  const fail = new Set<string>()
  const service = { down: false }
  const roots = new Map<string, { id: string; text: string }>()
  const replies = new Set<string>()
  const withdrawals: Array<string> = []
  const rawReplies: Array<{ id: string; text: string }> = []
  const completed = new Map<string, Follower.TaskView>()
  let n = 0
  const refused = (what: string) => {
    if (!service.down && !fail.delete(what)) return Effect.void
    return Effect.fail(new BoardError({ operation: what, message: `refused: ${what}` }))
  }
  const layer = Layer.succeed(
    Follower.FollowerBoard,
    Follower.FollowerBoard.of({
      completed: (id) => Effect.as(refused(`completed ${id}`), Option.fromUndefinedOr(completed.get(id))),
      root: (key, text, labels) =>
        refused(`root ${key}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              const known = roots.get(key)
              if (known !== undefined) return known
              writes.push(`root ${key} ${JSON.stringify(labels)} ${text}`)
              const made = { id: `m${++n}`, text }
              roots.set(key, made)
              return made
            })
          )
        ),
      edit: (id, text) => Effect.sync(() => void writes.push(`edit ${id} ${text}`)),
      reply: (id, text, key) =>
        refused(`reply ${id}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (replies.has(key)) return
              replies.add(key)
              rawReplies.push({ id, text })
              writes.push(`reply ${id} ${Owner.prose(text)}`)
            })
          ),
          Effect.map(() => {
            const block = findBlocks(text).find(
              ({ name, version }) => name === Owner.names.prLine && version === Owner.version
            )
            return Schema.decodeUnknownOption(Owner.PrLine)(block?.data)
          })
        ),
      withdrawReview: (_, comment) => Effect.sync(() => void withdrawals.push(comment.url)),
      label: (id, change) =>
        refused(`label ${id}`).pipe(
          Effect.andThen(Effect.sync(() => void writes.push(`label ${id} ${JSON.stringify(change)}`)))
        )
    })
  )
  return { writes, completed, rawReplies, withdrawals, fail, service, roots, layer }
}

export const task = (fields: Partial<Follower.TaskView> = {}): Follower.TaskView => ({
  id: "100",
  principal: "owner",
  labels: { pr: key, wake: "app-test-lead" },
  state: "claimed",
  worker: Option.some("app-test-worker"),
  lead: Option.some("app-test-lead"),
  ...fields
})

/** What a follower keeps, held in memory: the next follower on it starts as after a restart. */
export const memoryOf = () => {
  let kept: Kept = { prs: {}, owners: {}, told: [], outbox: [] }
  const load = () => kept
  const save = (next: Kept) => {
    kept = structuredClone(next)
  }
  return {
    load,
    save,
    readFollower: Effect.sync(() => structuredClone(kept)),
    saveFollower: (next: Kept) => Effect.sync(() => save(next))
  }
}

/** Runs `steps` with a follower on the fakes; `now` is 2026-11-05T23:45Z unless given. */
export const withFollower = <A, E>(
  github: ReturnType<typeof fakeGitHub>,
  board: ReturnType<typeof recorder>,
  steps: (follower: Follower.Follower) => Effect.Effect<A, E>,
  options: {
    readonly memory?: Follower.FollowerOptions["state"]
    readonly database?: string
    readonly now?: string | (() => string)
    readonly log?: (...words: ReadonlyArray<unknown>) => void
  } = {}
) =>
  Effect.gen(function* () {
    const { now = "2026-11-05T23:45:00Z" } = options
    const stored = yield* Effect.serviceOption(State)
    const state = Option.getOrElse(stored, () => options.memory ?? memoryOf())
    const follower = yield* Follower.make({
      log: options.log ?? (() => {}),
      now: () => Date.parse(typeof now === "string" ? now : now()),
      state
    })
    return yield* steps(follower)
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        github.layer,
        board.layer,
        options.database === undefined ? Layer.empty : State.layer(options.database, true)
      )
    ),
    Effect.runPromise
  )

export const syncAndRead = (follower: Follower.Follower, tasks: ReadonlyArray<Follower.TaskView>) =>
  Effect.andThen(follower.sync(tasks), follower.poll)
