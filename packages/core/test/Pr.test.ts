/**
 * The PR follower's pure parts: which PRs a task names, a PR's state from GitHub's answer, what
 * changed between two reads, who is told, when a PR is quiet, and how PRs move between tasks.
 */
import { describe, expect, test } from "bun:test"
import { checkValue } from "@vercel/board/schemas"
import { Option, Schema } from "effect"
import * as Owner from "../src/Owner.ts"
import * as Pr from "../src/Pr.ts"
import type { Week } from "../src/Time.ts"
import batch from "./fixtures/pr-batch.json"

const israel: Week = { zone: "Asia/Jerusalem", weekend: ["Fri", "Sat"] }
const newYork: Week = { zone: "America/New_York", weekend: ["Sat", "Sun"] }

const ref = (key: string) => {
  const parsed = Pr.parseRef(key)
  if (parsed === undefined) throw new Error(`bad ref ${key}`)
  return parsed
}

const batchOf = (answer: unknown, refs: ReadonlyArray<Pr.Ref>, now?: string) =>
  Pr.batchOf(Schema.decodeUnknownSync(Pr.BatchAnswer)(answer), refs, now)
const statesOf = (answer: unknown, refs: ReadonlyArray<Pr.Ref>, now?: string) => {
  const states = new Map<string, Pr.PrState | null>()
  for (const { ref, result } of batchOf(answer, refs, now).reads) {
    if (Pr.PullRead.guards.Read(result)) states.set(ref.key, result.state)
    if (Pr.PullRead.guards.Missing(result)) states.set(ref.key, null)
  }
  return states
}

describe("labels", () => {
  test("pr= takes one PR or several, comma separated; pr.N= adds more", () => {
    const found = Pr.refsOf({
      pr: "acme/uploader#87, acme/pages#412",
      "pr.2": "acme/console#88",
      wake: "uploader-lead"
    })
    expect(found.prs.map((p) => p.key)).toEqual(["acme/uploader#87", "acme/pages#412", "acme/console#88"])
    expect(found.prs[0]).toMatchObject({ owner: "acme", repo: "uploader", number: 87 })
    expect(found.invalid).toEqual([])
  })

  test("what is not owner/repo#n is reported, not followed; a PR named twice is followed once", () => {
    const found = Pr.refsOf({
      pr: "#87,uploader#1,acme/uploader#87,acme/uploader#87"
    })
    expect(found.prs.map((p) => p.key)).toEqual(["acme/uploader#87"])
    expect(found.invalid).toEqual(["#87", "uploader#1"])
    expect(Pr.refsOf({}).prs).toEqual([])
  })

  test("after= names PRs a task waits on, apart from its own; what is left once some are done", () => {
    const labels = { pr: "acme/uploader#87", after: "acme/pages#412, acme/console#88", "after.2": "x#1" }
    const found = Pr.refsOf(labels)
    expect(found.prs.map((p) => p.key)).toEqual(["acme/uploader#87"])
    expect(found.after.map((p) => p.key)).toEqual(["acme/pages#412", "acme/console#88"])
    expect(found.invalid).toEqual(["x#1"])
    // What is left goes back into after= alone; an entry not understood stays for the lead to fix.
    expect(Pr.afterLeft(labels, [ref("acme/pages#412")])).toEqual({
      left: [Pr.AfterEntry.cases.Pull.make(ref("acme/console#88")), Pr.AfterEntry.cases.Invalid.make({ key: "x#1" })],
      change: { set: { after: "acme/console#88,x#1" }, unset: ["after.2"] },
      labels: { pr: "acme/uploader#87", after: "acme/console#88,x#1" }
    })
    expect(Pr.afterLeft({ pr: "a/b#1", after: "acme/pages#412" }, [ref("acme/pages#412")])).toEqual({
      left: [],
      change: { unset: ["after"] },
      labels: { pr: "a/b#1" }
    })
  })

  test("numbered labels are numeric and PR numbers fit GitHub GraphQL Int", () => {
    const named = Pr.refsOf({
      pr: "acme/demo#1",
      "pr.10": "acme/demo#10",
      "pr.2": "acme/demo#2",
      "pr.-1": "acme/demo#3",
      "pr.9": "acme/demo#2147483648,acme/demo#9007199254740993"
    })
    expect(named.prs.map(({ number }) => number)).toEqual([1, 2, 10])
    expect(named.invalid).toEqual(["acme/demo#2147483648", "acme/demo#9007199254740993"])
  })

  test("a page PR ref must carry the key for its own repository and number", () => {
    const read = Schema.decodeUnknownOption(Pr.Ref)
    const value = { owner: "acme", repo: "demo", number: 1, key: "acme/demo#1" }
    expect(read(value)).toEqual(Option.some(value))
    expect(read({ ...value, key: "acme/demo#2" })).toEqual(Option.none())
  })
})

