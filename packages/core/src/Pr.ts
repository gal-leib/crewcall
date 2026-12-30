/**
 * The PR follower's pure parts: which PRs a task names, a PR's state from one GraphQL answer, what
 * changed between two reads, the word the director sees and the `pr-status@2` block, who is told, when a PR is quiet, and
 * which task a PR is on. The watcher's follower (apps/cli) does the I/O around these.
 *
 * A task names its PRs with `pr=<owner>/<repo>#<n>[,…]` (and `pr.<n>=` past the 256 characters a label holds).
 * A task waiting on others' PRs names them with `after=<owner>/<repo>#<n>[,...]`: the follower follows them
 * only to tell the task when each merges or closes, and drops it from the label. A PR's state lives in a PR thread of
 * its own (channel `prs`), whose root holds the block and is edited in place. A comment reported on a task carries a
 * typed block.
 */
import { Array, DateTime, Effect, Option, Order, Schema, SchemaTransformation } from "effect"
import { actorOf, isClaimed, type Labels, mention, type TaskState } from "./Domain.ts"
import * as Owner from "./Owner.ts"
import { ago, dayMillis, type Week, weekdayOf } from "./Time.ts"

/** The profile the follower writes as. */
export const profile = "github"
/** The channel of the PR threads. */
export const channel = "prs"

// --- Labels ------------------------------------------------------------------

const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]+$/))
const PrNumber = Schema.Finite.check(Schema.isInt32(), Schema.isGreaterThan(0))
const refKey = (owner: string, repo: string, number: number) => `${owner}/${repo}#${number}`
export const Ref = Schema.Struct({ owner: Name, repo: Name, number: PrNumber, key: Schema.String }).check(
  Schema.makeFilter(({ owner, repo, number, key }) => key === refKey(owner, repo, number), {
    expected: "a PR key that matches its owner, repository, and number"
  })
)
export type Ref = typeof Ref.Type

/** A GitHub repo, `owner/repo`, in lowercase: GitHub takes a name in any case. */
export const Repo = Schema.TemplateLiteral([Name, "/", Name]).pipe(Schema.brand("Repo"))
export type Repo = typeof Repo.Type
export const repoOf = (ref: Ref): Repo => Repo.make(`${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}`)

const Decimal = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/))
const RefParts = Schema.TemplateLiteralParser([Name, "/", Name, "#", Decimal])
export const RefInput = Schema.Trim.pipe(
  Schema.decodeTo(RefParts),
  Schema.decodeTo(
    Ref,
    SchemaTransformation.transform({
      decode: ([owner, , repo, , digits]) => {
        const number = Number(digits)
        return { owner, repo, number, key: refKey(owner, repo, number) }
      },
      encode: ({ owner, repo, number }): typeof RefParts.Type => [owner, "/", repo, "#", String(number)]
    })
  )
)
export const CommentRef = RefInput.check(
  Schema.makeFilter(({ owner, repo }) => ![".", ".."].some((part) => [owner, repo].includes(part)), {
    expected: "owner/repo#n"
  })
)
export const readRef = Schema.decodeUnknownOption(RefInput)
export const parseRef = (text: string): Ref | undefined => Option.getOrUndefined(readRef(text))

/** The PR's page on GitHub. */
export const urlOf = (ref: Ref): string => `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`

export const short = (ref: Ref): string => `${ref.repo}#${ref.number}`

const LabelGroup = Schema.Literals(["pr", "after", "jira"])
type LabelGroup = typeof LabelGroup.Type
const numberedLabel = Schema.decodeUnknownOption(
  Schema.TemplateLiteralParser([LabelGroup, ".", Schema.String.check(Schema.isPattern(/^\d+$/))])
)
const labelIndex = (key: LabelGroup, label: string) =>
  label === key
    ? Option.some(-1)
    : Option.map(
        Option.filter(numberedLabel(label), ([group]) => group === key),
        ([, , index]) => Number(index)
      )

/** The entries of a label and its numbered ones (`pr`, `pr.<n>`), in order. */
export const listed = (labels: Labels, key: LabelGroup) =>
  Object.entries(labels)
    .flatMap(([label, value]) => Option.toArray(Option.map(labelIndex(key, label), (index) => ({ index, value }))))
    .sort((a, b) => a.index - b.index)
    .flatMap(({ value }) => value.split(","))
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")

/**
 * The PRs a task names, each once, the PRs it waits on (`after=`, apart: a PR may be one task's and others'
 * wait), and the entries that name none.
 */
export const refsOf = (
  labels: Labels
): {
  readonly prs: ReadonlyArray<Ref>
  readonly after: ReadonlyArray<Ref>
  readonly invalid: ReadonlyArray<string>
} => {
  const invalid: Array<string> = []
  const refs = (key: LabelGroup) => {
    const found = new Map<string, Ref>()
    for (const entry of listed(labels, key)) {
      const parsed = readRef(entry)
      if (Option.isNone(parsed)) invalid.push(entry)
      else if (!found.has(parsed.value.key)) found.set(parsed.value.key, parsed.value)
    }
    return [...found.values()]
  }
  const prs = refs("pr")
  const after = refs("after")
  return { prs, after, invalid }
}

// --- GitHub's answer -----------------------------------------------------------

