import { describe, expect, test } from "bun:test"
import { GitHubError } from "@orchestration/agents/GitHub"
/**
 * The PR follower against a stand-in GitHub (answers built from the recorded batch read) and a recorder for its Board
 * writes: what it follows, what it says where and to whom, PRs that move, quiet critical PRs and a
 * restart.
 */
import { Owner, Pr } from "@orchestration/core"
import { DateTime, Deferred, Effect, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { stored } from "../../../packages/core/test/fixtures.ts"
import * as Follower from "../src/Follower.ts"
import {
  approved,
  fakeGitHub,
  key,
  memoryOf,
  type Node,
  open,
  recorder,
  repo,
  syncAndRead,
  task,
  withFollower
} from "./FollowerFixtures.ts"

const red = (node: Node): Node => {
  const copy = structuredClone(node) as { commits: { nodes: Array<{ commit: { statusCheckRollup: unknown } }> } }
  for (const entry of copy.commits.nodes)
    entry.commit.statusCheckRollup = {
      state: "FAILURE",
      contexts: {
        totalCount: 1,
        nodes: [{ __typename: "CheckRun", name: "check", status: "COMPLETED", conclusion: "FAILURE" }]
      }
    }
  return copy
}
const merged = (node: Node): Node => ({
  ...node,
  state: "MERGED",
  merged: true,
  mergedAt: "2026-11-05T23:30:00Z",
  closedAt: "2026-11-05T23:30:00Z",
  updatedAt: "2026-11-05T23:30:00Z",
  mergeCommit: { oid: "abcdef1234567890abcdef1234567890abcdef12" }
})
const conflicting = (node: Node): Node => ({ ...node, mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" })
const requested = (node: Node): Node => ({
  ...node,
  reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "reviewer-a" } }] }
})

/** The pr-status block in a root's text. */
const statusIn = (text: string | undefined) =>
  JSON.parse((text ?? "").split("```json#pr-status@2\n")[1]?.split("\n```")[0] ?? "null") as Record<string, unknown>

/** The PR pushed to `oid`: its head, and its last commit. */
const headAt =
  (oid: string) =>
  (node: Node): Node => {
    const [last] = (node as { commits: { nodes: Array<{ commit: Node }> } }).commits.nodes
    return { ...node, headRefOid: oid, commits: { nodes: [{ commit: { ...last?.commit, oid } }] } }
  }

/** One read by a run of its own (a restart before it), at `now`: what was told survives in `memory`. */
const readAlone = (
  github: ReturnType<typeof fakeGitHub>,
  board: ReturnType<typeof recorder>,
  memory: ReturnType<typeof memoryOf>,
  node: Node,
  now?: string
) =>
  withFollower(
    github,
    board,
    (follower) =>
      Effect.gen(function* () {
        github.nodes.set(key, node)
        yield* follower.sync([task()])
        yield* follower.poll
      }),
    { memory, ...(now === undefined ? {} : { now }) }
  )

const worker = "@[owner+app-test-worker]"
const lead = "@[owner+app-test-lead]"
const taskLines = (board: ReturnType<typeof recorder>) => board.writes.filter((write) => write.startsWith("reply 100"))

