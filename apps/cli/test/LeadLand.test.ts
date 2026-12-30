/**
 * `land` on sample tasks, with GitHub, git and the scripts stood in for (`Landing`): a stale accept, a head moved
 * past the review, a new head with the same files, a stacked PR, a deploy that failed after the merge, and tasks
 * with nothing to merge (a research or internal review).
 */
import { describe, expect, test } from "bun:test"
import { ReleaseClaim } from "@orchestration/agents/Claims"
import { GitHub, GitHubError } from "@orchestration/agents/GitHub"
import * as Land from "@orchestration/agents/Land"
import { Launches, Lease } from "@orchestration/agents/Launches"
import { LeadBoard } from "@orchestration/agents/LeadBoard"
import * as Lead from "@orchestration/agents/LeadSteps"
import { Action, Board, type Domain, Labels, Owner, Pr } from "@orchestration/core"
import { BoardId, Channel } from "@orchestration/core/Ids"
import { Effect, Layer, Option } from "effect"
import { blocked, message } from "../../../packages/core/test/fixtures.ts"
import { noCheckouts, principal, profile, reply, result, root } from "./LeadScenario.ts"
import { scenarioBoard } from "./ScenarioBoard.ts"

const id = BoardId.make("1")
const channel = Channel.make("proj")
const pr = "acme/orchestration#101"
const approved = "aaaaaaa"

const review = reply("3", profile, Owner.block("owner-review", { verdict: "Ready." }, 2))
const ownerSays = (n: string, action: Action.Action) =>
  reply(n, null, Action.format({ action, mention: `${principal}+${profile}` }))
const accepted = (n: string) => ownerSays(n, Action.Action.cases.Accept.make({ option: null, note: null }))

const open = (head: string, stack: Land.Pull["stack"] = Option.none(), at = 1): Land.Pull => ({
  state: "OPEN",
  headRefOid: head,
  baseRefName: "main",
  mergeCommit: Option.none(),
  stack,
  stackEntry: Option.isSome(stack) ? Option.some({ position: at }) : Option.none()
})
const merged = (commit: string): Land.Pull => ({
  ...open("x"),
  state: "MERGED",
  mergeCommit: Option.some({ oid: commit })
})
const stackOf = (number: number, entries: ReadonlyArray<readonly [number, Land.Pull["state"]]>): Land.Pull["stack"] =>
  Option.some({
    number,
    entries: {
      nodes: entries.map(([n, state], i) => ({ position: i + 1, pullRequest: { number: n, state } }))
    }
  })

const task = (labels: Record<string, string> = {}) =>
  root({
    labels: {
      wake: profile,
      ask: "owner",
      pr,
      reviewed: Labels.encodeReviewed({ [pr]: approved }),
      ...labels
    },
    task: blocked("review", "check the PR")
  })

interface World {
  readonly pulls: Map<number, Land.Pull>
  readonly sameFiles?: boolean
  readonly trial?: boolean
  readonly deploy?: Array<boolean>
  /** What GitHub answers a merge it refuses. */
  readonly refuses?: string
  /** What happens while the trial runs: a push, say. */
  readonly duringTrial?: () => void
}

/** The director's go for the task: their words, or their accept. */
const given = (words?: string) => Land.Go.cases.Given.make({ answer: Option.fromUndefinedOr(words) })