const fragment = `fragment Pr on PullRequest {
  number url title state isDraft merged mergedAt closedAt createdAt updatedAt
  author { login }
  baseRefName headRefOid
  reviewDecision mergeStateStatus mergeable
  mergeCommit { oid }
  mergeQueueEntry { position state enqueuedAt }
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } ... on Bot { login } } } }
  comments(last: 20) { nodes { id author { __typename login } createdAt url body } }
  reviews(last: 30) { totalCount nodes { author { login } state submittedAt } }
  newest: reviews(last: 10) { nodes { id author { __typename login } state submittedAt url body comments(first: 20) { nodes { id author { __typename login } url path body } } } }
  reviewThreads(first: 100) { nodes { isResolved } }
  commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { state contexts(first: 100) { totalCount nodes { __typename ... on CheckRun { name status conclusion startedAt checkSuite { id conclusion workflowRun { workflow { name } } } } ... on StatusContext { context state createdAt } } } } } } }
  timelineItems(last: 30, itemTypes: [REVIEW_REQUESTED_EVENT, PULL_REQUEST_REVIEW, PULL_REQUEST_COMMIT, READY_FOR_REVIEW_EVENT, HEAD_REF_FORCE_PUSHED_EVENT, ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT, MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT]) {
    nodes { __typename
      ... on ReviewRequestedEvent { createdAt requestedReviewer { __typename ... on User { login } ... on Team { slug } ... on Bot { login } } }
      ... on PullRequestReview { submittedAt state author { login } }
      ... on PullRequestCommit { commit { committedDate oid } }
      ... on ReadyForReviewEvent { createdAt }
      ... on HeadRefForcePushedEvent { createdAt }
      ... on AddedToMergeQueueEvent { createdAt }
      ... on RemovedFromMergeQueueEvent { createdAt reason }
      ... on MergedEvent { createdAt }
      ... on ClosedEvent { createdAt }
      ... on ReopenedEvent { createdAt }
    }
  }
}`

/**
 * One GraphQL query for several PRs (4 points for 20, the newest reviews' comments the most), each under the alias
 * `p<i>`.
 */
export const query = (refs: ReadonlyArray<Ref>): string =>
  [
    fragment,
    "query {",
    ...refs.map(
      (ref, i) =>
        `  p${i}: repository(owner: ${JSON.stringify(ref.owner)}, name: ${JSON.stringify(ref.repo)}) { pullRequest(number: ${ref.number}) { ...Pr } }`
    ),
    "}"
  ].join("\n")

export type PrStateWord = typeof Owner.PrState.Type
export type ChecksState = typeof Owner.ChecksState.Type
export type Decision = typeof Owner.Decision.Type
export type Merge = typeof Owner.Merge.Type

export const Review = Schema.Struct({ by: Schema.String, state: Schema.String, at: Schema.String })
export type Review = typeof Review.Type

const agentFooter = "\n\nPosted by an Orchestration agent."
export const reviewBody = (body: string) => body + agentFooter

export const AgentReply = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Struct({ body: Schema.String, agent: Schema.Boolean }),
    SchemaTransformation.transform({
      decode: (body) => {
        const text = body.trimEnd().replaceAll("\r\n", "\n")
        if (text === agentFooter.trim()) return { body: "", agent: true }
        if (!text.endsWith(agentFooter)) return { body: text, agent: false }
        return { body: text.slice(0, -agentFooter.length).trimEnd(), agent: true }
      },
      encode: ({ body, agent }) => (agent ? reviewBody(body.trimEnd()) : body)
    })
  )
)
const decodeAgentReply = Schema.decodeSync(AgentReply)
export const agentReply = (body: string): string => Schema.encodeSync(AgentReply)({ body, agent: true })

/** A comment on a PR: in its conversation, a review's own text, or inline on a file. */
export const Comment = Schema.Struct({
  /** GitHub's node ID: unique across the three kinds. */
  id: Schema.String,
  agent: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  by: Schema.String,
  /** A bot (CI, previews, coverage) wrote it. */
  bot: Schema.Boolean,
  /**
   * When it was posted: a review's text and inline comments, when the review was submitted (an inline comment's own
   * time is when it was drafted).
   */
  at: Schema.String,
  /** The review it is part of; null in the conversation. */
  review: Schema.NullOr(Schema.String),
  url: Schema.String,
  /** The file an inline comment is on. */
  path: Schema.NullOr(Schema.String),
  /** The comment on one line, at most 200 characters. */
  text: Schema.String
})
export type Comment = typeof Comment.Type

/**
 * A PR as one read of GitHub found it. The follower keeps it (`memoryOf`) and decodes it with this on load, so a kept
 * read missing a field a later `diff`, `settle` or `word` reads is refused there and never reaches them.
 */
export const PrState = Schema.Struct({
  key: Schema.String,
  url: Schema.String,
  title: Schema.String,
  author: Schema.String,
  state: Owner.PrState,
  base: Schema.String,
  head: Schema.String,
  mergeCommit: Schema.NullOr(Schema.String),
  mergedAt: Schema.NullOr(Schema.String),
  checks: Schema.Struct({
    state: Owner.ChecksState,
    failing: Schema.Array(Schema.String),
    total: Schema.Finite
  }),
  decision: Owner.Decision,
  /** Who a review is requested from now: logins, and team slugs. */
  requested: Schema.Array(Schema.String),
  /** When each reviewer was last requested, from the timeline. */
  requestedAt: Schema.Record(Schema.String, Schema.String),
  /** Every review so far (an inline comment, and a reply to one, is a review too), and the newest ten. */
  reviews: Schema.Struct({ count: Schema.Finite, recent: Schema.Array(Review) }),
  unresolved: Schema.Finite,
  /**
   * The newest conversation comments, and the text and inline comments of the newest reviews. Absent in a state kept
   * from before comments were read: the next read takes them as already seen.
   */
  comments: Schema.optionalKey(Schema.Array(Comment)),
  queue: Schema.NullOr(Schema.Struct({ state: Schema.String, position: Schema.Finite, since: Schema.String })),
  /** The newest time it left a merge queue, and why. */
  queueLeft: Schema.NullOr(Schema.Struct({ at: Schema.String, reason: Schema.String })),
  merge: Owner.Merge,
  /** The newest thing anyone did on it: a push, a review, a request, the queue, a merge. */
  lastActivityAt: Schema.String
})
export type PrState = typeof PrState.Type

const Text = Schema.optional(Schema.NullOr(Schema.String))
const nodes = <S extends Schema.Constraint>(node: S) =>
  Schema.Struct({ nodes: Schema.NullOr(Schema.Array(Schema.NullOr(node))) })
const items = <A>(connection: { readonly nodes: ReadonlyArray<A | null> | null } | null | undefined) =>
  (connection?.nodes ?? []).filter((item) => item !== null)

