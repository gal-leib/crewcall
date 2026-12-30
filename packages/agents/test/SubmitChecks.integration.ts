/**
 * `RepoChecks.layer` against a stand-in `gh` on PATH, answering as GitHub's GraphQL does: a repo with its checks file
 * on its default branch, one without (gh exits 1, with the data beside the error), one whose file is not a list, and
 * one gh cannot read.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Pr } from "@orchestration/core"
import { Effect, Layer, Option } from "effect"
import { repoTestDir } from "../../core/test/RepoTestDir.ts"
import { GitHub } from "../src/GitHub.ts"
import { RepoChecks } from "../src/SubmitChecks.ts"

let dir: string
const path = process.env.PATH

const fileAt = (file: unknown) => ({ repository: { defaultBranchRef: { name: "trunk", target: { file } } } })
/** GitHub's answer with the list's text on the default branch. */
const found = (text: string) => JSON.stringify({ data: fileAt({ object: { text } }) })
/** GitHub's answer with no file, and GraphQL's error of `type` for it. */
const notFound = (type: string) =>
  JSON.stringify({ data: fileAt(null), errors: [{ type, path: ["repository", "defaultBranchRef", "target", "file"] }] })

beforeAll(() => {
  dir = repoTestDir("fake-gh-checks-")
  const listed = JSON.stringify({
    checks: [
      { name: "lint", how: "make lint" },
      { name: "e2e", how: "make e2e", when: "core" }
    ]
  })
  Fs.writeFileSync(
    Path.join(dir, "gh"),
    `#!/bin/sh
case "$*" in
  *name=listed*) echo '${found(listed)}'; exit 0 ;;
  *name=bare*)
    echo '${notFound("NOT_FOUND")}'
    echo "gh: Could not resolve file for path '.agents/submit-checks.json'." >&2
    exit 1 ;;
  *name=flaky*)
    echo '${notFound("SERVICE_UNAVAILABLE")}'
    exit 1 ;;
  *name=broken*) echo '${found('{"checks": "all"}')}'; exit 0 ;;
  *) echo '{"data":{"repository":null}}'; echo 'gh: Could not resolve to a Repository with the name x.' >&2; exit 1 ;;
esac
`,
    { mode: 0o755 }
  )
  process.env.PATH = `${dir}:${path}`
})
afterAll(() => {
  process.env.PATH = path
  Fs.rmSync(dir, { recursive: true, force: true })
})

const listed = (repo: string) =>
  Effect.flatMap(Effect.fromNullishOr(Pr.parseRef(`acme/${repo}#1`)), (ref) =>
    RepoChecks.use((checks) => checks.listed(ref))
  ).pipe(Effect.provide(RepoChecks.layer.pipe(Layer.provide(GitHub.layer), Layer.provide(BunServices.layer))))

const refusalOf = (repo: string) => Effect.runPromise(Effect.map(Effect.flip(listed(repo)), (error) => error.message))

describe("a repo's checks, read with gh", () => {
  test("the list on the default branch, with its branch", async () => {
    expect(await Effect.runPromise(listed("listed"))).toEqual(
      Option.some({
        repo: "acme/listed",
        branch: "trunk",
        checks: [
          { name: "lint", how: "make lint", when: Option.none() },
          { name: "e2e", how: "make e2e", when: Option.some("core") }
        ]
      })
    )
  })

  test("no checks file: no list", async () => {
    expect(await Effect.runPromise(listed("bare"))).toEqual(Option.none())
  })

  test("an error other than the file not found: refused, not read as no list", async () => {
    expect(await refusalOf("flaky")).toContain("cannot read .agents/submit-checks.json of acme/flaky")
  })

  test("a file that is not a list, or a repo gh cannot read: refused, saying which", async () => {
    expect(await refusalOf("broken")).toContain(
      "acme/broken's .agents/submit-checks.json on trunk is not a checks list"
    )
    expect(await refusalOf("gone")).toContain(
      "cannot read .agents/submit-checks.json of acme/gone: gh: Could not resolve to a Repository"
    )
  })
})