/** `land` on `initial` with these replies: what it answered, and what it did to the Board and to GitHub. */
const landing = async (
  initial: Domain.Message,
  replies: ReadonlyArray<Domain.Message>,
  world: World,
  { go = given(), seen }: { readonly go?: Land.Go; readonly seen?: string } = {}
) => {
  const board = scenarioBoard(profile, { threads: [{ message: initial, replies }] })
  board.taskEvents.set(initial.id, [])
  const writes: Array<string> = []
  const did: Array<string> = []
  const write = (op: string) => Effect.sync(() => void writes.push(op))
  const lead = Layer.mock(LeadBoard, {
    profile,
    label: () => write("label"),
    reply: (target, text) => Effect.as(write(`reply: ${text}`), message({ re: target, text })),
    unblock: () => write("unblock"),
    complete: (_, text) => write(`complete: ${text}`),
    assign: () => write("assign")
  })
  const stand = Layer.mock(Land.Landing, {
    repo: Effect.succeed(Pr.Repo.make("acme/orchestration")),
    pull: (ref) => Effect.sync(() => world.pulls.get(ref.number) ?? open(approved)),
    sameFiles: () => Effect.succeed(world.sameFiles ?? false),
    trial: (prs) =>
      Effect.sync(() => {
        did.push(`trial ${prs.join(" ")}`)
        world.duringTrial?.()
        return { ok: world.trial ?? true, out: "verdict: OK" }
      }),
    merge: (ref, _head, how: Land.Merge) =>
      Effect.gen(function* () {
        if (world.refuses !== undefined) return yield* new Lead.LeadError({ message: world.refuses })
        did.push(`merge #${ref.number} ${how._tag}`)
        // A stack merge takes along every open PR below it.
        const place = (n: number) => Option.flatMap(Option.fromUndefinedOr(world.pulls.get(n)), (one) => one.stackEntry)
        const at = Option.match(place(ref.number), { onNone: () => 0, onSome: ({ position }) => position })
        for (const n of world.pulls.keys())
          if (Option.exists(place(n), ({ position }) => position < at)) world.pulls.set(n, merged(`m${n}`))
        world.pulls.set(ref.number, merged(`m${ref.number}`))
      }),
    deploy: Effect.sync(() => {
      const ok = world.deploy?.shift() ?? true
      did.push(`deploy ${ok ? "ok" : "failed"}`)
      return { ok, out: ok ? "verdict: OK" : "verdict: board-app failed" }
    }),
    deployed: () => Effect.succeed(true)
  })
  const exit = await Effect.runPromiseExit(
    Land.land({
      task: id,
      go,
      seen: Option.map(Option.fromUndefinedOr(seen), (read) => BoardId.make(read))
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          board.layer,
          lead,
          stand,
          Layer.mock(Launches, {
            startLock: () => Effect.succeed(Lease.cases.Taken.make({})),
            record: () => Effect.succeedNone
          }),
          Layer.mock(ReleaseClaim, {}),
          noCheckouts
        )
      )
    )
  )
  return { said: result(exit), writes, did }
}

test("an accepted PR whose head is the one reviewed: trial, merge, deploy, then the task completes", async () => {
  const { said, did, writes } = await landing(task(), [review, accepted("4")], {
    pulls: new Map([[101, open(`${approved}123`)]])
  })
  expect(did).toEqual(["trial 101", "merge #101 Plain", "deploy ok"])
  expect(said).toContain("Merged and live: #101")
  expect(writes).toContain("complete: Merged and live: #101")
})

test("an accept of an earlier ask does not land a later one", async () => {
  const later = reply("5", profile, Owner.block("owner-review", { verdict: "Stage 2 ready." }, 2))
  const { said, did, writes } = await landing(task(), [review, accepted("4"), later], {
    pulls: new Map([[101, open(approved)]])
  })
  expect(said).toContain("they have not answered it yet")
  expect([did, writes]).toEqual([[], []])
})

test("an answer that is not an accept, or no answer, lands nothing", async () => {
  const back = ownerSays("4", Action.Action.cases.SendBack.make({ text: "Split it." }))
  for (const [replies, says] of [
    [[review, back], "not an accept"],
    [[review], "has not answered #1 in the app"]
  ] as const) {
    const { said, did } = await landing(task(), replies, { pulls: new Map([[101, open(approved)]]) })
    expect(said).toContain(says)
    expect(did).toEqual([])
  }
})

test("The director's word after their accept stops the landing before anything runs, until the lead says it read it", async () => {
  const note = ownerSays("5", Action.Action.cases.NoteFromOwner.make({ text: "Deploy after 6pm." }))
  const pulls = () => new Map([[101, open(approved)]])
  const { said, did } = await landing(task(), [review, accepted("4"), note], { pulls: pulls() })
  expect(said).toContain("The director wrote #5 on #1, newer than the go you are acting on")
  expect(said).toContain("--seen 5")
  expect(did).toEqual([])
  // Read and judged: the same go lands, as a rerun after a failed deploy does.
  const read = await landing(task(), [review, accepted("4"), note], { pulls: pulls() }, { seen: "5" })
  expect(read.did).toEqual(["trial 101", "merge #101 Plain", "deploy ok"])
})