describe("GitHub's answer", () => {
  const refs = [ref("acme/uploader#87"), ref("acme/demo#1"), ref("acme/demo#2")]

  test("one query reads several PRs, each under its own alias", () => {
    const query = Pr.query(refs)
    expect(query).toContain('p0: repository(owner: "acme", name: "uploader") { pullRequest(number: 87)')
    expect(query).toContain('p2: repository(owner: "acme", name: "demo") { pullRequest(number: 2)')
    expect(query).toContain("mergeQueueEntry")
  })

  test("the query asks for every time a PR's last activity is read from, closedAt too", () => {
    const fields = Pr.query(refs).split("\n")[1] ?? ""
    for (const time of ["createdAt", "updatedAt", "mergedAt", "closedAt"]) expect(fields.split(" ")).toContain(time)
  })

  test("#87 as GitHub answers after the merge", () => {
    const states = statesOf(batch, refs)
    const pr = states.get("acme/uploader#87")
    expect(pr).toMatchObject({
      key: "acme/uploader#87",
      title: "Keep the recipes in order",
      author: "acme-bot",
      state: "merged",
      base: "next",
      head: "b3e4bd84cdb8428892c1ca96ff2f05a2a9c1c7d0",
      mergeCommit: "d9fe59788fe4f6c361c4e2fee91342db9e77186d",
      decision: "approved",
      queue: null,
      unresolved: 0
    })
    // 22 runs; pr-title ran twice, and counts once.
    expect(pr?.checks).toEqual({ state: "success", failing: [], total: 21 })
    expect(pr?.reviews.count).toBe(6)
    expect(pr?.reviews.recent.at(-2)).toEqual({
      by: "reviewer-c",
      state: "APPROVED",
      at: "2026-11-05T11:55:00Z"
    })
    expect(pr?.requestedAt).toEqual({ "reviewer-b": "2026-11-03T10:30:00Z", "reviewer-c": "2026-11-05T11:40:00Z" })
    expect(pr?.lastActivityAt).toBe("2026-11-05T13:31:00Z")
    expect(pr?.queueLeft).toEqual({ at: "2026-11-05T13:30:00Z", reason: "merged" })
  })

  test("a review or a merge the timeline's items miss still counts as activity", () => {
    const node = structuredClone(batch.data.p2.pullRequest) as Record<string, unknown>
    node.reviews = {
      totalCount: 1,
      nodes: [
        {
          author: { login: "reviewer-a" },
          state: "APPROVED",
          submittedAt: "2026-11-05T23:00:00Z"
        }
      ]
    }
    const one = [ref("acme/demo#2")]
    const answer = (pr: unknown) => ({ data: { p0: { pullRequest: pr } } })
    expect(statesOf(answer(node), one).get(one[0]?.key ?? "")?.lastActivityAt).toBe("2026-11-05T23:00:00Z")
    node.mergedAt = "2026-11-05T23:30:00Z"
    expect(statesOf(answer(node), one).get(one[0]?.key ?? "")?.lastActivityAt).toBe("2026-11-05T23:30:00Z")
  })

  test("any update GitHub records counts as activity: a conversation comment is not in the timeline's types", () => {
    const node = structuredClone(batch.data.p2.pullRequest) as Record<string, unknown>
    node.updatedAt = "2026-11-05T23:50:00Z"
    const one = [ref("acme/demo#2")]
    expect(statesOf({ data: { p0: { pullRequest: node } } }, one).get(one[0]?.key ?? "")?.lastActivityAt).toBe(
      "2026-11-05T23:50:00Z"
    )
  })

  test("an open PR, and the rate the query cost", () => {
    const states = statesOf(batch, refs)
    expect(states.get("acme/demo#2")).toMatchObject({
      state: "open",
      merge: "clean",
      decision: "none",
      checks: { state: "success", failing: [], total: 1 },
      requested: []
    })
  })

  test("nullable review connections still yield the PR state", () => {
    const pullRequest = { ...batch.data.p0.pullRequest, reviews: null, reviewRequests: null }
    const answer = statesOf({ data: { p0: { pullRequest } } }, refs)
    expect(answer.get("acme/uploader#87")).toMatchObject({
      state: "merged",
      requested: [],
      reviews: { count: 0, recent: [] }
    })
  })

  test("an alias with a resolver error cannot overwrite saved facts; other aliases still update", () => {
    const answer = batchOf(
      {
        data: { p0: batch.data.p0, p1: batch.data.p1 },
        errors: [{ message: "could not read queue", path: ["p0", "pullRequest", "mergeQueueEntry"] }]
      },
      refs
    )
    expect(answer.reads[0]?.result).toMatchObject(Pr.PullRead.cases.Unreadable.make({ errors: answer.errors }))
    expect(answer.reads[1]?.result).toMatchObject({ _tag: "Read", state: { state: "merged" } })
    expect(answer.errors).toHaveLength(1)
  })

  test("restricted reviewer details leave the PR readable", () => {
    const base = batch.data.p0.pullRequest
    const pullRequest = {
      ...base,
      reviewRequests: null,
      timelineItems: {
        nodes: [{ __typename: "ReviewRequestedEvent", createdAt: base.createdAt, requestedReviewer: null }]
      }
    }
    const errors = [["reviewRequests"], ["timelineItems", "nodes", 0, "requestedReviewer"]].map((field) => ({
      type: "FORBIDDEN",
      message: "team unavailable",
      path: ["p0", "pullRequest", ...field]
    }))
    const answer = batchOf({ data: { p0: { pullRequest } }, errors }, refs)
    expect(answer.reads[0]?.result).toMatchObject({ _tag: "Read", state: { state: "merged", requested: [] } })
    expect(answer.errors).toHaveLength(2)
  })

  test("future enum values preserve the read and fall back to pending checks and unknown mergeability", () => {
    const base = batch.data.p2.pullRequest
    const pullRequest = {
      ...base,
      state: "FUTURE",
      mergeStateStatus: "FUTURE",
      mergeable: "FUTURE",
      reviewDecision: "FUTURE",
      mergeQueueEntry: { position: 2, state: "FUTURE", enqueuedAt: base.createdAt },
      commits: {
        nodes: [
          {
            commit: {
              oid: base.headRefOid,
              statusCheckRollup: {
                state: "FUTURE",
                contexts: { totalCount: 1, nodes: [{ __typename: "CheckRun", name: "test", conclusion: "FUTURE" }] }
              }
            }
          }
        ]
      }
    }
    expect(statesOf({ data: { p0: { pullRequest } } }, refs).get("acme/uploader#87")).toMatchObject({
      state: "open",
      checks: { state: "pending" },
      merge: "unknown",
      queue: { position: 2 }
    })
    const rollup = pullRequest.commits.nodes[0]?.commit.statusCheckRollup
    if (rollup === undefined) throw new Error("missing rollup fixture")
    const outcomes = [
      ["SUCCESS", "success"],
      ["FAILURE", "failure"]
    ] as const
    for (const [rollupState, expected] of outcomes) {
      rollup.state = rollupState
      expect(statesOf({ data: { p0: { pullRequest } } }, refs).get("acme/uploader#87")?.checks.state).toBe(expected)
    }
  })

  test("a workflow resolver failure uses GitHub's overall CI result", () => {
    const base = batch.data.p2.pullRequest
    const path = ["p0", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts", "nodes"]
    const answer = batchOf(
      {
        data: {
          p0: {
            pullRequest: {
              ...base,
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: base.headRefOid,
                      statusCheckRollup: {
                        state: "FAILURE",
                        contexts: {
                          totalCount: 2,
                          nodes: ["FAILURE", "SUCCESS"].map((conclusion, id) => ({
                            __typename: "CheckRun",
                            name: "test",
                            conclusion,
                            checkSuite: { id: String(id), workflowRun: null }
                          }))
                        }
                      }
                    }
                  }
                ]
              }
            }
          }
        },
        errors: [0, 1].map((index) => ({
          message: "workflow inaccessible",
          type: "FORBIDDEN",
          path: [...path, index, "checkSuite", "workflowRun"]
        }))
      },
      refs
    )
    expect(answer.reads[0]?.result).toMatchObject({ _tag: "Read", state: { checks: { state: "failure", total: 2 } } })
  })

  test("each alias yields a read, a missing PR, or an unreadable answer", () => {
    const missing = { data: { p0: { pullRequest: null } } }
    expect(statesOf(missing, [ref("acme/uploader#1")]).get("acme/uploader#1")).toBeNull()
    expect(statesOf({ errors: [{ message: "x" }] }, refs).size).toBe(0)
    const partial = batchOf(
      {
        data: {
          p0: { pullRequest: { ...batch.data.p0.pullRequest, headRefOid: 42 } },
          p1: null,
          p2: batch.data.p2
        },
        errors: [{ message: "denied", path: ["p1"], type: "FORBIDDEN" }]
      },
      refs
    )
    expect(partial.reads.map(({ result }) => result._tag)).toEqual(["Unreadable", "Unreadable", "Read"])
    expect(partial.errors).toMatchObject([{ message: "denied", path: ["p1"] }])
  })
})