describe("following a PR named on a task", () => {
  test("opens its PR thread in prs with a pr-status block; no task line", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) => syncAndRead(follower, [task()]))
    const [root, ...rest] = board.writes
    expect(root).toStartWith(`root ${key} {"pr":"${key}"} ${key}: Demo PR 2 (left open)`)
    expect(root).toContain("```json#pr-status@2")
    expect(statusIn(root)).toMatchObject({ pr: key, word: "open", state: "open", checks: { state: "success" } })
    expect(rest).toEqual([])
  })

  test("three failed batches log the outage without alerting individual tasks", async () => {
    const github = fakeGitHub()
    github.refusal.error = Option.some(new GitHubError({ message: "API rate limit" }))
    const board = recorder()
    const memory = memoryOf()
    const errors: Array<string> = []
    await withFollower(
      github,
      board,
      (follower) =>
        Effect.gen(function* () {
          yield* syncAndRead(follower, [task()])
          yield* follower.poll
          yield* follower.poll
        }),
      {
        memory,
        log: (kind, ...parts) => {
          if (kind === "ERROR") errors.push(parts.join(" "))
        }
      }
    )
    expect(errors).toEqual(Array(3).fill("read: API rate limit"))
    expect(board.writes).toEqual([])
    expect(memory.load().prs[key]?.unreadableReads).toBeUndefined()
  })

  test("unscoped errors in partial batches do not count against unreadable aliases", async () => {
    const github = fakeGitHub({ unscopedError: "resource limit exceeded" })
    const board = recorder()
    const memory = memoryOf()
    const other = "acme/demo#3"
    github.nodes.set(key, open())
    await withFollower(
      github,
      board,
      (follower) =>
        Effect.gen(function* () {
          yield* syncAndRead(follower, [task({ labels: { pr: `${key},${other}` } })])
          yield* follower.poll
          yield* follower.poll
        }),
      { memory }
    )
    expect(board.roots.has(key)).toBe(true)
    expect(board.roots.has(other)).toBe(false)
    expect(board.rawReplies.some(({ text }) => text.includes("could not read this PR"))).toBe(false)
    expect(memory.load().prs[other]?.unreadableReads).toBeUndefined()
  })

  test("unreadable PR reads keep the last status and are tried again; the fifteenth tells the lead once", async () => {
    const github = fakeGitHub()
    const board = recorder()
    const memory = memoryOf()
    let now = "2026-11-05T23:45:00Z"
    github.nodes.set(key, open())
    await withFollower(
      github,
      board,
      (follower) =>
        Effect.gen(function* () {
          yield* syncAndRead(follower, [task()])
          const before = memory.load().prs[key]?.last
          const writes = board.writes.length
          github.nodes.set(key, merged(open()))
          github.errors.set(key, {
            message: "queue unreadable",
            type: "FORBIDDEN",
            path: ["pullRequest", "mergeQueueEntry"]
          })
          now = "2026-11-05T23:46:00Z"
          yield* follower.poll
          expect(board.writes).toHaveLength(writes)
          expect(memory.load().prs[key]).toMatchObject({ last: before, readAt: Date.parse(now), unreadableReads: 1 })
          for (let read = 2; read < 15; read++) yield* follower.poll
          expect(board.writes).toHaveLength(writes)
          for (let read = 15; read < 20; read++) yield* follower.poll
          expect(board.writes.filter((line) => line.includes("GitHub could not read this PR"))).toHaveLength(1)
          expect(board.writes.at(-1)).toContain("@[owner+app-test-lead]")
          expect(memory.load().prs[key]?.last).toEqual(before)
          github.errors.delete(key)
          yield* follower.poll
          expect(memory.load().prs[key]?.unreadableReads).toBeUndefined()
        }),
      { memory, now: () => now }
    )
  })

  test("a workflowRun permission error still posts the PR merge", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task()])
        github.nodes.set(key, merged(open()))
        github.errors.set(key, {
          message: "workflow inaccessible",
          type: "FORBIDDEN",
          path: [
            "pullRequest",
            "commits",
            "nodes",
            0,
            "commit",
            "statusCheckRollup",
            "contexts",
            "nodes",
            0,
            "checkSuite",
            "workflowRun"
          ]
        })
        yield* follower.poll
        expect(board.writes.some((line) => line.startsWith("reply 100") && line.includes("merged into"))).toBe(true)
      })
    )
  })

  test("an unchanged active PR upgrades its v1 root once when its saved status predates v2", async () => {
    const github = fakeGitHub()
    const board = recorder()
    const node = open()
    const ref = Pr.parseRef(key)
    if (ref === undefined) throw new Error("invalid PR fixture key")
    const read = Pr.batchOf(Schema.decodeUnknownSync(Pr.BatchAnswer)({ data: { p0: { pullRequest: node } } }), [ref])
      .reads[0]?.result
    if (!Pr.PullRead.guards.Read(read)) throw new Error("no PR in the fixture")
    const last = read.state
    const thread = "existing-root"
    const changed = ["following: open"]
    const data = Pr.status(last, { changed, quiet: null, at: "2026-11-05T23:40:00.000Z" })
    const shown = JSON.stringify(Pr.status(last, { changed: [], quiet: null, at: "" }))
    board.roots.set(key, { id: thread, text: Owner.block(Owner.names.status, data) })
    const memory = memoryOf()
    memory.save({ ...memory.load(), prs: { [key]: { thread, last, changed, shown } } })

    await readAlone(github, board, memory, node)
    await readAlone(github, board, memory, node)
    expect(board.writes).toEqual([expect.stringMatching(/^edit existing-root .*```json#pr-status@2/s)])
    expect(statusIn(board.writes[0])).toMatchObject({ pr: key, state: "open", changed })
  })

  test("an approval: the root is edited, the log gets a line, the worker holding the task is told", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task()])
        github.nodes.set(key, approved(open()))
        yield* follower.poll
      })
    )
    expect(github.calls).toHaveLength(2)
    expect(board.writes.slice(1)).toEqual([
      expect.stringMatching(/^edit m1 .*"word": "approved"/s),
      "reply m1 approved by reviewer-a",
      `reply 100 @[owner+app-test-worker] ${repo}: approved by reviewer-a`
    ])
  })

  test("the agents' own review is not news", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    const mine = approved(open()) as { reviews: { nodes: Array<{ author: { login: string } }> } }
    for (const review of mine.reviews.nodes) review.author.login = "agent-bot"
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task()])
        github.nodes.set(key, mine)
        yield* follower.poll
      })
    )
    expect(board.writes.filter((write) => write.startsWith("reply 100"))).toEqual([])
  })

  test("CI red on a task held awaiting_pr from before: its lead is told, and no hold is lifted", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    const held = task({ state: "blocked" })
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task()])
        yield* follower.sync([held])
        github.nodes.set(key, red(open()))
        yield* follower.poll
      })
    )
    expect(board.writes.at(-1)).toBe(`reply 100 @[owner+app-test-lead] ${repo}: CI red at ba0ca5d: check`)
  })

  test("an approval on a held task wakes its lead: no worker holds it, and the merge is next", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task({ state: "blocked", labels: { pr: key } })])
        github.nodes.set(key, approved(open()))
        yield* follower.poll
      })
    )
    expect(board.writes.filter((write) => write.startsWith("reply 100"))).toEqual([
      `reply 100 @[owner+app-test-lead] ${repo}: approved by reviewer-a`
    ])
  })

  test("a task held on an open PR is told nothing at the first read", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, requested(open()))
    await withFollower(github, board, (follower) => syncAndRead(follower, [task({ state: "blocked" })]))
    expect(board.writes.filter((write) => write.startsWith("reply 100"))).toEqual([])
  })

  test("a task held for review: the line goes to the lead, and the hold stays", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    const held = task({ state: "blocked" })
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [held])
        github.nodes.set(key, red(open()))
        yield* follower.poll
      })
    )
    expect(board.writes.at(-1)).toBe(`reply 100 @[owner+app-test-lead] ${repo}: CI red at ba0ca5d: check`)
  })

  test("a comment is read at the next poll and wakes whoever holds the task", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task()])
        // The director's, on the agents' account.
        const comment = {
          id: "C1",
          author: { login: "agent-bot" },
          createdAt: "2026-11-05T23:40:00Z",
          url: "https://github.com/acme/demo/pull/2#issuecomment-C1",
          body: "Run the review again"
        }
        github.nodes.set(key, { ...open(), comments: { nodes: [comment] } })
        yield* follower.poll
      })
    )
    expect(board.writes.filter((write) => write.startsWith("reply 100"))).toEqual([
      `reply 100 @[owner+app-test-worker] ${repo}: agent-bot commented: "Run the review again" https://github.com/acme/demo/pull/2#issuecomment-C1`
    ])
  })

  test("a marked agent reply on the shared account never reaches the task, but the director's comment does", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    const comment = (id: string, body: string) => ({
      id,
      author: { login: "agent-bot" },
      createdAt: "2026-11-05T23:40:00Z",
      url: `https://github.com/acme/demo/pull/2#issuecomment-${id}`,
      body
    })
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task()])
        github.nodes.set(key, {
          ...open(),
          comments: { nodes: [comment("C1", Pr.agentReply("Fixed")), comment("C2", "Change the label")] }
        })
        yield* follower.poll
      })
    )
    const replies = board.rawReplies.filter(({ id }) => id === "100")
    expect(replies.map(({ text }) => text)).toEqual([
      expect.stringContaining(
        Owner.prLineBlock(
          Owner.PrLine.cases.Commented.make({
            by: "agent-bot",
            url: "https://github.com/acme/demo/pull/2#issuecomment-C2",
            count: 1,
            pr: key,
            at: DateTime.makeUnsafe("2026-11-05T23:40:00Z")
          })
        )
      )
    ])
    expect(replies[0]?.text).toContain("Change the label")
    expect(replies[0]?.text).not.toContain("Fixed")
  })

  test("held awaiting_pr from before: every comment is told, the shared account's too (the director), and nothing is lifted", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    const held = task({ state: "blocked" })
    const comment = (id: string, login: string) => ({
      id,
      author: { login },
      createdAt: "2026-11-05T23:40:00Z",
      url: `https://github.com/acme/demo/pull/2#issuecomment-${id}`,
      body: "Please rename it"
    })
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [held])
        github.nodes.set(key, { ...open(), comments: { nodes: [comment("C1", "agent-bot")] } })
        yield* follower.poll
        github.nodes.set(key, {
          ...open(),
          comments: { nodes: [comment("C1", "agent-bot"), comment("C2", "reviewer-a")] }
        })
        yield* follower.poll
      })
    )
    expect(board.writes.filter((write) => write.startsWith("reply 100"))).toEqual([
      `reply 100 @[owner+app-test-lead] ${repo}: agent-bot commented: "Please rename it" https://github.com/acme/demo/pull/2#issuecomment-C1`,
      `reply 100 @[owner+app-test-lead] ${repo}: reviewer-a commented: "Please rename it" https://github.com/acme/demo/pull/2#issuecomment-C2`
    ])
    expect(board.withdrawals).toEqual(["https://github.com/acme/demo/pull/2#issuecomment-C1"])
  })

  test("the shared account's comment on a claimed task: the worker is told", async () => {
    const comment = {
      id: "C1",
      author: { login: "agent-bot" },
      createdAt: "2026-11-05T23:40:00Z",
      url: "https://github.com/acme/demo/pull/2#issuecomment-C1",
      body: "Also handle X"
    }
    const claimed = recorder()
    const again = fakeGitHub()
    again.nodes.set(key, open())
    await withFollower(again, claimed, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task()])
        again.nodes.set(key, { ...open(), comments: { nodes: [comment] } })
        yield* follower.poll
      })
    )
    expect(claimed.writes.filter((write) => write.startsWith("reply 100"))).toEqual([
      `reply 100 @[owner+app-test-worker] ${repo}: agent-bot commented: "Also handle X" https://github.com/acme/demo/pull/2#issuecomment-C1`
    ])
  })

  test("The director's review on the agents' account: its inline comments reach the lead of a task in review at once", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    const review = {
      id: "R1",
      author: { login: "agent-bot" },
      state: "COMMENTED",
      submittedAt: "2026-11-05T23:40:00Z",
      url: "https://github.com/acme/demo/pull/2#pullrequestreview-R1",
      body: "",
      comments: {
        nodes: [
          {
            id: "D1",
            url: "https://github.com/acme/demo/pull/2#discussion_rD1",
            path: "src/poll.ts",
            body: "Seems excessive"
          }
        ]
      }
    }
    const inReview = task({ state: "blocked" })
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [inReview])
        github.nodes.set(key, {
          ...open(),
          reviews: {
            totalCount: 1,
            nodes: [{ author: review.author, state: review.state, submittedAt: review.submittedAt }]
          },
          newest: { nodes: [review] }
        })
        yield* follower.poll
      })
    )
    expect(board.writes.at(-1)).toBe(
      `reply 100 @[owner+app-test-lead] ${repo}: agent-bot commented on src/poll.ts: "Seems excessive" https://github.com/acme/demo/pull/2#discussion_rD1`
    )
  })

  test("merged: worker and lead told, with what is left on the task", async () => {
    const github = fakeGitHub()
    const board = recorder()
    const other = "acme/demo#3"
    github.nodes.set(key, open())
    github.nodes.set(other, { ...open(), number: 3, url: "https://github.com/acme/demo/pull/3" })
    const both = task({ labels: { pr: `${key},${other}` } })
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [both])
        github.nodes.set(key, merged(open()))
        yield* follower.poll
      })
    )
    expect(board.writes.at(-1)).toBe(
      `reply 100 @[owner+app-test-worker] @[owner+app-test-lead] ${repo}: merged into main as abcdef1; 1 of 2 left: demo#3, open 2h ago`
    )
  })
})