test("an accept with words lands only once the lead says it read them", async () => {
  const words = ownerSays("4", Action.Action.cases.Accept.make({ option: null, note: "Tell support first." }))
  const pulls = () => new Map([[101, open(approved)]])
  const { said, did } = await landing(task(), [review, words], { pulls: pulls() })
  expect(said).toContain("The director wrote #4 on #1")
  expect(said).toContain("--seen 4")
  expect(did).toEqual([])
  const read = await landing(task(), [review, words], { pulls: pulls() }, { seen: "4" })
  expect(read.did).toEqual(["trial 101", "merge #101 Plain", "deploy ok"])
})

test("their go in a note, passed as their words, lands; without them it does not", async () => {
  const note = ownerSays("5", Action.Action.cases.NoteFromOwner.make({ text: "Ship it." }))
  const pulls = () => new Map([[101, open(approved)]])
  expect((await landing(task(), [review, note], { pulls: pulls() })).said).toContain("in a note, pass their words")
  const { did } = await landing(task(), [review, note], { pulls: pulls() }, { go: given("Ship it.") })
  expect(did).toEqual(["trial 101", "merge #101 Plain", "deploy ok"])
})

test("a task answered cannot complete stops before the merge, not after it", async () => {
  const { ask: _, ...labels } = task().labels
  const { said, did } = await landing({ ...task(), labels }, [review, accepted("4")], {
    pulls: new Map([[101, open(approved)]])
  })
  expect(said).toContain("is not labelled ask=owner")
  expect(did).toEqual([])
})

test("what GitHub says that land cannot merge as approved stops it: a push during the trial, a base, a stack place", async () => {
  const moving = new Map([[101, open(approved)]])
  const pushed = await landing(task(), [review, accepted("4")], {
    pulls: moving,
    duringTrial: () => moving.set(101, open("ccccccc"))
  })
  expect(pushed.said).toContain("#101's head moved to ccccccc during the trial: nothing was merged")
  expect(pushed.did).toEqual(["trial 101"])

  const based = await landing(task(), [review, accepted("4")], {
    pulls: new Map([[101, { ...open(approved), baseRefName: "feature-x" }]])
  })
  expect(based.said).toContain("merges into feature-x, not main")
  const placeless = await landing(task(), [review, accepted("4")], {
    pulls: new Map([[101, { ...open(approved, stackOf(7, [[101, "OPEN"]])), stackEntry: Option.none() }]])
  })
  expect(placeless.said).toContain("without its place there")
  const blank = await landing(task({ reviewed: `{"${pr}":""}` }), [review, accepted("4")], {
    pulls: new Map([[101, open(approved)]])
  })
  expect(blank.said).toContain("no reviewed head of #101")
  expect([based.did, placeless.did, blank.did]).toEqual([[], [], []])
})

test("a new head with the same files lands on the accept they gave; one with other files goes back to them", async () => {
  const pulls = () => new Map([[101, open("bbbbbbb999")]])
  const same = await landing(task(), [review, accepted("4")], { pulls: pulls(), sameFiles: true })
  expect(same.did).toEqual(["trial 101", "merge #101 Plain", "deploy ok"])
  const changed = await landing(task(), [review, accepted("4")], { pulls: pulls(), sameFiles: false })
  expect(changed.said).toContain(`moved past ${approved}, the head that was reviewed`)
  expect(changed.did).toEqual([])
})

test("a failed trial merges nothing", async () => {
  const { said, did } = await landing(task(), [review, accepted("4")], {
    pulls: new Map([[101, open(approved)]]),
    trial: false
  })
  expect(said).toContain("the trial merge failed, nothing was merged")
  expect(did).toEqual(["trial 101"])
})

test("a merge GitHub refuses after a clean trial says what to do, and deploys nothing", async () => {
  const { said, did, writes } = await landing(task(), [review, accepted("4")], {
    pulls: new Map([[101, open(approved)]]),
    refuses: "Pull request #101 is not mergeable"
  })
  expect(said).toContain("Pull request #101 is not mergeable\nThe trial merged #101 cleanly.")
  expect(said).toContain("merge main into its branch, push, and run land again")
  expect([did, writes]).toEqual([["trial 101"], []])
})

