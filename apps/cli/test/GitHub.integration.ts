/**
 * The `gh` service against a stand-in `gh` on PATH: what it makes of gh's answers when gh exits other than 0 (a
 * GraphQL answer with errors beside data; a tag that is not there, or a token refused).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { GitHub, GitHubError } from "@orchestration/agents/GitHub"
import * as Land from "@orchestration/agents/Land"
import { Pr } from "@orchestration/core"
import { Effect, Layer, Option, Schema } from "effect"
import recorded from "../../../packages/core/test/fixtures/pr-batch.json"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"

let dir: string
const path = process.env.PATH

beforeAll(() => {
  dir = repoTestDir("fake-gh-")
  Fs.writeFileSync(
    Path.join(dir, "gh"),
    `#!/bin/sh
case "$*" in
  "api graphql"*"-f owner=acme -f repo=orchestration -F n=2")
    echo '{"data":{"repository":{"pullRequest":{"state":"OPEN","headRefOid":"reviewed","baseRefName":"main","mergeCommit":null,"stack":null,"stackEntry":null}}}}'
    exit 0 ;;
  "api graphql"*"-f owner=acme -f repo=orchestration -F n=3")
    echo '{"data":{"repository":{"pullRequest":{"state":"OPEN","headRefOid":"reviewed","baseRefName":"main","mergeCommit":null,"stack":null,"stackEntry":null}}}}'
    echo 'gh: forbidden' >&2
    exit 1 ;;
  "api graphql"*"-f owner=acme -f repo=orchestration -F n=4")
    echo '{"data":{"repository":{"pullRequest":null}}}'
    exit 0 ;;
  "pr merge 2 -R acme/orchestration --merge --match-head-commit reviewed")
    echo 'head changed' >&2
    echo 'merge declined'
    exit 1 ;;
  "stack merge 2 --yes --merge") pwd > stacked-cwd; exit 0 ;;
  "api graphql"*offline*)
    echo '{"data":null,"errors":[{"message":"API unavailable"}]}'
    exit 0 ;;
  "api graphql"*)
    cat <<'GRAPHQL'
${JSON.stringify({ data: { p0: null, p1: recorded.data.p2 }, errors: [{ type: "NOT_FOUND", path: ["p0"], message: "Could not resolve to a Repository" }] })}
GRAPHQL
    echo 'gh: Could not resolve to a Repository' >&2
    exit 1 ;;
  *commits/missing*) echo '{"message":"No commit found for SHA: missing","status":"422"}'; echo 'gh: No commit found for SHA: missing (HTTP 422)' >&2; exit 1 ;;
  *commits/refused*) echo 'gh: Bad credentials (HTTP 401)' >&2; exit 1 ;;
  *commits/v1*) echo 'b0478ff'; exit 0 ;;
esac
exit 2
`,
    { mode: 0o755 }
  )
  process.env.PATH = `${dir}:${path}`
})
afterAll(() => {
  process.env.PATH = path
  Fs.rmSync(dir, { recursive: true, force: true })
})

const run = <A, E>(effect: Effect.Effect<A, E, GitHub>) =>
  effect.pipe(Effect.provide(GitHub.layer.pipe(Layer.provide(BunServices.layer))), Effect.runPromise)

describe("gh's answers", () => {
  test("a GraphQL answer with an error for one alias still gives the others' data", async () => {
    const missing = Pr.parseRef("acme/demo#1")
    const valid = Pr.parseRef("acme/demo#2")
    if (!missing || !valid) throw new Error("fixture PR did not parse")
    const answer = await run(GitHub.use((github) => github.pulls([missing, valid], "2026-11-06T00:00:00Z")))
    expect(answer.reads[0]?.result).toEqual(Pr.PullRead.cases.Missing.make({}))
    expect(answer.reads[1]?.result).toMatchObject({
      _tag: "Read",
      state: { state: "open", head: recorded.data.p2.pullRequest.headRefOid }
    })
    expect(answer.errors).toMatchObject([{ type: "NOT_FOUND", path: ["p0"] }])
  })

  test("a response without alias data fails the whole batch even if gh exits zero", async () => {
    const ref = Pr.parseRef("acme/offline#1")
    if (!ref) throw new Error("fixture PR did not parse")
    const error = await run(GitHub.use((github) => Effect.flip(github.pulls([ref], "2026-11-06T00:00:00Z"))))
    expect(error).toBeInstanceOf(GitHubError)
  })

  test("land reads the PR and preserves merge arguments, working directory and refusal", async () => {
    const repo = "acme/orchestration"
    const withLanding = <A>(effect: Effect.Effect<A, never, Land.Landing>) =>
      effect.pipe(
        Effect.provide(Land.layer(dir).pipe(Layer.provide(GitHub.layer), Layer.provide(BunServices.layer))),
        Effect.runPromise
      )
    const ref = Pr.parseRef(`${repo}#2`)
    if (!ref) throw new Error("fixture PR did not parse")
    const result = await withLanding(
      Land.Landing.use((landing) =>
        Effect.gen(function* () {
          const pull = yield* landing.pull(ref)
          const refusal = yield* Effect.flip(landing.merge(ref, pull.headRefOid, Land.Merge.cases.Plain.make({})))
          yield* landing.merge(ref, pull.headRefOid, Land.Merge.cases.Stacked.make({}))
          return { pull, refusal: refusal.message }
        })
      ).pipe(Effect.orDie)
    )
    expect(result.pull).toMatchObject({ state: "OPEN", headRefOid: "reviewed", stack: Option.none() })
    expect(result.refusal).toBe(
      "gh pr merge 2 -R acme/orchestration --merge --match-head-commit reviewed: head changed\nmerge declined"
    )
    expect(Fs.readFileSync(Path.join(dir, "stacked-cwd"), "utf8").trim()).toBe(dir)

    const refusalOf = (number: number) =>
      withLanding(
        Land.Landing.use((landing) => Effect.flip(landing.pull({ ...ref, number, key: `${repo}#${number}` }))).pipe(
          Effect.orDie
        )
      )
    const nonzero = await refusalOf(3)
    expect(nonzero.message).toBe("gh api graphql -f (1): gh: forbidden")
    const malformed = await refusalOf(4)
    expect(malformed.message).toBe("GitHub's answer on acme/orchestration#4")
    expect(Schema.isSchemaError(malformed.cause)).toBe(true)
  })

  test("a tag that is not there is none; a refusal is an error, not 'no such tag'", async () => {
    expect(await run(GitHub.use((github) => github.tagCommit("acme", "uploader", "v1")))).toEqual(
      Option.some("b0478ff")
    )
    expect(await run(GitHub.use((github) => github.tagCommit("acme", "uploader", "missing")))).toEqual(Option.none())
    const refused = await run(
      GitHub.use((github) => github.tagCommit("acme", "uploader", "refused")).pipe(Effect.result)
    )
    expect(refused._tag).toBe("Failure")
  })
})