describe("minute by minute", () => {
  const closed = (node: Node): Node => ({ ...node, state: "CLOSED", closedAt: "2026-11-05T23:30:00Z" })
  const commented = (node: Node): Node => ({
    ...node,
    newest: {
      nodes: [
        {
          id: "R1",
          author: { login: "reviewer-a" },
          state: "COMMENTED",
          submittedAt: "2026-11-05T23:40:00Z",
          url: "https://github.com/acme/demo/pull/2#pullrequestreview-R1",
          body: "Rename it",
          comments: { nodes: [] }
        }
      ]
    }
  })
  const comment = `reviewer-a commented: "Rename it" https://github.com/acme/demo/pull/2#pullrequestreview-R1`

  /** `steps` beside the follower's own loop, on a clock they move. */
  const running = (
    github: ReturnType<typeof fakeGitHub>,
    board: ReturnType<typeof recorder>,
    steps: Effect.Effect<void>,
    open_: Follower.TaskView = task()
  ) =>
    withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* Effect.forkChild(Follower.run(follower, Effect.succeed([open_]), () => {}))
        yield* TestClock.adjust("1 second")
        yield* steps
      }).pipe(Effect.provide(TestClock.layer()))
    )

  test.each([
    ["CI red", red, "claimed", [worker], "CI red at ba0ca5d: check"],
    ["CI red", red, "blocked", [lead], "CI red at ba0ca5d: check"],
    ["a review comment", commented, "claimed", [worker], comment],
    ["a review comment", commented, "blocked", [lead], comment],
    ["a merge", merged, "claimed", [worker, lead], "merged into main as abcdef1"],
    ["a merge", merged, "blocked", [lead], "merged into main as abcdef1"],
    ["a close", closed, "claimed", [worker, lead], "closed without merging"],
    ["a close", closed, "blocked", [lead], "closed without merging"]
  ] as const)("%s on a PR (%p, task %s) wakes %p once, within a minute", async (_, change, state, woken, line) => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await running(
      github,
      board,
      Effect.gen(function* () {
        github.nodes.set(key, change(open()))
        yield* TestClock.adjust("1 minute")
        expect(taskLines(board)).toEqual([`reply 100 ${woken.join(" ")} ${repo}: ${line}`])
        yield* TestClock.adjust("5 minutes")
        expect(taskLines(board)).toHaveLength(1)
      }),
      task({ state })
    )
  })

  test("killed at any write of its state, before or after it is on disk: the next run tells the news once", async () => {
    // Runs the read with the news, and kills it at its `at`-th save. Whether it got that far.
    const killedAt = async (at: number, written: boolean) => {
      const github = fakeGitHub()
      const board = recorder()
      const memory = memoryOf()
      github.nodes.set(key, open())
      await withFollower(github, board, (follower) => syncAndRead(follower, [task()]), { memory })
      github.nodes.set(key, red(open()))
      const killed = Deferred.makeUnsafe<void>()
      let saves = 0
      const saveFollower: typeof memory.saveFollower = (kept) =>
        Effect.suspend(() => {
          if (++saves < at) return memory.saveFollower(kept)
          return (written ? memory.saveFollower(kept) : Effect.void).pipe(
            Effect.andThen(Deferred.succeed(killed, undefined)),
            Effect.andThen(Effect.never)
          )
        })
      const reached = await withFollower(
        github,
        board,
        (follower) =>
          syncAndRead(follower, [task()]).pipe(
            Effect.as(false),
            Effect.raceFirst(Effect.as(Deferred.await(killed), true))
          ),
        { memory: { ...memory, saveFollower } }
      )
      await withFollower(github, board, (follower) => syncAndRead(follower, [task()]), { memory })
      expect(taskLines(board)).toEqual([`reply 100 ${worker} ${repo}: CI red at ba0ca5d: check`])
      return reached
    }
    for (const written of [false, true]) {
      let at = 1
      while (await killedAt(at, written)) at++
      expect(at).toBeGreaterThan(3)
    }
  })

  test("GitHub refusing reads: what changed meanwhile is told once, the minute it answers", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await running(
      github,
      board,
      Effect.gen(function* () {
        github.refusal.error = Option.some(new GitHubError({ message: "HTTP 502" }))
        github.nodes.set(key, red(open()))
        yield* TestClock.adjust("3 minutes")
        expect(taskLines(board)).toEqual([])
        github.refusal.error = Option.none()
        yield* TestClock.adjust("3 minutes")
        expect(taskLines(board)).toHaveLength(1)
      })
    )
  })

  test("the Board down for four minutes, with other PRs open: the news is told once it is back", async () => {
    const github = fakeGitHub()
    const board = recorder()
    const others = [3, 4, 5, 6, 7].map((number) => ({ number, key: `acme/demo#${number}` }))
    github.nodes.set(key, open())
    for (const { number, key } of others)
      github.nodes.set(key, { ...open(), number, url: `https://github.com/acme/demo/pull/${number}` })
    await running(
      github,
      board,
      Effect.gen(function* () {
        github.nodes.set(key, red(open()))
        board.service.down = true
        yield* TestClock.adjust("4 minutes")
        expect(taskLines(board)).toEqual([])
        board.service.down = false
        yield* TestClock.adjust("2 minutes")
        expect(taskLines(board)).toHaveLength(1)
      }),
      task({ labels: { pr: [key, ...others.map(({ key }) => key)].join(",") } })
    )
  })

  test("a slow answer is waited for: no second read starts beside it, and its news is told once", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await running(
      github,
      board,
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>()
        github.held.gate = gate
        github.nodes.set(key, red(open()))
        yield* TestClock.adjust("3 minutes")
        expect(github.calls).toHaveLength(2)
        expect(taskLines(board)).toEqual([])
        yield* Deferred.succeed(gate, undefined)
        yield* TestClock.adjust("3 minutes")
        expect(taskLines(board)).toHaveLength(1)
      })
    )
  })
})