const Author = Schema.Struct({ login: Text, __typename: Text })
const Reviewer = Schema.Struct({ login: Text, slug: Text })
const Request = Schema.Struct({ requestedReviewer: Schema.NullOr(Reviewer) })
const reviewer = (who: typeof Reviewer.Type | null | undefined) => who?.login ?? who?.slug ?? null
const QueueEntry = Schema.Struct({ state: Schema.String, position: Schema.Int, enqueuedAt: Schema.String })
const WorkflowRun = Schema.Struct({ workflow: Schema.NullOr(Schema.Struct({ name: Schema.String })) })
const Suite = Schema.Struct({
  id: Text,
  conclusion: Text,
  workflowRun: Schema.optional(Schema.NullOr(WorkflowRun))
})
const CheckContext = Schema.Struct({
  __typename: Schema.String,
  checkSuite: Schema.optional(Schema.NullOr(Suite)),
  name: Text,
  context: Text,
  conclusion: Text,
  state: Text,
  startedAt: Text,
  createdAt: Text
})
const Rollup = Schema.Struct({
  state: Schema.String,
  contexts: nodes(CheckContext).mapFields((fields) => ({ ...fields, totalCount: Schema.Int }))
})
const Commit = Schema.Struct({ oid: Text, statusCheckRollup: Schema.optional(Schema.NullOr(Rollup)) })
const By = Schema.optional(Schema.NullOr(Author))
const CommentNode = Schema.Struct({ id: Text, author: By, url: Text, path: Text, body: Text, createdAt: Text })
const RecentReview = Schema.Struct({ author: By, state: Schema.String, submittedAt: Text })
const ReviewNode = Schema.Struct({
  ...CommentNode.fields,
  ...RecentReview.fields,
  comments: Schema.optional(Schema.NullOr(nodes(CommentNode)))
})
const TimelineNode = Schema.Struct({
  __typename: Schema.String,
  createdAt: Text,
  submittedAt: Text,
  reason: Text,
  requestedReviewer: Schema.optional(Schema.NullOr(Reviewer)),
  commit: Schema.optional(Schema.NullOr(Schema.Struct({ committedDate: Schema.String })))
})

const PullNode = Schema.Struct({
  state: Schema.String,
  title: Schema.String,
  url: Schema.String,
  baseRefName: Schema.String,
  headRefOid: Schema.NonEmptyString,
  isDraft: Schema.Boolean,
  merged: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  author: Schema.NullOr(Author),
  mergedAt: Text,
  closedAt: Text,
  reviewDecision: Schema.NullOr(Schema.String),
  mergeStateStatus: Schema.String,
  mergeable: Schema.String,
  mergeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
  mergeQueueEntry: Schema.NullOr(QueueEntry),
  commits: nodes(Schema.Struct({ commit: Commit })),
  timelineItems: nodes(TimelineNode),
  reviewRequests: Schema.NullOr(nodes(Request)),
  reviewThreads: nodes(Schema.Struct({ isResolved: Schema.Boolean })),
  reviews: Schema.NullOr(nodes(RecentReview).mapFields((fields) => ({ ...fields, totalCount: Schema.Int }))),
  comments: Schema.optional(Schema.NullOr(nodes(CommentNode))),
  newest: Schema.optional(Schema.NullOr(nodes(ReviewNode)))
})
const GraphError = Schema.Struct({
  message: Schema.String,
  type: Schema.optional(Schema.String),
  path: Schema.optional(Schema.Array(Schema.Union([Schema.String, Schema.Int])))
})
const Alias = Schema.OptionFromUndefinedOr(Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(PullNode) }))).pipe(
  Schema.catchDecoding(() => Effect.succeedSome(Option.none()))
)

export const BatchAnswer = Schema.Struct({
  data: Schema.OptionFromOptionalNullOr(Schema.Record(Schema.TemplateLiteral(["p", Schema.Finite]), Alias)),
  errors: Schema.optionalKey(Schema.Array(GraphError))
})
export type BatchAnswer = typeof BatchAnswer.Type

// A cancelled run is no failure: it was stopped, most often by a newer run for the same head.
const failed = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "ERROR"])
const finishedChecks = new Set([...failed, "SUCCESS", "NEUTRAL", "SKIPPED", "CANCELLED", "STALE"])
const waitingChecks = new Set(["", "PENDING", "EXPECTED"])

/**
 * How long after a head's first check its checks may all pass before they count as green: a fast check (of the PR's
 * title, say) can pass before the head's CI workflows have registered at all, some seconds after it. A status's time is
 * when it was set, so a head with statuses only can wait out the grace after its CI is done.
 */
export const ciGrace = 2 * 60_000

/**
 * The checks on the head as they stand: of each check (a workflow's job, or a status), its newest run only, since a
 * job run again keeps its old result. A workflow run cancelled with a newer run of its workflow on the head that was
 * not (superseded) counts not at all: its summing-up job's failure would be the newest of its name until the new run's
 * own starts, often many minutes on. Use GitHub's rollup when the page omits checks or workflow names are unavailable.
 * Read at `now`, checks that all passed within
 * `ciGrace` of the head's first one are still pending: more may be on their way.
 */