// The states #87 goes through, from open to merged.
const base: Pr.PrState = {
  key: "acme/uploader#87",
  url: "https://github.com/acme/uploader/pull/87",
  title: "Keep the recipes in order",
  author: "acme-bot",
  state: "open",
  base: "next",
  head: "8d95878000000000000000000000000000000000",
  mergeCommit: null,
  mergedAt: null,
  checks: { state: "success", failing: [], total: 22 },
  decision: "review_required",
  requested: ["reviewer-b"],
  requestedAt: { "reviewer-b": "2026-11-03T10:30:00Z" },
  reviews: { count: 0, recent: [] },
  unresolved: 0,
  comments: [],
  queue: null,
  queueLeft: null,
  merge: "blocked",
  lastActivityAt: "2026-11-03T10:30:00Z"
}
const at = (state: Pr.PrState, changes: Partial<Pr.PrState>): Pr.PrState => ({ ...state, ...changes })
// A comment of #87's: inline, in review `review`.
const remark = (id: string, by: string, review: string, when: string, text: string): Pr.Comment => ({
  agent: false,
  id,
  by,
  bot: false,
  at: when,
  review,
  url: `https://github.com/acme/uploader/pull/87#discussion_r${id}`,
  path: "rows.go",
  text
})
const commented = at(base, {
  reviews: { count: 1, recent: [{ by: "reviewer-c", state: "COMMENTED", at: "2026-11-05T11:00:00Z" }] },
  comments: ["1", "2", "3"].map((n) => remark(n, "reviewer-c", "R1", "2026-11-05T11:00:00Z", `point ${n}`)),
  unresolved: 3,
  lastActivityAt: "2026-11-05T11:00:00Z"
})
const pushed = at(commented, {
  head: "b3e4bd84cdb8428892c1ca96ff2f05a2a9c1c7d0",
  checks: { state: "pending", failing: [], total: 22 },
  reviews: {
    count: 4,
    recent: [
      ...commented.reviews.recent,
      { by: "acme-bot", state: "COMMENTED", at: "2026-11-05T11:34:00Z" },
      { by: "acme-bot", state: "COMMENTED", at: "2026-11-05T11:35:00Z" },
      { by: "acme-bot", state: "COMMENTED", at: "2026-11-05T11:36:00Z" }
    ]
  },
  comments: [
    ...(commented.comments ?? []),
    ...["4", "5", "6"].map((n) => remark(n, "acme-bot", `R${n}`, `2026-11-05T11:3${n}:00Z`, "Fixed"))
  ],
  requested: ["reviewer-b", "reviewer-c"],
  requestedAt: { ...base.requestedAt, "reviewer-c": "2026-11-05T11:40:00Z" },
  lastActivityAt: "2026-11-05T11:40:00Z"
})
const approved = at(pushed, {
  decision: "approved",
  requested: ["reviewer-b"],
  reviews: {
    count: 5,
    recent: [...pushed.reviews.recent, { by: "reviewer-c", state: "APPROVED", at: "2026-11-05T11:55:00Z" }]
  },
  lastActivityAt: "2026-11-05T11:55:00Z"
})
const red = at(approved, { checks: { state: "failure", failing: ["tests"], total: 22 } })
const green = at(red, { checks: { state: "success", failing: [], total: 22 } })
const queued = at(green, {
  unresolved: 0,
  merge: "clean",
  queue: { state: "QUEUED", position: 2, since: "2026-11-05T12:45:00Z" },
  lastActivityAt: "2026-11-05T12:45:00Z"
})
const first = at(queued, { queue: { state: "AWAITING_CHECKS", position: 1, since: "2026-11-05T12:45:00Z" } })
const merged = at(first, {
  state: "merged",
  queue: null,
  queueLeft: { at: "2026-11-05T13:30:00Z", reason: "merged" },
  mergeCommit: "d9fe59788fe4f6c361c4e2fee91342db9e77186d",
  mergedAt: "2026-11-05T13:30:00Z",
  merge: "unknown",
  lastActivityAt: "2026-11-05T13:30:10Z"
})

const lines = (before: Pr.PrState | undefined, after: Pr.PrState) =>
  Pr.diff(before, after, "acme-bot").map((change) => `${change.kind}: ${change.line}`)