describe("a PR already merged when first named", () => {
  test("is read once", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, merged(open()))
    await withFollower(github, board, (follower) => syncAndRead(follower, [task()]).pipe(Effect.andThen(follower.poll)))
    expect(github.calls).toEqual(["graphql"])
    expect(board.writes.filter((write) => write.startsWith("reply"))).toEqual([])
  })
})

describe("across tasks", () => {
  test("a label moved to a follow-up task (after the first completed): a line on the new task", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task()])
        yield* follower.sync([])
        yield* syncAndRead(follower, [task({ id: "200", state: "ready", worker: Option.none() })])
      })
    )
    expect(board.writes.slice(-2)).toEqual([
      `reply 100 ${repo}: moved to #200`,
      `reply 200 ${repo}: moved here from #100; now: open`
    ])
  })

  test.each([
    ["an approval", approved, ["approved by reviewer-a"]],
    ["red checks", red, ["CI red at ba0ca5d: check"]],
    ["a merge conflict", conflicting, ["merge conflict with main"]],
    ["a merge", merged, []]
  ] as const)("%s after the task completed: its lead hears what it must act on, once", async (_, change, lines) => {
    const github = fakeGitHub()
    const board = recorder()
    const memory = memoryOf()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) => syncAndRead(follower, [task({ id: "90" }), task()]), { memory })
    board.completed.set("90", task({ id: "90", state: "completed", worker: Option.none() }))
    // It names a PR it never followed too: forgotten, or put there since.
    const labels = { pr: `${key},acme/demo#3` }
    board.completed.set("100", task({ state: "completed", worker: Option.none(), labels }))
    github.nodes.set(key, change(open()))
    // The first run cannot read the task: the next one tells, and the older task on the PR hears nothing.
    board.fail.add("completed 100")
    for (let run = 0; run < 3; run++)
      await withFollower(github, board, (follower) => syncAndRead(follower, []), { memory })
    const onTasks = board.writes.filter((write) => /^reply (90|100) /.test(write))
    expect(onTasks).toEqual(lines.map((line) => `reply 100 ${lead} ${repo}: ${line}`))
  })

  test("a PR on two tasks: the newest open one hears its news; canceled, the other one; then no one", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task(), task({ id: "200" })])
        github.nodes.set(key, red(open()))
        yield* follower.poll
        yield* follower.sync([task()])
        github.nodes.set(key, approved(red(open())))
        yield* follower.poll
        yield* syncAndRead(follower, [])
      })
    )
    expect(board.writes.filter((write) => /^reply [12]00 @/.test(write))).toEqual([
      `reply 200 ${worker} ${repo}: CI red at ba0ca5d: check`,
      `reply 100 ${worker} ${repo}: moved here from #200; now: CI red: check`,
      `reply 100 ${worker} ${repo}: approved by reviewer-a`
    ])
    expect(github.calls).toHaveLength(3)
  })
})