test("the merge landed and the deploy failed: the next run deploys again and merges nothing", async () => {
  const world = { pulls: new Map([[101, open(approved)]]), deploy: [false, true] }
  const first = await landing(task(), [review, accepted("4")], world)
  expect(first.said).toContain("#101 merged as m101. The deploy failed; run land again")
  expect(first.did).toEqual(["trial 101", "merge #101 Plain", "deploy failed"])
  expect(first.writes).toEqual([])
  const again = await landing(task(), [review, accepted("4")], world)
  expect(again.did).toEqual(["deploy ok"])
  expect(again.said).toContain("Merged and live: #101")
})

test("a stacked PR merges with gh stack merge, and only when what is below it lands too", async () => {
  const stack = stackOf(7, [
    [100, "OPEN"],
    [101, "OPEN"]
  ])
  const top = open(approved, stack, 2)
  const below = new Map([
    [100, open(approved, stack, 1)],
    [101, top]
  ])
  const alone = await landing(task(), [review, accepted("4")], { pulls: new Map([[101, top]]) })
  expect(alone.said).toContain("is in stack #7 above #100, which this task does not land")
  expect(alone.did).toEqual([])

  const both = `acme/orchestration#100,${pr}`
  const reviewed = Labels.encodeReviewed({ "acme/orchestration#100": approved, [pr]: approved })
  const { said, did } = await landing(task({ pr: both, reviewed }), [review, accepted("4")], { pulls: new Map(below) })
  expect(did).toEqual(["trial 100 101", "merge #101 Stacked", "deploy ok"])
  expect(said).toContain("Merged and live: #100, #101")
  // Named top first, and with a PR outside the stack: still one stack merge.
  const mixed = `${pr},acme/orchestration#90,acme/orchestration#100`
  const heads = Labels.encodeReviewed(Object.fromEntries(mixed.split(",").map((key) => [key, approved])))
  const turned = await landing(task({ pr: mixed, reviewed: heads }), [review, accepted("4")], { pulls: new Map(below) })
  expect(turned.did).toEqual(["trial 101 90 100", "merge #101 Stacked", "merge #90 Plain", "deploy ok"])

  const lower = new Map([
    [
      101,
      open(
        approved,
        stackOf(7, [
          [100, "MERGED"],
          [101, "OPEN"]
        ]),
        2
      )
    ]
  ])
  expect((await landing(task(), [review, accepted("4")], { pulls: lower })).did).toEqual([
    "trial 101",
    "merge #101 Stacked",
    "deploy ok"
  ])
})

test("a task with no PR (research, an internal review) or another repo's lands nothing", async () => {
  for (const [labels, says] of [
    [{ pr: "" }, "names no PR"],
    [{ pr: "acme/demo#9" }, "land does not land acme/demo"]
  ] as const) {
    const { said, did } = await landing(task(labels), [review, accepted("4")], { pulls: new Map() })
    expect(said).toContain(says)
    expect(did).toEqual([])
  }
})

test("The director's go at the terminal lands, from the newest ask", async () => {
  const { said, did } = await landing(
    task(),
    [review],
    { pulls: new Map([[101, open(approved)]]) },
    { go: given("merge it") }
  )
  expect(did).toEqual(["trial 101", "merge #101 Plain", "deploy ok"])
  expect(said).toContain("Merged and live:")
})