describe("what changed", () => {
  test("#87, step by step: what is worth acting on, and what is progress", () => {
    expect(lines(base, commented)).toEqual([
      [
        "action: reviewer-c commented (3 comments):",
        ...["1", "2", "3"].map(
          (n) => `- on rows.go: "point ${n}" https://github.com/acme/uploader/pull/87#discussion_r${n}`
        )
      ].join("\n")
    ])
    expect(lines(commented, pushed)).toEqual([
      "progress: head b3e4bd8",
      "progress: CI running at b3e4bd8",
      [
        "action: acme-bot commented (3 comments):",
        ...["4", "5", "6"].map((n) => `- on rows.go: "Fixed" https://github.com/acme/uploader/pull/87#discussion_r${n}`)
      ].join("\n"),
      "progress: review requested from reviewer-c"
    ])
    expect(lines(pushed, approved)).toEqual(["action: approved by reviewer-c"])
    expect(lines(approved, red)).toEqual(["action: CI red at b3e4bd8: tests"])
    expect(lines(red, green)).toEqual(["news: CI green at b3e4bd8"])
    expect(lines(green, queued)).toEqual(["progress: in merge queue, position 2"])
    expect(lines(queued, first)).toEqual(["progress: in merge queue, position 1 (awaiting checks)"])
    expect(lines(first, merged)).toEqual(["action: merged into next as d9fe597"])
  })

  test("the follower's own account (the agents' token) does not count as a reviewer", () => {
    const self = at(commented, {
      reviews: {
        count: 2,
        recent: [...commented.reviews.recent, { by: "acme-bot", state: "APPROVED", at: "x" }]
      }
    })
    expect(lines(commented, self)).toEqual([])
  })

  test("merged and closed tell everyone; the rest tells whoever holds the task", () => {
    const [change] = Pr.diff(first, merged, "acme-bot")
    expect(change?.to).toBe("everyone")
    expect(Pr.diff(pushed, approved, "acme-bot")[0]?.to).toBe("lasting")
  })

  test("conflicts, a queue that drops the PR, closing and reopening", () => {
    expect(lines(green, at(green, { merge: "conflict" }))).toEqual(["action: merge conflict with next"])
    // Behind wakes no one: GitHub reads it where an up-to-date branch is required, and only the merge waits on it.
    expect(lines(green, at(green, { merge: "behind" }))).toEqual(["progress: branch is behind next"])
    const removed = at(first, { queue: null, queueLeft: { at: "2026-11-05T13:00:00Z", reason: "failed checks" } })
    expect(lines(first, removed)).toEqual(["action: removed from the merge queue: failed checks"])
    expect(Pr.diff(first, removed, "acme-bot")[0]?.to).toBe("lasting")
    const closed = at(green, { state: "closed" })
    expect(lines(green, closed)).toEqual(["action: closed without merging"])
    expect(lines(closed, green)).toEqual(["action: reopened"])
    expect(lines(green, at(green, { state: "draft" }))).toEqual(["progress: converted to draft"])
  })

  test("a merge conflict is told once per head and base, through GitHub's unknown reads", () => {
    const conflict = at(green, { merge: "conflict" })
    const working = at(green, { merge: "unknown" })
    // Each read as the follower takes it: settled against the last, told, and kept.
    const told = ([first, ...reads]: ReadonlyArray<Pr.PrState>) => {
      let kept = first as Pr.PrState
      return reads.flatMap((read) => {
        const state = Pr.settle(kept, read)
        const changes = Pr.diff(kept, state, "acme-bot")
        kept = state
        return changes.map((change) => `${change.kind}: ${change.line}`)
      })
    }
    const once = ["action: merge conflict with next"]
    // The base moves: GitHub works it out again (unknown) and finds the same conflict.
    expect(told([green, conflict, working, conflict, working, conflict])).toEqual(once)
    // A new head that still conflicts is told; so is a conflict that cleared and came back.
    const moved = at(conflict, { head: "0123456789abcdef0123456789abcdef01234567" })
    expect(told([green, conflict, working, moved])).toEqual([
      ...once,
      "progress: head 0123456",
      "news: CI green at 0123456",
      ...once
    ])
    expect(told([green, conflict, green, conflict])).toEqual([...once, ...once])
    // Behind between two conflicts clears it too: GitHub found no conflict.
    const behind = at(green, { merge: "behind" })
    expect(told([green, conflict, behind, conflict])).toEqual([...once, "progress: branch is behind next", ...once])
    // Behind is told once too, and wakes no one.
    expect(told([green, behind, working, behind, working, behind])).toEqual(["progress: branch is behind next"])
    // The same head moved onto another base conflicts with it: news.
    expect(told([green, conflict, working, at(conflict, { base: "release" })])).toEqual([
      ...once,
      "action: merge conflict with release"
    ])
    // Closed and reopened, still in conflict: told with the reopening.
    const closed = at(conflict, { state: "closed" })
    expect(told([green, conflict, closed, conflict])).toEqual([
      ...once,
      "action: closed without merging",
      "action: reopened",
      ...once
    ])
    // Settled: the root keeps showing the conflict while GitHub works it out; a closed PR keeps nothing.
    expect(Pr.settle(conflict, working).merge).toBe("conflict")
    expect(Pr.settle(conflict, at(working, { head: "0123456789abcdef0123456789abcdef01234567" })).merge).toBe("unknown")
    expect(Pr.settle(conflict, at(working, { state: "closed" })).merge).toBe("unknown")
  })

  const run = (name: string, conclusion: string | null, startedAt: string, workflow = "CI") => ({
    __typename: "CheckRun",
    name,
    status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
    conclusion,
    startedAt,
    checkSuite: { workflowRun: { workflow: { name: workflow } } }
  })
  // The checks #87 reads with these on its head, read at `now`.
  const checks = (state: string, contexts: ReadonlyArray<unknown>, totalCount = contexts.length, now?: string) => {
    const node = structuredClone(batch.data.p2.pullRequest) as Record<string, unknown>
    const rollup = { state, contexts: { totalCount, nodes: contexts } }
    return statesOf(
      { data: { p0: { pullRequest: { ...node, commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] } } } } },
      [ref("acme/uploader#87")],
      now
    ).get("acme/uploader#87")?.checks
  }

  test("checks: only each check's newest run counts, and a cancelled one is no failure", () => {
    // A push started a run and a second push's run superseded it: the first was cancelled, and its summing-up job
    // failed for it; GitHub's own state says FAILURE.
    const superseded = [
      run("format", "CANCELLED", "2026-11-03T12:00:00Z"),
      run("all-checks", "FAILURE", "2026-11-03T12:00:10Z"),
      run("format", "SUCCESS", "2026-11-03T12:01:00Z"),
      run("all-checks", "SUCCESS", "2026-11-03T12:40:00Z"),
      run("publish", "SKIPPED", "2026-11-03T12:05:00Z"),
      run("lint", "NEUTRAL", "2026-11-03T12:05:00Z"),
      { __typename: "StatusContext", context: "pr-title", state: "SUCCESS", createdAt: "2026-11-03T12:00:05Z" }
    ]
    expect(checks("FAILURE", superseded)).toEqual({ state: "success", failing: [], total: 5 })
    // A cancelled run with no newer one is not red either; one still running is pending.
    expect(checks("FAILURE", [run("tests", "CANCELLED", "2026-11-03T12:00:00Z")])?.state).toBe("success")
    expect(checks("PENDING", [...superseded, run("tests", null, "2026-11-03T12:50:00Z")])?.state).toBe("pending")
    // The newest run failing is red, though an older one passed; a job of the same name in another workflow stays apart.
    const red = [
      run("tests", "SUCCESS", "2026-11-03T12:00:00Z"),
      run("tests", "FAILURE", "2026-11-03T12:20:00Z"),
      run("tests", "SUCCESS", "2026-11-03T12:30:00Z", "Nightly")
    ]
    expect(checks("FAILURE", red)).toEqual({ state: "failure", failing: ["tests"], total: 2 })
    // More checks than the 100 read: GitHub's state stands.
    expect(checks("FAILURE", superseded, 150)?.state).toBe("failure")
  })

  test("checks: a workflow run cancelled as superseded counts not at all while its new run is on the head", () => {
    // The old run was cancelled by the one after it, and its all-checks failed at 10:00:05; the new run's all-checks
    // started only at 10:30.
    const suite = (id: string, conclusion: string | null, workflow = "ci") => ({
      checkSuite: { id, conclusion, workflowRun: { workflow: { name: workflow } } }
    })
    const old = (name: string, conclusion: string, startedAt: string) => ({
      ...run(name, conclusion, startedAt),
      ...suite("old", "CANCELLED")
    })
    const fresh = (name: string, conclusion: string | null, startedAt: string) => ({
      ...run(name, conclusion, startedAt),
      ...suite("new", null)
    })
    const title = { ...run("pr-title", "SUCCESS", "2026-11-07T10:00:05Z"), ...suite("title", "SUCCESS", "title") }
    const cancelled = [
      old("build", "CANCELLED", "2026-11-07T10:00:00Z"),
      old("tests", "CANCELLED", "2026-11-07T10:00:00Z"),
      old("all-checks", "FAILURE", "2026-11-07T10:00:05Z"),
      title
    ]
    const running = [
      ...cancelled,
      fresh("build", "SUCCESS", "2026-11-07T10:00:30Z"),
      fresh("tests", null, "2026-11-07T10:00:40Z")
    ]
    expect(checks("FAILURE", running, running.length, "2026-11-07T10:01:00Z")).toEqual({
      state: "pending",
      failing: [],
      total: 3
    })
    const done = [
      ...running.slice(0, -1),
      fresh("tests", "SUCCESS", "2026-11-07T10:00:40Z"),
      fresh("all-checks", "SUCCESS", "2026-11-07T10:30:00Z")
    ]
    expect(checks("SUCCESS", done, done.length, "2026-11-07T10:30:10Z")?.state).toBe("success")
    // The new run failing is red; a cancelled run with no other of its workflow on the head stands as before.
    const red = [...running.slice(0, -1), fresh("tests", "FAILURE", "2026-11-07T10:00:40Z")]
    expect(checks("FAILURE", red, red.length, "2026-11-07T10:15:00Z")).toEqual({
      state: "failure",
      failing: ["tests"],
      total: 3
    })
    // A new run still queued (no job started) supersedes it too.
    const queued = [
      ...cancelled,
      { ...run("build", null, ""), status: "QUEUED", startedAt: null, ...suite("new", null) }
    ]
    expect(checks("FAILURE", queued, queued.length, "2026-11-07T10:00:20Z")?.state).toBe("pending")
    // Nor does one with only an older run of its workflow beside it (a push run, say): that run did not replace it.
    const older = [...cancelled, { ...run("lint", "SUCCESS", "2026-11-07T09:50:00Z"), ...suite("push", "SUCCESS") }]
    expect(checks("FAILURE", older, older.length, "2026-11-07T10:15:00Z")?.failing).toEqual(["all-checks"])
    expect(checks("FAILURE", cancelled, cancelled.length, "2026-11-07T10:15:00Z")).toEqual({
      state: "failure",
      failing: ["all-checks"],
      total: 4
    })
  })

  test("checks that all passed within the grace of the head's first are still pending: CI may not have registered", () => {
    const title = {
      __typename: "StatusContext",
      context: "pr-title",
      state: "SUCCESS",
      createdAt: "2026-11-06T15:00:00Z"
    }
    const at = (now: string | undefined, contexts: ReadonlyArray<unknown>) =>
      checks("SUCCESS", contexts, contexts.length, now)
    expect(at("2026-11-06T15:00:10Z", [title])).toEqual({
      state: "pending",
      failing: [],
      total: 1
    })
    expect(at("2026-11-06T15:01:59Z", [title])?.state).toBe("pending")
    expect(at("2026-11-06T15:02:00Z", [title])?.state).toBe("success")
    // Timed from the head's first check, not its newest; red is red at once; no time given, no grace.
    expect(at("2026-11-06T15:02:05Z", [title, run("tests", "SUCCESS", "2026-11-06T15:00:30Z")])?.state).toBe("success")
    expect(at("2026-11-06T15:00:31Z", [title, run("tests", "FAILURE", "2026-11-06T15:00:30Z")])?.state).toBe("failure")
    expect(at(undefined, [title])?.state).toBe("success")
  })

  test("green is told once per head: a job re-run green on it is no news; red again is, and so is a head pushed back to", () => {
    const told = ([first, ...reads]: ReadonlyArray<Pr.PrState>) => {
      let kept = first as Pr.PrState
      let green = kept.checks.state === "success" ? kept.head : undefined
      return reads.flatMap((read) => {
        const changes = Pr.diff(kept, read, "acme-bot", green)
        kept = read
        if (read.checks.state === "success") green = read.head
        return changes.filter((change) => change.kind !== "progress").map((change) => change.line)
      })
    }
    const running = at(green, { checks: { state: "pending", failing: [], total: 22 } })
    expect(told([red, green, running, green])).toEqual(["CI green at b3e4bd8"])
    expect(told([red, running, red])).toEqual(["CI red at b3e4bd8: tests"])
    const moved = at(running, { head: "0123456789abcdef0123456789abcdef01234567" })
    expect(told([green, moved, green])).toEqual(["CI green at b3e4bd8"])
  })

  test("checks of a last commit that is not the head (GitHub still syncing a push) are not the head's", () => {
    const node = structuredClone(batch.data.p2.pullRequest) as Record<string, unknown>
    const read = statesOf({ data: { p0: { pullRequest: { ...node, headRefOid: "0123456789abcdef" } } } }, [
      ref("acme/uploader#87")
    ]).get("acme/uploader#87")?.checks
    expect(read).toEqual({ state: "pending", failing: [], total: 0 })
  })

  test("a read where GitHub has not worked out mergeability says nothing of a conflict", () => {
    const node = structuredClone(batch.data.p2.pullRequest) as Record<string, unknown>
    const read = (status: string, mergeable: string) =>
      statesOf({ data: { p0: { pullRequest: { ...node, mergeStateStatus: status, mergeable } } } }, [
        ref("acme/uploader#87")
      ]).get("acme/uploader#87")?.merge
    expect(read("BLOCKED", "UNKNOWN")).toBe("unknown")
    expect(read("BEHIND", "UNKNOWN")).toBe("unknown")
    expect(read("DIRTY", "UNKNOWN")).toBe("conflict")
    expect(read("BLOCKED", "MERGEABLE")).toBe("blocked")
  })

  test("a PR that joined and left the queue between two reads: the newer removal is told", () => {
    const dropped = at(green, { queueLeft: { at: "2026-11-05T13:00:00Z", reason: "failed checks" } })
    expect(lines(green, dropped)).toEqual(["action: removed from the merge queue: failed checks"])
    expect(lines(dropped, dropped)).toEqual([])
  })

  test("a verdict the reviews window missed still wakes: the decision changed", () => {
    // Ten replies by the agents' own account push the reviewer's verdict out of the last reviews read.
    const own = Array.from({ length: 10 }, (_, i) => ({
      by: "acme-bot",
      state: "COMMENTED",
      at: `2026-11-05T12:2${i}:00Z`
    }))
    const blocked = at(pushed, {
      decision: "changes_requested",
      reviews: { count: pushed.reviews.count + 11, recent: own }
    })
    expect(lines(pushed, blocked)).toEqual(["action: changes requested"])
    expect(lines(pushed, at(blocked, { decision: "approved" }))).toEqual(["action: approved"])
    // Told once, by the reviewer's own line when the window has it.
    expect(lines(pushed, approved)).toEqual(["action: approved by reviewer-c"])
  })

  test("the first read is a progress line; a read that changes nothing is no line (events repeat)", () => {
    expect(lines(undefined, queued)).toEqual(["progress: following: in merge queue, position 2"])
    expect(lines(queued, queued)).toEqual([])
  })
})