describe("a task waiting on others' PRs (after=)", () => {
  const other = "acme/demo#3"
  const waiting = (labels: Record<string, string> = { after: `${key},${other}` }) =>
    task({ id: "300", labels: { ...labels, wake: "app-test-lead" } })

  test("after= on one task and pr= on another: only the pr= task hears its news", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task(), waiting({ after: key })])
        github.nodes.set(key, approved(open()))
        yield* follower.poll
      })
    )
    expect(board.writes.filter((write) => write.startsWith("reply 300"))).toEqual([])
    expect(board.writes.some((write) => write.startsWith("reply 100"))).toBe(true)
  })

  test("each merge tells the waiting task's worker and lead and drops the PR from its label; the last unsets it", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    github.nodes.set(other, { ...open(), number: 3, url: "https://github.com/acme/demo/pull/3" })
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [waiting()])
        expect(board.writes.filter((write) => /^(reply|label) 300/.test(write))).toEqual([])
        github.nodes.set(key, merged(open()))
        yield* follower.poll
        yield* follower.sync([waiting()])
        // The next sync reads the task with the label the follower wrote.
        yield* follower.sync([waiting({ after: other })])
        github.nodes.set(other, { ...merged(open()), number: 3, url: "https://github.com/acme/demo/pull/3" })
        yield* follower.poll
        yield* follower.sync([waiting({ after: other })])
        yield* follower.sync([waiting({})])
      })
    )
    expect(board.writes.filter((write) => /^(reply|label) 300/.test(write))).toEqual([
      `label 300 {"set":{"after":"${other}"}}`,
      `reply 300 @[owner+app-test-worker] @[owner+app-test-lead] ${repo}: merged into main as abcdef1, no longer waited on; still waiting on demo#3`,
      `label 300 {"unset":["after"]}`,
      "reply 300 @[owner+app-test-worker] @[owner+app-test-lead] demo#3: merged into main as abcdef1, no longer waited on"
    ])
  })

  test("a PR already merged when named is told at the next sync; a label write refused is tried again, said once", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, merged(open()))
    board.fail.add("label 300")
    const held = waiting({ after: key })
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        const blocked = [{ ...held, state: "blocked" as const, worker: Option.none() }]
        yield* syncAndRead(follower, blocked)
        yield* follower.sync(blocked)
        yield* follower.sync(blocked)
      })
    )
    expect(board.writes.filter((write) => /^(reply|label) 300/.test(write))).toEqual([
      `reply 300 @[owner+app-test-lead] ${repo}: merged into main as abcdef1, no longer waited on`,
      `label 300 {"unset":["after"]}`
    ])
  })

  test("a PR told while its label write fails is not told again when what is left changes", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, merged(open()))
    github.nodes.set(other, { ...open(), number: 3, url: "https://github.com/acme/demo/pull/3" })
    board.fail.add("label 300")
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [waiting()])
        github.nodes.set(other, { ...merged(open()), number: 3, url: "https://github.com/acme/demo/pull/3" })
        yield* syncAndRead(follower, [waiting()])
        yield* follower.sync([waiting()])
      })
    )
    expect(board.writes.filter((write) => /^(reply|label) 300/.test(write))).toEqual([
      `reply 300 @[owner+app-test-worker] @[owner+app-test-lead] ${repo}: merged into main as abcdef1, no longer waited on; still waiting on demo#3`,
      `label 300 {"unset":["after"]}`,
      "reply 300 @[owner+app-test-worker] @[owner+app-test-lead] demo#3: merged into main as abcdef1, no longer waited on"
    ])
  })
})