const checksOf = (
  rollup: typeof Rollup.Type | null | undefined,
  now: string | undefined,
  workflowUnreadable: boolean
): PrState["checks"] => {
  if (rollup == null) return { state: "none", failing: [], total: 0 }
  const contexts = items(rollup.contexts)
  const workflowOf = (node: typeof CheckContext.Type) => node.checkSuite?.workflowRun?.workflow?.name ?? ""
  // Each workflow run (check suite) on the head: its workflow, whether it was cancelled, and its first check's start
  // ("~", after every time, while none has started: a run still queued is the newest).
  const suites = new Map<string, { readonly workflow: string; readonly cancelled: boolean; first: string }>()
  for (const node of contexts) {
    const suite = node.checkSuite
    const id = suite?.id
    const at = node.startedAt ?? "~"
    if (id == null) continue
    const found = suites.get(id)
    if (found === undefined)
      suites.set(id, { workflow: workflowOf(node), cancelled: suite?.conclusion === "CANCELLED", first: at })
    else if (at < found.first) found.first = at
  }
  // Of each workflow, the newest start of a run not cancelled: a cancelled run that started before it is superseded.
  const kept = new Map<string, string>()
  for (const run of suites.values())
    if (!run.cancelled && run.first > (kept.get(run.workflow) ?? "")) kept.set(run.workflow, run.first)
  const superseded = new Set(
    [...suites]
      .filter(([, run]) => run.cancelled && run.workflow !== "" && (kept.get(run.workflow) ?? "") >= run.first)
      .map(([id]) => id)
  )
  const newest = new Map<string, { readonly name: string; readonly at: string; readonly result: string }>()
  for (const node of contexts) {
    if (superseded.has(node.checkSuite?.id ?? "")) continue
    const name = node.name ?? node.context ?? "?"
    const workflow = workflowOf(node)
    const at = node.startedAt ?? node.createdAt ?? ""
    const key = `${workflow}\n${name}`
    if (at >= (newest.get(key)?.at ?? "")) newest.set(key, { name, at, result: node.conclusion ?? node.state ?? "" })
  }
  const checks = [...newest.values()]
  const failing = [...new Set(checks.filter((check) => failed.has(check.result)).map((check) => check.name))]
  const pending = checks.some(({ result }) => waitingChecks.has(result))
  const unknown = checks.some(({ result }) => !waitingChecks.has(result) && !finishedChecks.has(result))
  const unread = Math.max(0, rollup.contexts.totalCount - contexts.length)
  const github = rollup.state
  // The rollup can show red for a superseded cancelled run.
  const state =
    unread > 0 || workflowUnreadable || unknown
      ? github === "SUCCESS"
        ? "success"
        : github === "FAILURE" || github === "ERROR"
          ? "failure"
          : "pending"
      : failing.length > 0
        ? "failure"
        : pending
          ? "pending"
          : "success"
  const total = workflowUnreadable ? rollup.contexts.totalCount : checks.length + unread
  const first = checks
    .map((check) => check.at)
    .filter((at) => at !== "")
    .sort()[0]
  const inGrace = first !== undefined && now !== undefined && Date.parse(now) < Date.parse(first) + ciGrace
  if (state === "success" && inGrace) return { state: "pending", failing: [], total }
  return { state, failing, total }
}

const mergeOf = (status: string, mergeable: string): Merge => {
  if (mergeable === "CONFLICTING" || status === "DIRTY") return "conflict"
  // GitHub has not worked out yet whether it conflicts: whatever the status says, it says nothing of a conflict.
  if (mergeable !== "MERGEABLE") return "unknown"
  if (status === "BEHIND") return "behind"
  if (status === "BLOCKED") return "blocked"
  if (status === "CLEAN" || status === "HAS_HOOKS" || status === "UNSTABLE") return "clean"
  return "unknown"
}

const decisionOf = (value: string | null): Decision =>
  value === "APPROVED"
    ? "approved"
    : value === "CHANGES_REQUESTED"
      ? "changes_requested"
      : value === "REVIEW_REQUIRED"
        ? "review_required"
        : "none"

// Cut by code points, so an emoji is never split.
const excerpt = (body: string): string => {
  const line = Array.fromIterable(
    body
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  )
  return line.length > 200 ? `${line.slice(0, 197).join("")}...` : line.join("")
}

const commentOf = (
  node: typeof CommentNode.Type,
  author: typeof Author.Type | null | undefined,
  at: string | null | undefined,
  review: string | null
): Comment => {
  const body = node.body ?? ""
  const { agent } = decodeAgentReply(body)
  return {
    id: node.id ?? "",
    agent,
    by: author?.login ?? "",
    bot: author?.__typename === "Bot",
    at: at ?? "",
    review,
    url: node.url ?? "",
    path: node.path ?? null,
    text: excerpt(body)
  }
}

// The conversation's comments, then each of the newest ten submitted reviews' text (a verdict's is told by its own
// line) and inline comments: a review followed by ten more before the next read is not told. A pending review is a
// draft, the viewer's own: the director's, before they submit it.
const commentsOf = (pr: typeof PullNode.Type): ReadonlyArray<Comment> => [
  ...items(pr.comments).map((node) => commentOf(node, node.author, node.createdAt, null)),
  ...items(pr.newest)
    .filter((review) => review.state !== "PENDING")
    .flatMap((review) => {
      const of = (node: typeof CommentNode.Type) =>
        commentOf(node, node.author ?? review.author, review.submittedAt, review.id ?? null)
      return [...(review.state === "COMMENTED" ? [of(review)] : []), ...items(review.comments).map(of)]
    })
    .filter((comment) => comment.text !== "")
]

/**
 * The state as the follower keeps it: of the comments, only what `newComments` reads of the last read, without their
 * text: the newest conversation comments, and one comment of each review.
 */
export const memoryOf = (pr: PrState): PrState => {
  if (pr.comments === undefined) return pr
  const newest = newestIn(pr.comments, false)
  const reviews = new Set<string>()
  const comments = pr.comments.filter((comment) => {
    if (comment.review === null) return comment.at === newest
    if (reviews.has(comment.review)) return false
    reviews.add(comment.review)
    return true
  })
  return { ...pr, comments: comments.map((comment) => ({ ...comment, text: "", url: "" })) }
}

// The newest time among the conversation's comments, or the reviews'.
const newestIn = (comments: ReadonlyArray<Comment>, inReview: boolean): string =>
  comments
    .filter((comment) => (comment.review !== null) === inReview)
    .map((comment) => comment.at)
    .sort()
    .at(-1) ?? ""

const latest = (times: ReadonlyArray<string | null | undefined>): string =>
  times
    .filter((time): time is string => time != null)
    .sort()
    .at(-1) ?? ""

const lifeOf = (pr: typeof PullNode.Type): PrStateWord => {
  if (pr.state === "MERGED" || pr.merged) return "merged"
  if (pr.state === "CLOSED" || (pr.state !== "OPEN" && pr.closedAt != null)) return "closed"
  return pr.isDraft ? "draft" : "open"
}

const commentError = ({ path }: typeof GraphError.Type) =>
  path?.[1] === "pullRequest" && (path[2] === "comments" || path[2] === "newest")
const workflowError = ({ path }: typeof GraphError.Type) =>
  path?.[1] === "pullRequest" && path[2] === "commits" && path.includes("workflowRun")

const optionalError = (error: typeof GraphError.Type) => {
  const { path } = error
  return (
    commentError(error) ||
    workflowError(error) ||
    (path?.[1] === "pullRequest" &&
      (path[2] === "reviewRequests" || (path[2] === "timelineItems" && path.includes("requestedReviewer"))))
  )
}