describe("comments (a comment has no event, so each read looks for new ones)", () => {
  const one = [ref("acme/uploader#87")]
  const conversation = (id: string, login: string, body: string, createdAt = "2026-11-05T12:30:00Z") => ({
    id,
    author: { login },
    createdAt,
    url: `https://github.com/acme/uploader/pull/87#issuecomment-${id}`,
    body
  })
  const inline = (id: string, path: string, body: string) => ({
    id,
    url: `https://github.com/acme/uploader/pull/87#discussion_r${id}`,
    path,
    body
  })
  const read = (comments: ReadonlyArray<unknown>, reviews: ReadonlyArray<unknown> = []) => {
    const node = structuredClone(batch.data.p2.pullRequest) as Record<string, unknown>
    node.comments = { nodes: comments }
    node.reviews = { totalCount: reviews.length, nodes: reviews }
    node.newest = { nodes: reviews }
    const state = statesOf({ data: { p0: { pullRequest: node } } }, one).get("acme/uploader#87")
    if (state === null || state === undefined) throw new Error("no state")
    return state
  }
  const told = (before: Pr.PrState | undefined, after: Pr.PrState) =>
    Pr.diff(before, after, "acme-bot").map((change) => `${change.kind}: ${change.line}`)

  test("the query reads the conversation's comments, and each review's text and inline comments", () => {
    const query = Pr.query(one)
    expect(query).toContain("comments(last: 20) { nodes { id author { __typename login } createdAt url body } }")
    expect(query).toContain(
      "newest: reviews(last: 10) { nodes { id author { __typename login } state submittedAt url body comments(first: 20) { nodes { id author { __typename login } url path body } } } }"
    )
  })

  test("decoded: who, when, where, and a one-line excerpt", () => {
    const state = read(
      [
        conversation("C1", "acme-bot", "Run the review\n\nagain, please"),
        conversation("C2", "acme-bot", "Both ran.\n\n<!-- a hidden note -->")
      ],
      [
        {
          id: "R1",
          author: { login: "reviewer-c" },
          state: "COMMENTED",
          submittedAt: "2026-11-05T12:31:00Z",
          url: "https://github.com/acme/uploader/pull/87#pullrequestreview-R1",
          body: "",
          comments: { totalCount: 1, nodes: [inline("D1", "src/a.ts", "x".repeat(300))] }
        }
      ]
    )
    expect(state.comments).toEqual([
      {
        id: "C1",
        by: "acme-bot",
        agent: false,
        bot: false,
        at: "2026-11-05T12:30:00Z",
        review: null,
        url: "https://github.com/acme/uploader/pull/87#issuecomment-C1",
        path: null,
        text: "Run the review again, please"
      },
      {
        id: "C2",
        by: "acme-bot",
        agent: false,
        bot: false,
        at: "2026-11-05T12:30:00Z",
        review: null,
        url: "https://github.com/acme/uploader/pull/87#issuecomment-C2",
        path: null,
        text: "Both ran."
      },
      {
        id: "D1",
        by: "reviewer-c",
        agent: false,
        bot: false,
        // When its review was submitted.
        at: "2026-11-05T12:31:00Z",
        review: "R1",
        url: "https://github.com/acme/uploader/pull/87#discussion_rD1",
        path: "src/a.ts",
        text: `${"x".repeat(197)}...`
      }
    ])
    // Cut by code points: an emoji at the cut stays whole.
    const emoji = read([conversation("C3", "reviewer-c", `${"x".repeat(196)}\u{1F600}${"y".repeat(10)}`)])
    expect(emoji.comments?.[0]?.text).toBe(`${"x".repeat(196)}\u{1F600}...`)
  })

  test("agent replies end with a blank line and a visible footer", () => {
    expect(Pr.agentReply("Done.  ")).toBe("Done.\n\nPosted by an Orchestration agent.")
  })

  test("reports comments when the footer is not standalone, not final, or from another account", () => {
    const sameLine = conversation("C1", "acme-bot", "Quoted: Posted by an Orchestration agent.")
    const followed = conversation("C2", "acme-bot", `${Pr.agentReply("Discuss this footer.")}\n\nI still need changes.`)
    const another = conversation("C3", "reviewer-c", "\n\nPosted by an Orchestration agent.")
    expect(told(read([]), read([sameLine, followed, another]))).toEqual([
      [
        "action: acme-bot commented (2 comments):",
        '- "Quoted: Posted by an Orchestration agent." https://github.com/acme/uploader/pull/87#issuecomment-C1',
        '- "Discuss this footer. Posted by an Orchestration agent. I still need changes." https://github.com/acme/uploader/pull/87#issuecomment-C2'
      ].join("\n"),
      'action: reviewer-c commented: "Posted by an Orchestration agent." https://github.com/acme/uploader/pull/87#issuecomment-C3'
    ])
  })

  test("the shared account's marked replies are skipped in conversation and inline", () => {
    const comment = conversation("C1", "acme-bot", "Run the review again")
    const agent = conversation("C2", "acme-bot", `${Pr.agentReply("Done.").replaceAll("\n", "\r\n")}  \r\n`)
    const review = {
      id: "R1",
      author: { login: "reviewer-c" },
      state: "COMMENTED",
      submittedAt: "2026-11-05T12:40:00Z",
      body: "",
      comments: {
        nodes: [{ ...inline("D1", "src/a.ts", Pr.agentReply("Fixed.")), author: { login: "acme-bot" } }]
      }
    }
    expect(told(read([]), read([comment, agent], [review]))).toEqual([
      'action: acme-bot commented: "Run the review again" https://github.com/acme/uploader/pull/87#issuecomment-C1'
    ])
  })

  test("marked replies keep older comments from resurfacing as new when the read window moves", () => {
    const old = conversation("C1", "acme-bot", "Already read")
    const agent = conversation("C2", "acme-bot", Pr.agentReply("Done."), "2026-11-05T12:31:00Z")
    const newest = conversation("C3", "acme-bot", Pr.agentReply("Updated."), "2026-11-05T12:32:00Z")
    expect(told(Pr.memoryOf(read([agent, newest])), read([old, agent]))).toEqual([])
  })

  test("The director's draft (a pending review) is not told until they submit it", () => {
    const draft = {
      id: "R1",
      author: { login: "acme-bot" },
      state: "PENDING",
      submittedAt: null,
      url: "https://github.com/acme/uploader/pull/87#pullrequestreview-R1",
      body: "",
      comments: { totalCount: 1, nodes: [inline("D1", "src/a.ts", "Half a thought")] }
    }
    expect(read([], [draft]).comments).toEqual([])
  })

  test("a bot's conversation comment goes to the PR thread only; its review comments wake", () => {
    const bot = {
      ...conversation("C1", "preview-bot", "Preview ready"),
      author: { __typename: "Bot", login: "preview-bot" }
    }
    expect(told(read([]), read([bot]))).toEqual([
      'progress: preview-bot commented: "Preview ready" https://github.com/acme/uploader/pull/87#issuecomment-C1'
    ])
    const review = {
      id: "R1",
      author: { __typename: "Bot", login: "review-bot" },
      state: "COMMENTED",
      submittedAt: "2026-11-05T12:31:00Z",
      url: "https://github.com/acme/uploader/pull/87#pullrequestreview-R1",
      body: "",
      comments: { totalCount: 1, nodes: [inline("D1", "src/a.ts", "Possible nil")] }
    }
    expect(told(read([]), read([], [review]))).toEqual([
      'action: review-bot commented on src/a.ts: "Possible nil" https://github.com/acme/uploader/pull/87#discussion_rD1'
    ])
  })

  test("a review's inline comments are one line for its author, each comment under it; told once", () => {
    const review = {
      id: "R1",
      author: { login: "reviewer-c" },
      state: "COMMENTED",
      submittedAt: "2026-11-05T12:31:00Z",
      url: "https://github.com/acme/uploader/pull/87#pullrequestreview-R1",
      body: "",
      comments: {
        totalCount: 2,
        nodes: [inline("D1", "src/a.ts", "Why a map here?"), inline("D2", "src/b.ts", "This @[owner+lead] can go")]
      }
    }
    const before = read([])
    const after = read([], [review])
    expect(told(before, after)).toEqual([
      [
        "action: reviewer-c commented (2 comments):",
        '- on src/a.ts: "Why a map here?" https://github.com/acme/uploader/pull/87#discussion_rD1',
        // A mention in someone's comment wakes no one on the Board.
        '- on src/b.ts: "This @[owner+ lead] can go" https://github.com/acme/uploader/pull/87#discussion_rD2'
      ].join("\n")
    ])
    expect(told(after, after)).toEqual([])
  })

  test("a review's own text is a comment; a verdict keeps its line", () => {
    const review = (state: string, body: string) => ({
      id: `R-${state}`,
      author: { login: "reviewer-c" },
      state,
      submittedAt: "2026-11-05T12:31:00Z",
      url: `https://github.com/acme/uploader/pull/87#pullrequestreview-${state}`,
      body,
      comments: { totalCount: 0, nodes: [] }
    })
    const before = read([])
    expect(told(before, read([], [review("COMMENTED", "Looks close")]))).toEqual([
      'action: reviewer-c commented: "Looks close" https://github.com/acme/uploader/pull/87#pullrequestreview-COMMENTED'
    ])
    expect(told(before, read([], [review("APPROVED", "")]))).toEqual(["action: approved by reviewer-c"])
  })

  test("more than five in one read: the first five, and how many more", () => {
    const many = Array.from({ length: 7 }, (_, i) => conversation(`C${i}`, "reviewer-c", `point ${i}`))
    const [line] = told(read([]), read(many))
    expect(line?.split("\n")).toEqual([
      "action: reviewer-c commented (7 comments):",
      ...[0, 1, 2, 3, 4].map((i) => `- "point ${i}" https://github.com/acme/uploader/pull/87#issuecomment-C${i}`),
      "- and 2 more"
    ])
  })

  test("a state kept from before comments were read is a baseline: nothing already there is told", () => {
    const { comments: _, ...old } = read([])
    expect(told(old, read([conversation("C1", "reviewer-c", "an old comment")]))).toEqual([])
  })

  test("a review's comments drafted before the last read's comments are told: a review counts from its submission", () => {
    const before = read([conversation("C1", "acme-bot", "Pushed.", "2026-11-05T12:05:00Z")])
    const review = {
      id: "R1",
      author: { login: "reviewer-c" },
      state: "COMMENTED",
      submittedAt: "2026-11-05T12:20:00Z",
      url: "https://github.com/acme/uploader/pull/87#pullrequestreview-R1",
      body: "",
      // Drafted at 12:00, before C1; GitHub gives an inline comment's draft time.
      comments: { totalCount: 1, nodes: [{ ...inline("D1", "src/a.ts", "Why?"), createdAt: "2026-11-05T12:00:00Z" }] }
    }
    const after = read([conversation("C1", "acme-bot", "Pushed.", "2026-11-05T12:05:00Z")], [review])
    expect(told(before, after)).toEqual([
      'action: reviewer-c commented on src/a.ts: "Why?" https://github.com/acme/uploader/pull/87#discussion_rD1'
    ])
  })

  test("a review's comment past the 20 read, which slid in, is not told: its review was seen", () => {
    const review = (ids: ReadonlyArray<string>) => ({
      id: "R1",
      author: { login: "reviewer-c" },
      state: "COMMENTED",
      submittedAt: "2026-11-05T12:20:00Z",
      url: "https://github.com/acme/uploader/pull/87#pullrequestreview-R1",
      body: "",
      comments: { totalCount: 21, nodes: ids.map((id) => inline(id, "src/a.ts", id)) }
    })
    expect(told(read([], [review(["D1", "D2"])]), read([], [review(["D2", "D3"])]))).toEqual([])
  })

  test("a conversation comment that slid in is judged against the conversation, not an older review", () => {
    const old = {
      id: "R1",
      author: { login: "reviewer-c" },
      state: "COMMENTED",
      submittedAt: "2026-11-03T10:00:00Z",
      url: "https://github.com/acme/uploader/pull/87#pullrequestreview-R1",
      body: "Day one",
      comments: { totalCount: 0, nodes: [] }
    }
    const window = read([conversation("C2", "reviewer-c", "kept", "2026-11-05T12:30:00Z")], [old])
    const slid = read([conversation("C1", "reviewer-c", "day two", "2026-11-04T12:00:00Z")], [old])
    expect(told(window, slid)).toEqual([])
  })

  test("memory keeps the newest conversation comment and one comment of each review: enough to tell what is new", () => {
    const review = {
      id: "R1",
      author: { login: "reviewer-c" },
      state: "COMMENTED",
      submittedAt: "2026-11-05T12:31:00Z",
      url: "https://github.com/acme/uploader/pull/87#pullrequestreview-R1",
      body: "",
      comments: { nodes: [inline("D1", "src/a.ts", "one"), inline("D2", "src/a.ts", "two")] }
    }
    const state = read(
      [
        conversation("C1", "reviewer-c", "older", "2026-11-05T12:00:00Z"),
        conversation("C2", "reviewer-c", "newer", "2026-11-05T12:30:00Z")
      ],
      [review]
    )
    expect(Pr.memoryOf(state).comments?.map((comment) => comment.id)).toEqual(["C2", "D1"])
    expect(told(Pr.memoryOf(state), state)).toEqual([])
  })

  test("the state kept in memory reads back whole after JSON; one missing a field does not", () => {
    const kept = JSON.parse(JSON.stringify(Pr.memoryOf(read([conversation("C1", "reviewer-c", "a remark")]))))
    expect(Schema.decodeUnknownSync(Pr.PrState)(kept)).toEqual(kept)
    const { comments: _, ...older } = kept
    expect(Schema.is(Pr.PrState)(older)).toBe(true)
    for (const field of ["requestedAt", "checks", "reviews", "queueLeft", "merge"]) {
      const { [field]: _gone, ...broken } = kept
      expect([field, Schema.is(Pr.PrState)(broken)]).toEqual([field, false])
    }
    const refs = [ref("acme/uploader#87"), ref("acme/demo#1"), ref("acme/demo#2")]
    for (const pr of statesOf(batch, refs).values())
      if (pr !== null) expect(Schema.is(Pr.PrState)(JSON.parse(JSON.stringify(Pr.memoryOf(pr))))).toBe(true)
  })

  test("the state kept in memory holds no comment text", () => {
    const state = read([conversation("C1", "reviewer-c", "a remark")])
    expect(Pr.memoryOf(state).comments).toMatchObject([{ id: "C1", text: "", url: "" }])
    expect(told(Pr.memoryOf(read([])), state)).toHaveLength(1)
  })

  test("a comment older than every one the last read held slid into the window (one was deleted): not told", () => {
    const window = read([conversation("C2", "reviewer-c", "kept", "2026-11-05T12:30:00Z")])
    const slid = read([
      conversation("C1", "reviewer-c", "older", "2026-11-05T12:00:00Z"),
      conversation("C3", "reviewer-c", "new", "2026-11-05T12:40:00Z")
    ])
    expect(told(window, slid)).toEqual([
      'action: reviewer-c commented: "new" https://github.com/acme/uploader/pull/87#issuecomment-C3'
    ])
  })
})