describe("quiet PRs", () => {
  test("one waiting on a review is left to the app (its status carries quiet)", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, requested(open()))
    await withFollower(github, board, (follower) => syncAndRead(follower, [task()]), { now: "2026-11-09T12:00:00Z" })
    expect(board.writes.filter((write) => write.startsWith("reply 100"))).toEqual([])
    expect(statusIn(board.writes[0])).toMatchObject({
      word: "review requested",
      quiet: { since: "2026-11-05T22:15:00Z", on: ["reviewer-a"], what: "review" }
    })
  })
})

describe("CI on a fresh head", () => {
  // After a push of 1f2e3d4, a title check passed (and a review bot was neutral) before the CI workflow registered,
  // 30 s after the title check started; it passed at 15:30.
  const head = "1f2e3d4c5b6a79880123456789abcdef01234567"
  const run = (name: string, startedAt: string, conclusion: string | null, workflow = "CI") => ({
    __typename: "CheckRun",
    name,
    status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
    conclusion,
    startedAt,
    checkSuite: { workflowRun: { workflow: { name: workflow } } }
  })
  const checks =
    (...contexts: ReadonlyArray<unknown>) =>
    (node: Node): Node =>
      headAt(head)({
        ...node,
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: { state: "SUCCESS", contexts: { totalCount: contexts.length, nodes: contexts } }
              }
            }
          ]
        }
      })
  // GitHub still syncing the push: the head is 1f2e3d4, its last commit still the old head, all green.
  const title = run("pr-title", "2026-11-06T15:00:00Z", "SUCCESS", "title")
  const reviewBot = run("review-bot", "2026-11-06T15:00:05Z", "NEUTRAL", "review-bot")
  const build = (startedAt: string, conclusion: string | null) => run("build", startedAt, conclusion)
  const pushed = checks(title, reviewBot)
  const running = checks(title, reviewBot, build("2026-11-06T15:00:30Z", null))
  const passed = checks(title, reviewBot, build("2026-11-06T15:00:30Z", "SUCCESS"))
  // build re-run on the same head.
  const rerun = checks(title, reviewBot, build("2026-11-06T15:00:30Z", "SUCCESS"), build("2026-11-06T15:33:00Z", null))
  const green = `reply 100 @[owner+app-test-worker] ${repo}: CI green at 1f2e3d4`

  // Each read by a run of its own, at the time the follower made it.
  const reads = async (steps: ReadonlyArray<readonly [(node: Node) => Node, string]>) => {
    const github = fakeGitHub()
    const board = recorder()
    const memory = memoryOf()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) => syncAndRead(follower, [task()]), {
      memory,
      now: "2026-11-06T14:50:00Z"
    })
    for (const [node, now] of steps) await readAlone(github, board, memory, node(open()), now)
    return board
  }

  test("checks that passed before the CI registered are no green; the CI passing is, once, across restarts", async () => {
    const early = await reads([[pushed, "2026-11-06T15:00:10Z"]])
    expect(taskLines(early)).toEqual([])
    expect(statusIn(early.writes.at(-1))).toMatchObject({
      changed: ["following: open", "head 1f2e3d4", "CI running at 1f2e3d4"]
    })
    const board = await reads([
      [pushed, "2026-11-06T15:00:10Z"],
      [running, "2026-11-06T15:05:00Z"],
      [passed, "2026-11-06T15:30:00Z"],
      // A job re-run on the same head, and green again: no second line.
      [rerun, "2026-11-06T15:33:30Z"],
      [passed, "2026-11-06T15:40:00Z"]
    ])
    expect(taskLines(board)).toEqual([green])
  })

  test("a head whose only checks are fast is green once its grace ends", async () => {
    const github = fakeGitHub()
    const board = recorder()
    let now = "2026-11-06T14:50:00Z"
    github.nodes.set(key, open())
    await withFollower(
      github,
      board,
      (follower) =>
        Effect.gen(function* () {
          yield* syncAndRead(follower, [task()])
          github.nodes.set(key, pushed(open()))
          // Just before the title check's grace ends: held back.
          now = "2026-11-06T15:01:59Z"
          yield* follower.poll
          expect(taskLines(board)).toEqual([])
          now = "2026-11-06T15:02:00Z"
          yield* follower.poll
        }),
      { now: () => now }
    )
    expect(taskLines(board)).toEqual([green])
  })

  test("a red that comes back after a re-run is told again; a head pushed back to is told green", async () => {
    const failed = checks(title, reviewBot, build("2026-11-06T15:00:30Z", "FAILURE"))
    const red = `reply 100 @[owner+app-test-worker] ${repo}: CI red at 1f2e3d4: build`
    const board = await reads([
      [failed, "2026-11-06T15:10:00Z"],
      [running, "2026-11-06T15:11:00Z"],
      [failed, "2026-11-06T15:20:00Z"],
      [passed, "2026-11-06T15:30:00Z"],
      // Pushed back to the head it had (ba0ca5d, green), then forward again.
      [(node) => node, "2026-11-06T15:35:00Z"],
      [passed, "2026-11-06T15:36:00Z"]
    ])
    expect(taskLines(board)).toEqual([
      red,
      red,
      green,
      `reply 100 @[owner+app-test-worker] ${repo}: CI green at ba0ca5d`,
      green
    ])
  })
})