const stateOf = (
  ref: Ref,
  pr: typeof PullNode.Type,
  errors: ReadonlyArray<typeof GraphError.Type>,
  now?: string
): PrState => {
  const timeline = items(pr.timelineItems)
  const requestedAt: Record<string, string> = {}
  let queueLeft: PrState["queueLeft"] = null
  const times: Array<string | null | undefined> = [pr.createdAt]
  for (const item of timeline) {
    const when = item.createdAt ?? item.submittedAt ?? item.commit?.committedDate
    times.push(when)
    if (item.__typename === "ReviewRequestedEvent") {
      const who = reviewer(item.requestedReviewer)
      if (who !== null && when !== undefined) requestedAt[who] = when
    }
    if (item.__typename === "RemovedFromMergeQueueEvent" && when !== undefined)
      queueLeft = { at: when, reason: (item.reason ?? "removed").toLowerCase() }
  }
  const commit = items(pr.commits)[0]?.commit
  // A last commit that is not the head (GitHub still syncing a push): its checks are not the head's.
  const stale = commit?.oid != null && commit.oid !== pr.headRefOid
  const entry = pr.mergeQueueEntry
  // Count updates the limited timeline may not include.
  for (const node of items(pr.reviews)) times.push(node.submittedAt)
  times.push(pr.mergedAt, pr.closedAt, pr.updatedAt, entry?.enqueuedAt)
  return {
    key: ref.key,
    url: pr.url,
    title: pr.title,
    author: pr.author?.login ?? "",
    state: lifeOf(pr),
    base: pr.baseRefName,
    head: pr.headRefOid,
    mergeCommit: pr.mergeCommit?.oid ?? null,
    mergedAt: pr.mergedAt ?? null,
    checks: stale
      ? { state: "pending", failing: [], total: 0 }
      : checksOf(commit?.statusCheckRollup, now, errors.some(workflowError)),
    decision: decisionOf(pr.reviewDecision),
    requested: items(pr.reviewRequests)
      .map((node) => reviewer(node.requestedReviewer))
      .filter((who): who is string => who !== null),
    requestedAt,
    reviews: {
      count: pr.reviews?.totalCount ?? 0,
      recent: items(pr.reviews).map((node) => ({
        by: node.author?.login ?? "",
        state: node.state,
        at: node.submittedAt ?? ""
      }))
    },
    unresolved: items(pr.reviewThreads).filter((thread) => !thread.isResolved).length,
    ...(errors.some(commentError) ? {} : { comments: commentsOf(pr) }),
    queue: entry === null ? null : { state: entry.state, position: entry.position, since: entry.enqueuedAt },
    queueLeft,
    merge: mergeOf(pr.mergeStateStatus, pr.mergeable),
    lastActivityAt: latest(times)
  }
}

export const PullRead = Schema.TaggedUnion({
  Read: { state: PrState },
  Missing: {},
  Unreadable: { errors: Schema.Array(GraphError) }
})
export type PullRead = typeof PullRead.Type

export const batchOf = (answer: BatchAnswer, refs: ReadonlyArray<Ref>, now?: string) => {
  const errors = answer.errors ?? []
  const data = Option.getOrUndefined(answer.data)
  const unscoped = errors.filter(({ path }) => !path?.length)
  const reads = refs.map((ref, index) => {
    const key: `p${number}` = `p${index}`
    const alias = data?.[key] ?? Option.none()
    const reported = errors.filter(({ path }) => path?.[0] === key)
    if (Option.isSome(alias)) {
      const pr = alias.value?.pullRequest
      if (pr != null && reported.every(optionalError))
        return { ref, result: PullRead.cases.Read.make({ state: stateOf(ref, pr, reported, now) }) }
      if (
        pr == null &&
        unscoped.length === 0 &&
        reported.every(({ path, type }) => type === "NOT_FOUND" && (path?.length ?? 0) <= 2)
      )
        return { ref, result: PullRead.cases.Missing.make({}) }
    }
    return { ref, result: PullRead.cases.Unreadable.make({ errors: [...reported, ...unscoped] }) }
  })
  return { reads, errors }
}

// --- What changed --------------------------------------------------------------

export interface Change {
  /**
   * `action`: a line on the task that mentions whoever holds it, who then owes a move (after an approval, the merge).
   * `news`: good news on the task (CI green) that mentions only the worker holding it (`newsFor`). `progress`: only in
   * the first post of its PR thread, among the last changes.
   */
  readonly kind: "action" | "news" | "progress"
  readonly line: string
  /** `everyone`: the worker and the lead. `lasting`: the holder, or a completed task's lead, who must act on it. */
  readonly to: "holder" | "everyone" | "lasting"
  /** What its line on a task says, as data. */
  readonly event: Option.Option<Owner.PrLine | Owner.PrMerged>
}

