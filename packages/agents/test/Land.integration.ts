/**
 * The live `Landing`'s git reads on throwaway repos: whether a PR's head merges into main with the files the director
 * approved, and whether the live release holds a merge.
 */
import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as Fs from "node:fs"
import * as Os from "node:os"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Array, Effect, Layer, Option } from "effect"
import { GitHub } from "../src/GitHub.ts"
import * as Land from "../src/Land.ts"
import type { LeadError } from "../src/StepInputs.ts"

const root = Fs.mkdtempSync(Path.join(process.env.TMPDIR ?? Os.tmpdir(), "land-"))
afterAll(() => Fs.rmSync(root, { recursive: true, force: true }))

const git = (dir: string, ...args: ReadonlyArray<string>) => {
  const ran = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" })
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`)
  return ran.stdout.trim()
}
const commit = (dir: string, file: string, text: string) => {
  Fs.writeFileSync(Path.join(dir, file), text)
  git(dir, "add", file)
  git(dir, "commit", "-q", "-m", file)
  return git(dir, "rev-parse", "HEAD")
}

const origin = Path.join(root, "origin.git")
const work = Path.join(root, "work")
const repository = Path.join(root, "repository")
spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin])
spawnSync("git", ["clone", "-q", origin, work])
git(work, "checkout", "-q", "-b", "main")
commit(work, "base", "one\n")
git(work, "push", "-q", "origin", "main")
git(work, "checkout", "-q", "-b", "fix")
const approved = commit(work, "fix", "the fix\n")
git(work, "checkout", "-q", "main")
commit(work, "other", "main moved on\n")
git(work, "push", "-q", "origin", "main")

/** A head made from the approved one and pushed as `branch`. */
const pushed = (branch: string, make: () => void) => {
  git(work, "checkout", "-q", "-b", branch, approved)
  make()
  git(work, "push", "-q", "origin", branch)
  return git(work, "rev-parse", "HEAD")
}
const rebased = pushed("rebased", () => git(work, "rebase", "-q", "main"))
const mainIn = pushed("main-in", () => git(work, "merge", "-q", "--no-edit", "main"))
const reworded = pushed("reworded", () => git(work, "commit", "-q", "--amend", "-m", "other words"))
const changed = pushed("changed", () => {
  git(work, "rebase", "-q", "main")
  commit(work, "fix", "the fix, changed\n")
})
const clashing = pushed("clashing", () => commit(work, "base", "the PR's line\n"))
// The checkout has main only: the approved commit is on no branch there, as after GitHub rebased the PR.
git(origin, "config", "uploadpack.allowAnySHA1InWant", "true")
spawnSync("git", ["clone", "-q", "--single-branch", `file://${origin}`, repository])

const ref = { owner: "acme", repo: "orchestration", number: 101, key: "acme/orchestration#101" }
/** GitHub, for the full ID of a short one. */
const github = Layer.mock(GitHub, {
  tagCommit: (_owner, _repo, short) =>
    Effect.succeed(
      short === "0ddba11" ? Option.some(rebased) : Array.findFirst([approved, clashing], (one) => one.startsWith(short))
    )
})

const landing = <A>(use: (landing: Land.Landing["Service"]) => Effect.Effect<A, LeadError>) =>
  Effect.runPromise(
    Effect.flatMap(Land.Landing, use).pipe(
      Effect.provide(Land.layer(repository).pipe(Layer.provide(github), Layer.provide(BunServices.layer)))
    )
  )

test("sameFiles: a rebase, main merged in or a new message keeps the accept; a changed line does not", async () => {
  const same = (from: string, head: string) => landing((l) => l.sameFiles(ref, from.slice(0, 7), head))
  expect(await same(approved, rebased)).toBe(true)
  expect(await same(approved, mainIn)).toBe(true)
  expect(await same(approved, reworded)).toBe(true)
  expect(await same(approved, changed)).toBe(false)
  // GitHub no longer knows the approved commit.
  expect(await same("0123abc", rebased)).toBe(false)
  // A branch named like the approved commit's short ID.
  expect(await same("0ddba11", rebased)).toBe(false)
  // Main now changes the line `clashing` does: neither side of the comparison may have a conflict.
  git(work, "checkout", "-q", "main")
  commit(work, "base", "main's line\n")
  git(work, "push", "-q", "origin", "main")
  expect(await same(clashing, clashing)).toBe(false)
})

test("deployed: whether the live release holds each commit", async () => {
  git(repository, "fetch", "-q", "origin", "main")
  const main = git(work, "rev-parse", "main")
  Fs.symlinkSync(`releases/${main}`, `${repository}-live`)
  expect(await landing((l) => l.deployed([main]))).toBe(true)
  expect(await landing((l) => l.deployed([main, changed]))).toBe(false)
})

test("the repo it lands is its checkout's GitHub origin", async () => {
  const repoAt = (url: string) => {
    git(repository, "remote", "set-url", "origin", url)
    return landing((l) => Effect.map(l.repo, String))
  }
  expect(await repoAt("git@github.com:acme/orchestration.git")).toBe("acme/orchestration")
  expect(await repoAt("ssh://git@github.com/acme/orchestration.git")).toBe("acme/orchestration")
  expect(await repoAt("https://github.com/Acme/board.app")).toBe("acme/board.app")
  git(repository, "remote", "set-url", "origin", origin)
  const refusal = await landing((l) =>
    Effect.match(l.repo, { onFailure: ({ message }) => message, onSuccess: (repo): string => repo })
  )
  expect(refusal).toContain("is not a GitHub repo")
})
