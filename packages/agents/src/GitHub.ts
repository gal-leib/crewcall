import { Pr } from "@orchestration/core"
import { Array, Cause, Context, Effect, Layer, Option, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { type Ran, run, type RunOptions, runWithError } from "./Run.ts"

export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHubError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect())
}) {}

const failed = (label: string, result: Ran) =>
  new GitHubError({ message: `gh ${label} (${result.code}): ${result.err.trim().slice(-300)}` })

// GitHub's answer for a missing ref (422) and a missing repo (404), which gh prints as it fails.
const decodeMissing = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ status: Schema.Literals(["404", "422"]) }))
)
const decodeGraphQL = Schema.decodeUnknownOption(Schema.fromJsonString(Pr.BatchAnswer))
export const Commit = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)).pipe(Schema.brand("ReviewCommit"))
export const ReviewText = Schema.String.check(Schema.isPattern(/\S/))
export const ReviewComments = Schema.NonEmptyArray(
  Schema.Struct({
    path: Schema.NonEmptyString,
    line: Schema.Int.check(Schema.isGreaterThan(0)),
    side: Schema.Literal("RIGHT"),
    body: ReviewText
  })
)
const revision = Schema.Struct({ sha: Commit })
const decodeRevision = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ head: revision, base: revision, state: Schema.Literal("open") }))
)
const decodeFiles = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Array(
        Schema.Struct({
          filename: Schema.String,
          patch: Schema.OptionFromOptionalKey(Schema.String)
        })
      )
    )
  )
)
const decodeReview = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      html_url: Schema.NonEmptyString,
      state: Schema.Literal("COMMENTED"),
      commit_id: Commit
    })
  )
)

/** Only lines actually supplied by GitHub count, even if a hunk was truncated. */
const containsRightLine = (patch: string, target: number) => {
  let line = 0
  let remaining = 0
  for (const row of patch.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(row)
    if (header) {
      line = Number(header[1])
      remaining = Number(header[2] ?? 1)
    } else if (remaining > 0 && (row.startsWith(" ") || row.startsWith("+"))) {
      if (line === target) return true
      line++
      remaining--
    }
  }
  return false
}

const decodeComment = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ html_url: Schema.NonEmptyString }))
)
const PrState = Schema.Literals(["OPEN", "MERGED", "CLOSED"])

const StackEntry = Schema.Struct({
  position: Schema.Finite,
  pullRequest: Schema.Struct({ number: Schema.Finite, state: PrState })
})

export const Pull = Schema.Struct({
  state: PrState,
  headRefOid: Schema.String,
  baseRefName: Schema.String,
  mergeCommit: Schema.OptionFromNullOr(Schema.Struct({ oid: Schema.String })),
  stack: Schema.OptionFromNullOr(
    Schema.Struct({ number: Schema.Finite, entries: Schema.Struct({ nodes: Schema.Array(StackEntry) }) })
  ),
  stackEntry: Schema.OptionFromNullOr(Schema.Struct({ position: Schema.Finite }))
})
export type Pull = typeof Pull.Type

/** A stack merge also lands each unmerged PR below its target. */
export const Merge = Schema.TaggedUnion({ Plain: {}, Stacked: {} })
export type Merge = typeof Merge.Type

const PullAnswer = Schema.fromJsonString(
  Schema.Struct({ data: Schema.Struct({ repository: Schema.Struct({ pullRequest: Pull }) }) })
)
const decodePull = Schema.decodeUnknownEffect(PullAnswer)

const pullQuery = `query($owner: String!, $repo: String!, $n: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $n) {
      state headRefOid baseRefName mergeCommit { oid }
      stack { number entries(first: 50) { nodes { position pullRequest { number state } } } }
      stackEntry { position }
    }
  }
}`

const Blob = Schema.Struct({ text: Schema.OptionFromNullOr(Schema.String) })
const File = Schema.Struct({ object: Schema.OptionFromNullOr(Blob) })
const DefaultBranch = Schema.Struct({
  name: Schema.String,
  target: Schema.Struct({ file: Schema.OptionFromNullOr(File) })
})
const Repository = Schema.Struct({ defaultBranchRef: Schema.OptionFromNullOr(DefaultBranch) })
const Answer = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({ repository: Schema.OptionFromNullOr(Repository) }),
    errors: Schema.Array(
      Schema.Struct({
        type: Schema.OptionFromOptionalKey(Schema.String),
        path: Schema.Array(Schema.Union([Schema.String, Schema.Finite])).pipe(
          Schema.withDecodingDefaultKey(Effect.succeed([]))
        )
      })
    ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])))
  })
)
const decodeAnswer = Schema.decodeUnknownOption(Answer)
type Answer = typeof Answer.Type