describe("its word, and the pr-status block", () => {
  test("the word the director sees, and its tone", () => {
    expect(Pr.word(queued)).toEqual({ word: "in merge queue, position 2", tone: "plain" })
    expect(Pr.word(red)).toEqual({ word: "CI red: tests", tone: "stuck" })
    expect(Pr.word(base)).toEqual({ word: "review requested", tone: "plain" })
    expect(Pr.word(approved)).toEqual({ word: "approved, CI running", tone: "plain" })
    expect(Pr.word(green)).toEqual({ word: "approved", tone: "plain" })
    expect(Pr.word(merged)).toEqual({ word: "merged", tone: "plain" })
    expect(Pr.word(at(green, { merge: "conflict" }))).toEqual({ word: "merge conflict", tone: "stuck" })
  })

  test("the block the Board accepts", () => {
    const data = Pr.status(queued, { changed: ["queued, position 2"], quiet: null, at: "2026-11-05T12:46:00Z" })
    expect(data).toMatchObject({
      pr: "acme/uploader#87",
      word: "in merge queue, position 2",
      state: "open",
      head: "b3e4bd8",
      checks: { state: "success", failing: [] },
      review: { decision: "approved", requested: ["reviewer-b"], unresolved: 0 },
      queue: { state: "QUEUED", position: 2, since: "2026-11-05T12:45:00Z" },
      merge: "clean"
    })
    const schema = Owner.definitions.find((d) => d.name === "pr-status" && d.version === 2)?.schema ?? {}
    expect(checkValue(schema, data)).toBeNull()
    expect(checkValue(schema, { ...data, word: "x".repeat(41) })).toContain("word")
    expect(checkValue(schema, { ...data, review: { ...data.review, unresolved: "NaN" } })).toContain("unresolved")
    expect(checkValue(schema, { ...data, queue: { ...data.queue, position: "Infinity" } })).toContain("queue")
  })

  test("an old pr-status@2 keeps its badge fields on read; current badges use the facts", () => {
    const saved: Owner.PrStatus = {
      pr: "acme/demo#12",
      url: "https://github.com/acme/demo/pull/12",
      title: "Update demo",
      word: "CI running",
      tone: "plain",
      state: "open",
      head: "abcd012",
      checks: { state: "failure", failing: ["test"] },
      review: { decision: "approved", requested: [], unresolved: 0 },
      queue: null,
      merge: "clean",
      quiet: null,
      changed: [],
      at: "2026-11-05T12:46:00Z"
    }
    const read = Owner.statusOf({ blocks: [{ schema: "pr-status", version: 2, data: saved }] })
    expect(read).toEqual(Option.some(saved))
    expect(Option.map(read, (status) => Pr.badgeOf(status, status.review))).toEqual(
      Option.some({ word: "CI red: test", tone: "stuck" })
    )
  })

  test("PR status rejects non-finite numeric fields", () => {
    const data = Pr.status(queued, { changed: [], quiet: null, at: "2026-11-05T12:46:00Z" })
    const isStatus = Schema.is(Owner.PrStatus)
    expect(isStatus({ ...data, review: { ...data.review, unresolved: Number.NaN } })).toBe(false)
    expect(isStatus({ ...data, queue: { ...data.queue, position: Number.POSITIVE_INFINITY } })).toBe(false)
  })

  test("the PR thread's root writes pr-status@2", () => {
    const text = Pr.rootText(queued, Pr.status(queued, { changed: [], quiet: null, at: "2026-11-05T12:46:00Z" }))
    expect(text.split("\n")[0]).toBe("acme/uploader#87: Keep the recipes in order")
    expect(text).toContain("```json#pr-status@2")
  })

  test("a PR thread root's status is read at pr-status@2 only", () => {
    const data = Pr.status(queued, { changed: [], quiet: null, at: "2026-11-05T12:46:00Z" })
    const read = (version: number) => Owner.statusOf({ blocks: [{ schema: "pr-status", version, data }] })
    expect([1, 2, 3].map((version) => Option.isSome(read(version)))).toEqual([false, true, false])
  })
})