describe("on the director's standing go", () => {
  const submitted = () => root({ labels: { wake: profile, pr }, task: blocked("review", "check the PR") })
  const undo = "The old retry limit is back."
  const standing = (
    initial: Domain.Message,
    replies: ReadonlyArray<Domain.Message>,
    world: World,
    { reviewed = { [pr]: approved }, ...options }: { reviewed?: Record<string, string>; seen?: string } = {}
  ) => landing(initial, replies, world, { ...options, go: Land.Go.cases.Standing.make({ undoable: undo, reviewed }) })
  const pulls = (head = approved) => new Map([[101, open(head)]])

  test("a reviewed PR lands with no ask: what a revert does is on the task, then it completes", async () => {
    const { said, did, writes } = await standing(submitted(), [], { pulls: pulls() })
    expect(did).toEqual(["trial 101", "merge #101 Plain", "deploy ok"])
    expect(said).toContain("Merged and live: #101")
    expect(writes).toContain(`reply: Landed on the standing go, without a card. A revert: ${undo}`)
    expect(writes.at(-1)).toBe("complete: Merged and live: #101")
  })

  test("a post of the director's on the task stops it, until the lead says it read it", async () => {
    const note = ownerSays("5", Action.Action.cases.NoteFromOwner.make({ text: "Not this week." }))
    const { said, did, writes } = await standing(submitted(), [note], { pulls: pulls() })
    expect(said).toContain("The director wrote #5 on #1")
    expect([did, writes]).toEqual([[], []])
    const read = await standing(submitted(), [note], { pulls: pulls() }, { seen: "5" })
    expect(read.did).toEqual(["trial 101", "merge #101 Plain", "deploy ok"])
  })

  test("an ask open on the task stops it, also one opened during the trial", async () => {
    const { said, did, writes } = await standing(task(), [review], { pulls: pulls() })
    expect(said).toContain("waits on the director (ask=owner)")
    expect([did, writes]).toEqual([[], []])

    const labels: Record<string, string> = { wake: profile, pr }
    const asked = await standing({ ...submitted(), labels }, [], {
      pulls: pulls(),
      duringTrial: () => void (labels.ask = "owner")
    })
    expect(asked.said).toContain("waits on the director (ask=owner)")
    expect([asked.did, asked.writes]).toEqual([["trial 101"], []])
  })

  test("a head that moved after the review, or none named, stops it", async () => {
    const moved = await standing(submitted(), [], { pulls: pulls("bbbbbbb999") })
    expect(moved.said).toContain(`moved past ${approved}, the head that was reviewed`)
    const unnamed = await standing(submitted(), [], { pulls: pulls() }, { reviewed: {} })
    expect(unnamed.said).toContain("no reviewed head of #101")
    expect([moved.did, moved.writes, unnamed.did, unnamed.writes]).toEqual([[], [], [], []])
  })
})

test("a review put to the director records each PR's head on GitHub: a push after the follower's last read counts", async () => {
  const second = "acme/orchestration#102"
  const submitted = root({ labels: { wake: profile, pr: `${pr},${second}` }, task: blocked("review", "x") })
  const board = scenarioBoard(profile, { threads: [{ message: submitted, replies: [] }] })
  const lastRead: Owner.PrStatus = {
    pr,
    url: "https://github.com/acme/orchestration/pull/101",
    title: "The fix",
    word: "approved",
    tone: "plain",
    state: "open",
    head: approved,
    checks: { state: "success", failing: [] },
    review: { decision: "none", requested: [], unresolved: 0 },
    queue: null,
    merge: "clean",
    quiet: null,
    changed: [],
    at: "2026-12-01T12:00:00.000Z"
  }
  const labels: Array<unknown> = []
  const replies: Array<string> = []
  const ask = (pull: GitHub["Service"]["pull"]) =>
    Effect.runPromiseExit(
      Lead.ask({
        task: id,
        channel,
        data: { verdict: "Ready.", accept: { happens: "Merge it.", cost: "None." } }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ReleaseClaim, {}),
            Layer.mock(Launches, { startLock: () => Effect.succeed(Lease.cases.Taken.make({})) }),
            Layer.mock(Board, { ...board.service, prStatuses: () => Effect.succeed(new Map([[pr, lastRead]])) }),
            Layer.mock(GitHub, { pull }),
            Layer.mock(LeadBoard, {
              profile,
              reply: (target, text) => Effect.sync(() => (replies.push(text), message({ re: target, text }))),
              label: (_, change) => Effect.sync(() => void labels.push(change))
            })
          )
        )
      )
    )
  const pushed = open("b".repeat(40))
  const silent = await ask((ref) =>
    ref.number === 102
      ? Effect.fail(new GitHubError({ message: "gh api graphql did not run" }))
      : Effect.succeed(pushed)
  )
  expect(result(silent)).toContain(`cannot read ${second} from GitHub (gh api graphql did not run)`)
  expect([replies, labels]).toEqual([[], []])

  const said = await ask((ref) => Effect.succeed(ref.number === 102 ? open("c".repeat(40)) : pushed))
  const reviewed = Labels.encodeReviewed({ [pr]: "bbbbbbb", [second]: "ccccccc" })
  expect(result(said)).toContain(`reviewed=${reviewed}`)
  expect(labels).toEqual([{ set: { reviewed } }, { set: { ask: "owner" } }])
})