const action = (line: string, to: Change["to"] = "holder", event: Change["event"] = Option.none()): Change => ({
  kind: "action",
  line,
  to,
  event
})
const news = (line: string): Change => ({ ...action(line), kind: "news" })
const progress = (line: string): Change => ({ ...action(line), kind: "progress" })
/** A commit as a line names it: its first 7 characters. */
export const sha = (oid: string | null) => (oid ?? "").slice(0, 7)
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`
const queueWords = new Map([
  ["AWAITING_CHECKS", "awaiting checks"],
  ["LOCKED", "locked"],
  ["MERGEABLE", "mergeable"],
  ["UNMERGEABLE", "unmergeable"]
])
const queueWord = ({ state, position }: NonNullable<Owner.PrStatus["queue"]>) => {
  const detail = queueWords.get(state)
  return `in merge queue, position ${position}${detail === undefined ? "" : ` (${detail})`}`
}

/** How a merged or closed PR ended, in the line that tells it. */
export const ended = (pr: PrState): string =>
  pr.state === "merged" ? `merged into ${pr.base} as ${sha(pr.mergeCommit)}` : "closed without merging"

// The reviews in `after` that `before` had not seen (of the newest read).
const freshReviews = (before: PrState, after: PrState): ReadonlyArray<Review> => {
  const fresh = Math.max(0, Math.min(after.reviews.count - before.reviews.count, after.reviews.recent.length))
  return after.reviews.recent.slice(after.reviews.recent.length - fresh)
}

// The fresh verdicts, by anyone but `self`, one line per reviewer and verdict. A review with only comments is no
// line: its comments are told (`newComments`).
const newReviews = (fresh: ReadonlyArray<Review>, self: string): Array<Change> => {
  const lines = new Map<string, Change>()
  for (const { by, state } of fresh) {
    if (by === self) continue
    const line =
      state === "APPROVED"
        ? action(`approved by ${by}`, "lasting")
        : state === "CHANGES_REQUESTED"
          ? action(`changes requested by ${by}`, "lasting")
          : state === "DISMISSED"
            ? progress(`review by ${by} dismissed`)
            : undefined
    if (line !== undefined) lines.set(line.line, line)
  }
  return [...lines.values()]
}

// Break up Board actor mentions in quoted comments before posting them.
const quoted = (comment: Comment) =>
  `${comment.path === null ? "" : `on ${comment.path}: `}"${comment.text.replace(/\+(?=[^\s+\]]*\])/g, "+ ")}" ${comment.url}`

/**
 * One line per author for comments newer than the newest `before` held, in
 * the conversation and in the reviews apart: what came into a read window because a newer one was deleted is older,
 * and a review's comments past the 20 read are of a review `before` had seen. A bot's conversation comments (a
 * preview link, a coverage report) wake no one: they go to the PR thread only.
 */
const newComments = (
  before: ReadonlyArray<Comment>,
  after: ReadonlyArray<Comment>,
  pr: string,
  self: string
): Array<Change> => {
  const seen = new Set(before.map((comment) => comment.id))
  const reviews = new Set(before.map((comment) => comment.review))
  const newest = { conversation: newestIn(before, false), review: newestIn(before, true) }
  const isNew = (comment: Comment) => {
    if (seen.has(comment.id) || (comment.review !== null && reviews.has(comment.review))) return false
    const since = comment.review === null ? newest.conversation : newest.review
    // Two posted in the same second: the one not seen is new.
    return comment.at >= since
  }
  const groups = new Map<string, Array.NonEmptyArray<Comment>>()
  for (const comment of after) {
    if (!isNew(comment) || (comment.by === self && comment.agent)) continue
    const group = groups.get(comment.by)
    if (group === undefined) groups.set(comment.by, [comment])
    else group.push(comment)
  }
  return [...groups].map(([by, comments]) => {
    const [only] = comments
    const line =
      comments.length === 1
        ? `${by} commented${only.path === null ? ":" : ""} ${quoted(only)}`
        : [
            `${by} commented (${plural(comments.length, "comment")}):`,
            ...comments.slice(0, 5).map((comment) => `- ${quoted(comment)}`),
            ...(comments.length > 5 ? [`- and ${comments.length - 5} more`] : [])
          ].join("\n")
    if (comments.every((comment) => comment.bot && comment.review === null)) return progress(line)
    const latest = Array.max(
      comments,
      Order.mapInput(Order.String, (comment: Comment) => comment.at)
    )
    const event = Option.map(
      Option.all({ url: Schema.decodeOption(Schema.NonEmptyString)(latest.url), at: DateTime.make(latest.at) }),
      ({ url, at }) => Owner.PrLine.cases.Commented.make({ by, url, count: comments.length, pr, at })
    )
    return action(line, "lasting", event)
  })
}

/**
 * A read settled against the one before it: while GitHub has not worked out mergeability (`unknown`, for a while after
 * each push to the base), an open PR on the same head and base keeps the merge state read before. So a conflict, or
 * behind, read again after it is not news, and its root does not flip in between.
 */
export const settle = (before: PrState | undefined, after: PrState): PrState =>
  before !== undefined &&
  after.merge === "unknown" &&
  (after.state === "open" || after.state === "draft") &&
  before.head === after.head &&
  before.base === after.base
    ? { ...after, merge: before.merge }
    : after

/**
 * What changed between two reads of a PR, in the order to tell it. `before` undefined is the first read: one
 * progress line. `self` is the account the agents' token acts as: its verdicts are no news.
 * `green`, the head last read green: green again on it (a job re-run) is no news. A red again is (a worker re-ran it).
 */
export const diff = (
  before: PrState | undefined,
  after: PrState,
  self: string,
  green?: string
): ReadonlyArray<Change> => {
  if (before === undefined) return [progress(`following: ${word(after).word}`)]
  const changes: Array<Change> = []
  if (before.state !== after.state) {
    if (after.state === "merged")
      return [action(ended(after), "everyone", Option.some(Owner.PrMerged.make({ pr: after.key })))]
    if (after.state === "closed") return [action(ended(after), "everyone")]
    if (before.state === "closed" || before.state === "merged") changes.push(action("reopened", "everyone"))
    else if (after.state === "draft") changes.push(progress("converted to draft"))
    else changes.push(progress("ready for review"))
  }
  const headMoved = before.head !== after.head
  if (headMoved) changes.push(progress(`head ${sha(after.head)}`))
  const checks = after.checks
  const again = !headMoved && checks.state === "success" && after.head === green
  if ((headMoved || before.checks.state !== checks.state) && !again) {
    if (checks.state === "failure")
      changes.push(
        action(
          `CI red at ${sha(after.head)}${checks.failing.length > 0 ? `: ${checks.failing.slice(0, 3).join(", ")}` : ""}`,
          "lasting"
        )
      )
    else if (checks.state === "success") changes.push(news(`CI green at ${sha(after.head)}`))
    else if (checks.state === "pending") changes.push(progress(`CI running at ${sha(after.head)}`))
  }
  const fresh = freshReviews(before, after)
  changes.push(...newReviews(fresh, self))
  // A state kept from before comments were read has none: what this read finds is taken as seen.
  const comments = after.comments ?? []
  changes.push(...newComments(before.comments ?? comments, comments, after.key, self))
  // A verdict the last reviews read do not hold (many replies by the agents' own account came after it) is still
  // told: the decision changed and no reviewer's line said so.
  const verdict =
    after.decision === "approved" ? "APPROVED" : after.decision === "changes_requested" ? "CHANGES_REQUESTED" : ""
  // (A verdict among the new reviews read was told by its line, or was the agents' own.)
  if (after.decision !== before.decision && !fresh.some((review) => review.state === verdict)) {
    if (after.decision === "approved") changes.push(action("approved", "lasting"))
    if (after.decision === "changes_requested") changes.push(action("changes requested", "lasting"))
  }
  for (const who of after.requested)
    if (!before.requested.includes(who) || before.requestedAt[who] !== after.requestedAt[who])
      changes.push(progress(`review requested from ${who}`))
  // A conflict or behind is news once per head and base, and again on a reopened PR (`settle` keeps it through the
  // `unknown` reads between). Behind is read only where the base requires an up-to-date branch, yet nothing waits on
  // it before the merge (where "Update branch" is one click): it wakes no one.
  const moved = headMoved || before.base !== after.base || before.state === "closed" || before.state === "merged"
  if (after.merge === "conflict" && (moved || before.merge !== "conflict"))
    changes.push(action(`merge conflict with ${after.base}`, "lasting"))
  if (after.merge === "behind" && (moved || before.merge !== "behind"))
    changes.push(progress(`branch is behind ${after.base}`))
  if (
    after.queue !== null &&
    (before.queue === null ||
      before.queue.position !== after.queue.position ||
      before.queue.state !== after.queue.state)
  )
    changes.push(progress(queueWord(after.queue)))
  // Out of the queue other than by merging: seen leaving, or a newer removal (it joined and left between reads).
  const leftAgain = after.queueLeft !== null && after.queueLeft.at !== before.queueLeft?.at
  if (after.queue === null && after.state !== "merged" && (before.queue !== null || leftAgain))
    changes.push(action(`removed from the merge queue: ${after.queueLeft?.reason ?? "no reason given"}`, "lasting"))
  return changes
}

// --- What the director sees -------------------------------------------------------------

export const badgeOf = (
  pr: Pick<Owner.PrStatus, "state" | "merge" | "queue" | "checks">,
  review: Pick<Owner.PrStatus["review"], "decision" | "requested">
): { readonly word: string; readonly tone: Owner.Tone } => {
  if (pr.state === "merged" || pr.state === "closed" || pr.state === "draft") return { word: pr.state, tone: "plain" }
  if (pr.merge === "conflict") return { word: "merge conflict", tone: "stuck" }
  if (pr.queue !== null) return { word: queueWord(pr.queue).slice(0, 40), tone: "plain" }
  if (pr.checks.state === "failure")
    return {
      word: `CI red${pr.checks.failing.length > 0 ? `: ${pr.checks.failing.join(", ")}` : ""}`.slice(0, 40),
      tone: "stuck"
    }
  if (pr.checks.state === "pending")
    return { word: review.decision === "approved" ? "approved, CI running" : "CI running", tone: "plain" }
  if (review.decision === "changes_requested") return { word: "changes requested", tone: "plain" }
  if (review.decision === "approved") return { word: "approved", tone: "plain" }
  if (review.requested.length > 0) return { word: "review requested", tone: "plain" }
  return { word: "open", tone: "plain" }
}

export const word = (pr: PrState) => badgeOf(pr, { decision: pr.decision, requested: pr.requested })

/** The `pr-status@2` block for the PR thread's root. */
export const status = (
  pr: PrState,
  options: { readonly changed: ReadonlyArray<string>; readonly quiet: Owner.PrStatus["quiet"]; readonly at: string }
): Owner.PrStatus => {
  const checks = { state: pr.checks.state, failing: pr.checks.failing.slice(0, 5).map((name) => name.slice(0, 80)) }
  const review = { decision: pr.decision, requested: pr.requested.slice(0, 10), unresolved: pr.unresolved }
  return {
    pr: pr.key,
    url: pr.url,
    title: pr.title.slice(0, 200),
    // pr-status@2 retains word and tone for compatibility with readers of the registered block.
    ...badgeOf({ state: pr.state, merge: pr.merge, queue: pr.queue, checks }, review),
    state: pr.state,
    head: sha(pr.head),
    checks,
    review,
    queue: pr.queue,
    merge: pr.merge,
    quiet:
      options.quiet === null
        ? null
        : { since: options.quiet.since, on: options.quiet.on.slice(0, 10), what: options.quiet.what },
    changed: options.changed.slice(-4).map((line) => line.slice(0, 120)),
    at: options.at
  }
}

/** The PR thread's root: a title line the director and agents can read, then the block the app reads. */
export const rootText = (pr: PrState, data: Owner.PrStatus): string =>
  `${pr.key}: ${pr.title}\n${pr.url}\n\n${Owner.block(Owner.names.status, data, Owner.statusVersion)}`

// --- Who is told ---------------------------------------------------------------

/** A task as the follower tells about it: its worker and lead (from its labels), and its state. */
export interface Told {
  readonly worker: Option.Option<string>
  readonly lead: Option.Option<string>
  readonly state: TaskState
}

const holderOf = (task: Told): Option.Option<string> => Option.filter(task.worker, () => isClaimed(task))

/** Who an action is for: the worker holding the task, else the lead; or both. */
export const toldFor = (task: Told, everyone: boolean): ReadonlyArray<string> => {
  const holder = holderOf(task)
  const lead = Option.filter(task.lead, (lead) => (Option.isNone(holder) || everyone) && !Option.contains(holder, lead))
  return [...Option.toArray(holder), ...Option.toArray(lead)]
}

/** Whom a news line names: the worker holding the task, so good news wakes no lead. */
export const newsFor = (task: Told): ReadonlyArray<string> => Option.toArray(holderOf(task))

/** A line on the task: whom it is for (which wakes them), the PR, what happened. */
export const taskLine = (principal: string, told: ReadonlyArray<string>, subject: string, line: string) =>
  [...told.map((who) => mention(actorOf(principal, who))), `${subject}: ${line}`].join(" ")

/** On a task with several PRs, after one merges: what is still open, or undefined when nothing is. */
export const left = (
  reads: ReadonlyArray<{ readonly ref: Ref; readonly state: Option.Option<PrState> }>,
  now: string
) => {
  const open = reads.flatMap(({ ref, state }) =>
    Option.toArray(
      Option.map(
        Option.filter(state, (pr) => pr.state === "open" || pr.state === "draft"),
        (pr) => `${short(ref)}, ${word(pr).word} ${ago(pr.lastActivityAt, now)}`
      )
    )
  )
  const lines = [
    ...open,
    ...reads.filter(({ state }) => Option.isNone(state)).map(({ ref }) => `${short(ref)}, not read yet`)
  ]
  return lines.length === 0 ? undefined : `${lines.length} of ${reads.length} left: ${lines.join("; ")}`
}

// --- Quiet ---------------------------------------------------------------------

/** Working time in the Board's zone and week. Local day boundaries also cover 23- and 25-hour days. */
export const workingMillis = (from: string, to: string, { zone, weekend }: Week): number => {
  const start = Date.parse(from)
  const end = Date.parse(to)
  const timeZone = DateTime.zoneMakeNamedUnsafe(zone)
  let total = 0
  for (let at = start; at < end;) {
    const local = DateTime.makeZonedUnsafe(at, { timeZone })
    const tomorrow = DateTime.startOf(DateTime.add(local, { days: 1 }), "day")
    const next = Math.min(end, DateTime.toEpochMillis(tomorrow))
    if (!weekend.some((day) => day === weekdayOf(at, zone))) total += next - at
    at = next
  }
  return total
}

/**
 * What an open PR waits on someone else for, on whom, and since its last activity. Not quiet: merged, closed, a draft,
 * in a merge queue, or CI running or red (the holder's to watch).
 */
export const quiet = (pr: PrState): Owner.PrStatus["quiet"] => {
  if (pr.state !== "open" || pr.queue !== null) return null
  if (pr.checks.state === "pending" || pr.checks.state === "failure") return null
  const since = pr.lastActivityAt
  if (pr.decision === "approved") return { what: "merge", on: [], since }
  if (pr.requested.length > 0) return { what: "review", on: pr.requested, since }
  if (pr.decision === "changes_requested") return { what: "changes", on: [pr.author], since }
  return null
}

/** Whether a PR quiet since `since` has waited a working day of the Board's week. */
export const overdue = (since: string, now: string, week: Week): boolean => workingMillis(since, now, week) >= dayMillis

// --- Which task a PR is on -----------------------------------------------------

type PrOwners = { readonly ref: Ref; readonly tasks: ReadonlyArray<string> }

/** Each PR, and the tasks whose labels name it, in the order given. */
export const owners = (tasks: ReadonlyArray<{ readonly id: string; readonly labels: Labels }>) => {
  const found = new Map<string, PrOwners>()
  for (const task of tasks)
    for (const ref of refsOf(task.labels).prs)
      found.set(ref.key, { ref, tasks: [...(found.get(ref.key)?.tasks ?? []), task.id] })
  return found
}

/** PRs whose news now goes to another task. */
export const moves = (before: Readonly<Record<string, ReadonlyArray<string>>>, after: ReadonlyArray<PrOwners>) =>
  after.flatMap(({ ref, tasks }) =>
    Option.all({ from: Array.last(before[ref.key] ?? []), to: Array.last(tasks) }).pipe(
      Option.filter(({ from, to }) => from !== to),
      Option.map((move) => ({ ref, ...move })),
      Option.toArray
    )
  )

export const AfterEntry = Schema.TaggedUnion({ Pull: Ref.fields, Invalid: { key: Schema.String } })
type AfterEntry = typeof AfterEntry.Type

export const afterName = (entry: AfterEntry) =>
  AfterEntry.match(entry, {
    Pull: short,
    Invalid: ({ key }) => key
  })

/**
 * A task's `after=` once `done` (merged or closed) leaves it: the entries left (one not understood is kept for its
 * lead to fix), the label change that writes them back into `after` alone (`after.<n>` unset), and the labels after it.
 */
export const afterLeft = (
  labels: Labels,
  done: ReadonlyArray<Ref>
): {
  readonly left: ReadonlyArray<AfterEntry>
  readonly change: { readonly set?: Record<string, string>; readonly unset?: ReadonlyArray<string> }
  readonly labels: Labels
} => {
  const left = [...new Set(listed(labels, "after"))]
    .map((text): AfterEntry =>
      Option.match(readRef(text), {
        onNone: () => AfterEntry.cases.Invalid.make({ key: text }),
        onSome: (ref) => AfterEntry.cases.Pull.make(ref)
      })
    )
    .filter((entry) => !AfterEntry.guards.Pull(entry) || !done.some(({ key }) => key === entry.key))
  const unset = Object.keys(labels).filter(
    (label) => Option.isSome(labelIndex("after", label)) && (left.length === 0 || label !== "after")
  )
  const set = left.length === 0 ? undefined : { after: left.map(({ key }) => key).join(",") }
  const next = Object.fromEntries(Object.entries(labels).filter(([label]) => !unset.includes(label)))
  return {
    left,
    change: { ...(set === undefined ? {} : { set }), ...(unset.length === 0 ? {} : { unset }) },
    labels: { ...next, ...set }
  }
}

/** A label's value is 256 characters at most (the Board's rule). */
export const LABEL_MAX = 256

/**
 * The label change that adds `ref` to a task's `pr=`, once: to `pr` or its newest `pr.<n>`, or to the next `pr.<n>`
 * when that would pass a label's limit. None when the task names it already.
 */
export const prAdded = (labels: Labels, ref: Ref): { readonly set: Record<string, string> } | undefined => {
  if (refsOf(labels).prs.some((pr) => pr.key === ref.key)) return undefined
  const indexes = Object.keys(labels).flatMap((label) => Option.toArray(labelIndex("pr", label)))
  const name = (n: number) => (n === 0 ? "pr" : `pr.${n}`)
  if (indexes.length === 0) return { set: { pr: ref.key } }
  const newest = Math.max(0, ...indexes)
  const current = labels[name(newest)] ?? ""
  if (current === "") return { set: { [name(newest)]: ref.key } }
  return current.length + 1 + ref.key.length <= LABEL_MAX
    ? { set: { [name(newest)]: `${current},${ref.key}` } }
    : { set: { [name(newest + 1)]: ref.key } }
}