describe("who is told", () => {
  const people = { worker: Option.some("uploader-fix"), lead: Option.some("uploader-lead") }
  test("the worker holding the task: claimed", () => {
    expect(Pr.toldFor({ ...people, state: "claimed" }, false)).toEqual(["uploader-fix"])
  })
  test("otherwise the lead: no worker, a later task, a held task", () => {
    expect(Pr.toldFor({ worker: Option.none(), lead: Option.some("uploader-lead"), state: "blocked" }, false)).toEqual([
      "uploader-lead"
    ])
    expect(Pr.toldFor({ ...people, state: "blocked" }, false)).toEqual(["uploader-lead"])
    expect(Pr.toldFor({ ...people, state: "ready" }, false)).toEqual(["uploader-lead"])
  })
  test("everyone: the worker holding it and the lead", () => {
    expect(Pr.toldFor({ ...people, state: "claimed" }, true)).toEqual(["uploader-fix", "uploader-lead"])
  })
  test("news (CI green, an approval) names the worker holding the task, which may wait on it; else no one", () => {
    expect(Pr.newsFor({ ...people, state: "claimed" })).toEqual(["uploader-fix"])
    expect(Pr.newsFor({ ...people, state: "blocked" })).toEqual([])
    expect(Pr.newsFor({ ...people, state: "ready" })).toEqual([])
    expect(Pr.newsFor({ worker: Option.none(), lead: Option.some("uploader-lead"), state: "blocked" })).toEqual([])
  })
  test("the line on the task: the mentions, the PR, the change", () => {
    expect(
      Pr.taskLine("local:user:dev", ["uploader-lead"], Pr.short(ref("acme/uploader#87")), "approved by reviewer-c")
    ).toBe("@[local:user:dev+uploader-lead] uploader#87: approved by reviewer-c")
  })
  test("a merge on a task with several PRs says what is left", () => {
    const chart = at(base, {
      key: "acme/pages#412",
      requestedAt: { "reviewer-b": "2026-11-05T11:00:00Z" },
      lastActivityAt: "2026-11-05T11:00:00Z"
    })
    const read = (pr: Pr.PrState) => ({ ref: ref(pr.key), state: Option.some(pr) })
    expect(Pr.left([read(merged), read(chart)], "2026-11-05T13:16:00Z")).toBe(
      "1 of 2 left: pages#412, review requested 2h ago"
    )
    expect(Pr.left([read(merged)], "2026-11-05T13:16:00Z")).toBeUndefined()
    // A PR named on the task that the follower has not read yet is still left.
    expect(Pr.left([read(merged), { ref: ref("acme/console#9"), state: Option.none() }], "2026-11-05T13:16:00Z")).toBe(
      "1 of 2 left: console#9, not read yet"
    )
  })
})