describe("a base that moves every few minutes", () => {
  const merge =
    (status: string, mergeable: string) =>
    (node: Node): Node => ({ ...node, mergeStateStatus: status, mergeable })
  const conflict = merge("DIRTY", "CONFLICTING")
  const working = merge("UNKNOWN", "UNKNOWN")
  const behind = merge("BEHIND", "MERGEABLE")

  test("a conflict is told once per head, across GitHub's unknown reads and restarts", async () => {
    const github = fakeGitHub()
    const board = recorder()
    const memory = memoryOf()
    github.nodes.set(key, open())
    // Each read by a run of its own: what was told survives a restart.
    const read = (node: Node) => readAlone(github, board, memory, node)
    await withFollower(github, board, (follower) => syncAndRead(follower, [task()]), { memory })
    for (const node of [conflict(open()), working(open()), conflict(open()), working(open()), conflict(open())])
      await read(node)
    const told = `reply 100 @[owner+app-test-worker] ${repo}: merge conflict with main`
    expect(taskLines(board)).toEqual([told])
    // A new head that still conflicts is told again.
    await read(conflict(headAt("0123456789abcdef0123456789abcdef01234567")(open())))
    expect(taskLines(board)).toEqual([told, `reply 100 @[owner+app-test-worker] ${repo}: CI green at 0123456`, told])
  })

  test("behind wakes no one and lifts no hold: told once in its root, not once per move of the base", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    const held = task({ state: "blocked" })
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [held])
        for (const node of [behind(open()), working(open()), behind(open())]) {
          github.nodes.set(key, node)
          yield* follower.poll
        }
      })
    )
    expect(taskLines(board)).toEqual([])
    expect(statusIn(board.writes.at(-1))).toMatchObject({ changed: ["following: open", "branch is behind main"] })
  })
})