/** GitHub's error for a missing file. Any other error leaves the answer unknown. */
const fileNotFound = (error: Answer["errors"][number]) =>
  Option.contains(error.type, "NOT_FOUND") && Option.contains(Array.last(error.path), "file")

const fileQuery =
  "query($owner: String!, $name: String!, $path: String!) { repository(owner: $owner, name: $name) { " +
  "defaultBranchRef { name target { ... on Commit { file(path: $path) { object { ... on Blob { text } } } } } } } }"

const graphQL = (query: string, vars: Record<string, string>) => [
  "api",
  "graphql",
  "-f",
  `query=${query}`,
  ...Object.entries(vars).flatMap(([key, value]) => ["-f", `${key}=${value}`])
]

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const gh = (args: ReadonlyArray<string>, options: RunOptions = { limit: "2 minutes" }) =>
    run(spawner, "gh", args, options)
  const request = (args: ReadonlyArray<string>, options?: RunOptions) =>
    gh(args, options).pipe(
      Effect.mapError(
        (cause) =>
          new GitHubError({
            message: `gh ${args.slice(0, 3).join(" ")}: ${String(cause)}`
          })
      )
    )
  const ok = (args: ReadonlyArray<string>, options?: RunOptions) =>
    request(args, options).pipe(
      Effect.flatMap((result) =>
        result.code === 0 ? Effect.succeed(result.out) : Effect.fail(failed(args.slice(0, 3).join(" "), result))
      )
    )
  const json = <A>(
    args: ReadonlyArray<string>,
    decode: (out: string) => Effect.Effect<A, Schema.SchemaError>,
    options?: RunOptions
  ) =>
    Effect.flatMap(ok(args, options), (out) =>
      Effect.mapError(
        decode(out),
        (error) =>
          new GitHubError({
            message: `gh ${args.slice(0, 3).join(" ")}: ${error.message.replace(/\s+/g, " ")}`
          })
      )
    )
  const must = (args: ReadonlyArray<string>, opts?: { cwd: string }) =>
    runWithError(
      spawner,
      "gh",
      args,
      { limit: "2 minutes", checkExit: true, ...opts },
      ({ message, cause }) => new GitHubError({ message, cause })
    )

  return {
    /** The login the token acts as, used to recognize the agents' own GitHub activity. */
    login: ok(["api", "user", "--jq", ".login"]).pipe(Effect.map((out) => out.trim())),
    /** The batched PR response, including partial data when an alias fails. */
    pulls: (refs: ReadonlyArray<Pr.Ref>, now: string) =>
      request(["api", "graphql", "-f", `query=${Pr.query(refs)}`]).pipe(
        Effect.flatMap((result) => {
          const answer = decodeGraphQL(result.out)
          if (Option.isSome(answer) && Option.exists(answer.value.data, (data) => Object.keys(data).length > 0))
            return Effect.succeed(Pr.batchOf(answer.value, refs, now))
          return Effect.fail(failed("api graphql", result))
        })
      ),
    /** The branch and file contents, including an absent file. */
    fileOnDefault: Effect.fnUntraced(function* (owner: string, repo: string, path: string) {
      const cannot = (why: string) => new GitHubError({ message: `cannot read ${path} of ${owner}/${repo}: ${why}` })
      const args = graphQL(fileQuery, { owner, name: repo, path })
      const ran = yield* gh(args, { limit: "30 seconds" }).pipe(
        Effect.mapError((cause) =>
          cannot(Cause.isTimeoutError(cause) ? "gh took over 30 seconds; try again" : `${cause.message}; try again`)
        )
      )
      // gh exits 1 on a missing file, with the data beside the error.
      const answer = Option.filter(decodeAnswer(ran.out), ({ errors }) => errors.every(fileNotFound))
      const branch = Option.flatMap(answer, ({ data }) =>
        Option.flatMap(data.repository, (found) => found.defaultBranchRef)
      )
      if (Option.isSome(branch)) {
        const { name, target } = branch.value
        return {
          branch: name,
          text: Option.flatMap(target.file, (file) => Option.flatMap(file.object, (blob) => blob.text))
        }
      }
      const stderr = ran.err.trim().slice(-300)
      return yield* cannot(
        `${stderr || `gh exited ${ran.code}`} (a repo that does not exist, or that the Board app's gh login cannot read)`
      )
    }),
    /** The decision inputs for land, including the current stack and PR head. */
    pull: Effect.fnUntraced(function* (ref: Pr.Ref) {
      // -F sends an Int, which only the number is: a repo may be named in digits.
      const args = [...graphQL(pullQuery, { owner: ref.owner, repo: ref.repo }), "-F", `n=${ref.number}`]
      const out = yield* ok(args)
      const answer = yield* decodePull(out).pipe(
        Effect.mapError((cause) => new GitHubError({ message: `GitHub's answer on ${ref.key}`, cause }))
      )
      return answer.data.repository.pullRequest
    }),
    /** Run the selected merge in GitHub, with a head check for a plain merge. */
    merge: (repo: string, number: number, head: string, how: Merge, cwd: string) =>
      Merge.match(how, {
        Plain: () => must(["pr", "merge", String(number), "-R", repo, "--merge", "--match-head-commit", head]),
        // A PR number, since GitHub numbers stacks with its PRs and issues.
        Stacked: () => must(["stack", "merge", String(number), "--yes", "--merge"], { cwd })
      }).pipe(Effect.asVoid),
    review: Effect.fn("GitHub.review")(function* (
      ref: Pr.Ref,
      commit: typeof Commit.Type,
      comments: typeof ReviewComments.Type,
      summary: Option.Option<string>
    ) {
      const endpoint = `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`
      const reject = (message: string) => new GitHubError({ message })
      const api = ["api", "--hostname", "github.com"]
      const read = json([...api, endpoint], decodeRevision).pipe(
        Effect.filterOrFail(
          ({ head }) => head.sha === commit,
          ({ head }) => reject(`Expected head ${commit}, found ${head.sha}`)
        )
      )
      const before = yield* read
      const pages = yield* json([...api, `${endpoint}/files?per_page=100`, "--paginate", "--slurp"], decodeFiles)
      const files = new Map(pages.flat().map((file) => [file.filename, file.patch]))
      const invalid = comments.flatMap(({ path, line }, i) => {
        const patch = Option.flatten(Option.fromUndefinedOr(files.get(path)))
        return Option.exists(patch, (text) => containsRightLine(text, line)) ? [] : [`[${i}] ${path}:${line}`]
      })
      if (invalid.length) return yield* reject(`Cannot verify RIGHT lines in diff: ${invalid.join(", ")}`)
      const input = JSON.stringify({
        commit_id: commit,
        event: "COMMENT",
        body: Pr.reviewBody(Option.getOrElse(summary, () => "")),
        comments: comments.map((comment) => ({ ...comment, body: Pr.reviewBody(comment.body) }))
      })
      const after = yield* read
      if (before.base.sha !== after.base.sha) return yield* reject("PR base changed during review")
      // GitHub accepts historical commits. Pin the POST even after the last head check.
      const posted = yield* json([...api, "--method", "POST", `${endpoint}/reviews`, "--input", "-"], decodeReview, {
        limit: "2 minutes",
        input
      }).pipe(
        Effect.filterOrFail(
          (review) => review.commit_id === commit,
          () => reject("Unexpected review commit")
        ),
        Effect.mapError(
          (error) =>
            new GitHubError({
              message: `Review outcome uncertain. Check ${Pr.urlOf(ref)} before retrying. ${error.message}`
            })
        )
      )
      return posted.html_url
    }),
    /** Post a conversation reply or reply to an inline comment, returning its URL. */
    reply: (ref: Pr.Ref, body: string, inline: Option.Option<number>) => {
      const repo = `repos/${ref.owner}/${ref.repo}`
      const endpoint = Option.match(inline, {
        onNone: () => `${repo}/issues/${ref.number}/comments`,
        onSome: (id) => `${repo}/pulls/${ref.number}/comments/${id}/replies`
      })
      return json(["api", "--method", "POST", endpoint, "-f", `body=${body}`], decodeComment).pipe(
        Effect.map(({ html_url }) => html_url)
      )
    },
    /** The commit a tag or a short commit ID names, or none. */
    tagCommit: (owner: string, repo: string, tag: string) =>
      request(["api", `repos/${owner}/${repo}/commits/${encodeURIComponent(tag)}`, "--jq", ".sha"]).pipe(
        Effect.flatMap((result) => {
          if (result.code === 0) return Effect.succeedSome(result.out.trim())
          if (Option.isSome(decodeMissing(result.out))) return Effect.succeedNone
          return Effect.fail(failed("api commits", result))
        })
      )
  }
})

export class GitHub extends Context.Service<GitHub>()("@orchestration/agents/GitHub", { make }) {
  static readonly layer = Layer.effect(GitHub, GitHub.make)
}