describe("quiet", () => {
  // #87: review requested from reviewer-b on Tuesday 2026-11-03 10:30Z, then nothing until Thursday's review.
  const requestedAt = "2026-11-03T10:30:00Z"
  test("a requested review with no activity: overdue after 1 working day", () => {
    expect(Pr.quiet(base)).toEqual({ what: "review", on: ["reviewer-b"], since: requestedAt })
    expect(Pr.overdue(requestedAt, "2026-11-04T10:20:00Z", israel)).toBe(false)
    expect(Pr.overdue(requestedAt, "2026-11-04T10:40:00Z", israel)).toBe(true)
  })

  test("Friday and Saturday in Israel are not working days", () => {
    // Thursday 2026-11-05 15:00 Israel (13:00Z): one working day later is Sunday 15:00 Israel.
    const thursday = "2026-11-05T13:00:00Z"
    expect(Pr.overdue(thursday, "2026-11-07T20:00:00Z", israel)).toBe(false)
    expect(Pr.overdue(thursday, "2026-11-08T12:59:00Z", israel)).toBe(false)
    expect(Pr.overdue(thursday, "2026-11-08T13:01:00Z", israel)).toBe(true)
    expect(Pr.workingMillis("2026-11-05T13:00:00Z", "2026-11-08T13:00:00Z", israel)).toBe(24 * 3_600_000)
  })

  test("the working week follows the Board's time zone and weekend", () => {
    // Thursday 22:00Z to Friday 02:00Z: already Friday in Israel, still Thursday evening in New York.
    expect(Pr.workingMillis("2026-11-05T22:00:00Z", "2026-11-06T02:00:00Z", israel)).toBe(0)
    expect(Pr.workingMillis("2026-11-05T22:00:00Z", "2026-11-06T02:00:00Z", newYork)).toBe(4 * 3_600_000)
    // Quiet since Thursday 23:00Z: Friday 01:00 in Israel, its weekend; Thursday 18:00 in New York, 6 working hours
    // left. A day of working time ends Sunday 22:00Z in Israel, Friday 23:00Z in New York.
    const late = "2026-11-05T23:00:00Z"
    expect(Pr.overdue(late, "2026-11-08T22:30:00Z", israel)).toBe(true)
    expect(Pr.overdue(late, "2026-11-06T22:30:00Z", newYork)).toBe(false)
    expect(Pr.overdue(late, "2026-11-06T23:01:00Z", newYork)).toBe(true)
  })

  test("a working Sunday uses the actual number of hours across a daylight saving change", () => {
    const week: Week = { ...newYork, weekend: ["Fri", "Sat"] }
    const hour = 3_600_000
    expect(Pr.workingMillis("2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z", week)).toBe(23 * hour)
    expect(Pr.workingMillis("2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z", week)).toBe(25 * hour)
  })

  test("approved and green but not merged waits on whoever holds the task; changes requested waits on the author", () => {
    expect(Pr.quiet(green)).toMatchObject({ what: "merge", on: [] })
    const changes = at(green, { decision: "changes_requested", requested: [], lastActivityAt: "2026-11-05T12:10:00Z" })
    expect(Pr.quiet(changes)).toMatchObject({
      what: "changes",
      on: ["acme-bot"]
    })
  })

  test("not quiet: CI running or red, in the queue, a draft, merged", () => {
    expect(Pr.quiet(red)).toBeNull()
    expect(Pr.quiet(at(pushed, { requested: [] }))).toBeNull()
    expect(Pr.quiet(queued)).toBeNull()
    expect(Pr.quiet(at(base, { state: "draft" }))).toBeNull()
    expect(Pr.quiet(merged)).toBeNull()
  })
})

describe("which task a PR is on", () => {
  test("a PR moved from one task's label to another's is one move", () => {
    const before = { "acme/uploader#300": ["2655"], "acme/pages#412": ["2655"] }
    const after = Pr.owners([
      { id: "2655", labels: { pr: "acme/uploader#300" } },
      { id: "2701", labels: { pr: "acme/pages#412" } }
    ])
    expect(Pr.moves(before, [...after.values()])).toEqual([{ ref: ref("acme/pages#412"), from: "2655", to: "2701" }])
  })
})

test("a trimmed footer alone identifies an agent review", () => {
  expect(Schema.decodeSync(Pr.AgentReply)(Pr.reviewBody("").trim())).toEqual({ body: "", agent: true })
})