describe("restarts, moved labels and failed writes", () => {
  const other = "acme/demo#3"
  const held = (fields: Partial<Follower.TaskView> = {}) => task({ state: "blocked", ...fields })
  const toTask = (board: ReturnType<typeof recorder>, id = "100") =>
    board.writes.filter((write) => write.startsWith(`reply ${id} `))

  test("a line said before a crash, before its state was kept, is not said twice after it", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    const memory = memoryOf()
    await withFollower(github, board, (follower) => syncAndRead(follower, [task()]), { memory })
    const before = memory.load()
    // The same state on disk twice: the first run told the approval and stopped before it kept that it had.
    const frozen = { readFollower: Effect.sync(() => structuredClone(before)), saveFollower: () => Effect.void }
    github.nodes.set(key, approved(open()))
    for (let run = 0; run < 2; run++)
      await withFollower(
        github,
        board,
        (follower) => syncAndRead(follower, [task()]).pipe(Effect.andThen(follower.poll)),
        {
          memory: frozen
        }
      )
    expect(toTask(board)).toEqual([`reply 100 @[owner+app-test-worker] ${repo}: approved by reviewer-a`])
  })

  test("a label moved to another task, and a merge the same minute: the new task hears of both", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task({ id: "101" })])
        github.nodes.set(key, merged(open()))
        yield* syncAndRead(follower, [task({ id: "101", labels: {} }), held({ id: "202" })])
      })
    )
    expect(board.writes.filter((write) => write.startsWith("reply 10") || write.startsWith("reply 20"))).toEqual([
      `reply 101 ${repo}: moved to #202`,
      `reply 202 ${repo}: moved here from #101; now: open`,
      `reply 202 @[owner+app-test-lead] ${repo}: merged into main as abcdef1`
    ])
    // What the listener knows the notice by (`Wake.landed`).
    expect(board.rawReplies.filter(({ text }) => Option.isSome(Owner.prMergedOf(stored(text))))).toEqual([
      { id: "202", text: expect.stringContaining("merged into main") }
    ])
  })

  test("a line owed from before a restart is written once", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    const memory = memoryOf()
    memory.save({ ...memory.load(), outbox: [{ kind: "reply", to: "100", text: "owed line", key: "k1" }] })
    await withFollower(github, board, (follower) => follower.sync([held()]), { memory })
    expect(board.writes.filter((write) => write.startsWith("reply "))).toEqual(["reply 100 owed line"])
    expect(memory.load().outbox).toEqual([])
  })

  test("a memory that cannot be written is logged, and the follower goes on", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    const lines: Array<string> = []
    await withFollower(
      github,
      board,
      (follower) =>
        Effect.gen(function* () {
          yield* syncAndRead(follower, [task()])
          github.nodes.set(key, red(open()))
          yield* follower.poll
        }),
      {
        log: (...words) => lines.push(words.join(" ")),
        memory: { ...memoryOf(), saveFollower: () => Effect.die(new Error("ENOSPC: no space left on device")) }
      }
    )
    expect(lines.some((line) => line.includes("ENOSPC"))).toBe(true)
    expect(toTask(board)).toEqual([`reply 100 @[owner+app-test-worker] ${repo}: CI red at ba0ca5d: check`])
  })

  test("owners and repos with dashes never share a thread's client ID", () => {
    const ids = ["acme/widget#1", "a-b/c#1", "a/b-c#1", "a_b/c#1"].map(Follower.clientId)
    expect(new Set(ids).size).toBe(ids.length)
    expect(Follower.clientId("acme/widget#1")).toBe("pr-thread-acme_2fwidget_231")
  })

  test("a root made by an earlier run, whose memory is gone, is brought up to date", async () => {
    const github = fakeGitHub()
    const board = recorder()
    board.roots.set(key, { id: "m9", text: `${key}: an old root` })
    github.nodes.set(key, merged(open()))
    await withFollower(github, board, (follower) => syncAndRead(follower, [task()]))
    expect(board.writes[0]).toMatch(/^edit m9 .*"word": "merged"/s)
  })

  test("the root is edited when what it shows changes, though no line is told", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task()])
        github.nodes.set(key, { ...open(), title: "Demo PR 2, renamed" })
        yield* follower.poll
      })
    )
    expect(board.writes.at(-1)).toMatch(/^edit m1 .*"title": "Demo PR 2, renamed"/s)
  })

  test("a PR GitHub does not find: its lead is told once; found again, it is followed past its task", async () => {
    const github = fakeGitHub()
    const board = recorder()
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task()])
        yield* follower.poll
        github.nodes.set(key, open())
        yield* follower.poll
        board.completed.set("100", task({ state: "completed", worker: Option.none() }))
        github.nodes.set(key, approved(open()))
        yield* syncAndRead(follower, [])
      })
    )
    expect(toTask(board)).toEqual([
      `reply 100 @[owner+app-test-lead] ${repo}: GitHub finds no such PR (or cannot see it): check the label`,
      `reply 100 @[owner+app-test-lead] ${repo}: approved by reviewer-a`
    ])
  })

  test("a merged PR no task names is forgotten after a week", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, merged(open()))
    let at = "2026-11-05T20:00:00Z"
    await withFollower(
      github,
      board,
      (follower) =>
        Effect.gen(function* () {
          yield* syncAndRead(follower, [task()])
          yield* follower.sync([])
          expect(Object.keys(follower.kept.prs)).toEqual([key])
          at = "2026-11-13T20:00:00Z"
          yield* follower.sync([])
          expect(Object.keys(follower.kept.prs)).toEqual([])
        }),
      { now: () => at }
    )
  })

  test("a merge on a two-PR task says what is left, read in the same batch or not read yet", async () => {
    const github = fakeGitHub()
    const board = recorder()
    github.nodes.set(key, open())
    await withFollower(github, board, (follower) =>
      Effect.gen(function* () {
        yield* syncAndRead(follower, [task()])
        // The second PR is named now; the first merges before the second can be read.
        github.errors.set(other, { message: "denied", type: "FORBIDDEN", path: ["pullRequest"] })
        yield* follower.sync([task({ labels: { pr: `${key},${other}` } })])
        github.nodes.set(key, merged(open()))
        yield* follower.poll
      })
    )
    expect(toTask(board).at(-1)).toBe(
      `reply 100 @[owner+app-test-worker] @[owner+app-test-lead] ${repo}: merged into main as abcdef1; 1 of 2 left: demo#3, not read yet`
    )
  })
})
