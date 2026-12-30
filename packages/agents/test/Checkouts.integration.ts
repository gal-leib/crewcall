/** A task's checkouts on throwaway repos: made once, and removed at completion only when nothing would be lost. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, Schema } from "effect"
import { git, repoTestDir } from "../../core/test/RepoTestDir.ts"
import * as Checkouts from "../src/Checkouts.ts"
import { BoardId } from "../src/StepInputs.ts"

const task = BoardId.make("71")
let work = ""

const commit = (cwd: string, message: string) => git(cwd, "commit", "-qam", message)

/** A clone in the work folder, of an origin whose default branch is `trunk`. */
const clone = (name: string) => {
  const origin = Path.join(work, "origins", name)
  Fs.mkdirSync(origin, { recursive: true })
  git(origin, "init", "-q", "-b", "trunk")
  Fs.writeFileSync(Path.join(origin, ".gitignore"), "node_modules\n*.log\n")
  Fs.writeFileSync(Path.join(origin, "parcel.txt"), "one\n")
  git(origin, "add", ".")
  commit(origin, "first")
  git(work, "clone", "-q", origin, name)
  return { origin, repo: Path.join(work, name) }
}

const run = <A, E>(effect: Effect.Effect<A, E, Checkouts.Needs>, folder = work): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provideService(Checkouts.WorkDir, folder), Effect.provide(BunServices.layer)))
const decode = Schema.decodeUnknownSync(Checkouts.MakeInput)
const make = (input: Record<string, string>) => run(Checkouts.make(task, decode(input)))
const clear = () => run(Checkouts.clear(task))
const at = (repo: string, name: string) => Path.join(work, `${repo}-worktrees`, name)

beforeEach(() => {
  work = Fs.realpathSync(repoTestDir("checkouts-"))
})
afterEach(() => Fs.rmSync(work, { recursive: true, force: true }))

describe("make", () => {
  test("a branch from origin's newest default, and the same checkout again", async () => {
    const { origin, repo } = clone("parcels")
    Fs.writeFileSync(Path.join(origin, "parcel.txt"), "two\n")
    commit(origin, "second")
    const path = at("parcels", "71-fix")
    expect(await make({ repo, what: "fix" })).toBe(`${path} ## 71-fix`)
    expect(Fs.readFileSync(Path.join(path, "parcel.txt"), "utf8")).toBe("two\n")
    Fs.writeFileSync(Path.join(path, "parcel.txt"), "mine\n")
    expect(await make({ repo, what: "fix" })).toBe(`${path} ## 71-fix`)
    // From inside a worktree the clone is the same one.
    expect(await make({ repo: path, what: "fix" })).toBe(`${path} ## 71-fix`)
    expect(Fs.readFileSync(Path.join(path, "parcel.txt"), "utf8")).toBe("mine\n")
  })

  test("one of a local branch, of origin's, and a branch from before says how far behind it is", async () => {
    const { origin, repo } = clone("parcels")
    git(repo, "branch", "mine")
    git(origin, "checkout", "-q", "-b", "someones-pr")
    expect(await make({ repo, what: "mine", branch: "mine" })).toBe(`${at("parcels", "71-mine")} ## mine`)
    const review = `${at("parcels", "71-review")} ## someones-pr...origin/someones-pr`
    expect(await make({ repo, what: "review", branch: "someones-pr" })).toBe(review)
    await clear()
    Fs.writeFileSync(Path.join(origin, "parcel.txt"), "pushed\n")
    commit(origin, "pushed")
    expect(await make({ repo, what: "review", branch: "someones-pr" })).toBe(`${review} [behind 1]`)
    await expect(make({ repo, what: "typo", branch: "someone-pr" })).rejects.toThrow("invalid reference")
  })

  test("a repo a sandboxed worker could have written runs nothing", async () => {
    const { repo } = clone("parcels")
    const planted = at("parcels", "71-planted")
    git(work, "clone", "-q", repo, planted)
    git(planted, "config", "core.fsmonitor", `touch ${work}/ran; false`)
    await expect(make({ repo: planted, what: "fix" })).rejects.toThrow("is not of a clone in")
    expect((await clear())[0]).toContain("is not of a clone in")
    expect(Fs.existsSync(Path.join(work, "ran"))).toBe(false)
  })

  test("a folder of the name that is no worktree of the repo is refused, as is a repo's hook", async () => {
    const { repo } = clone("parcels")
    Fs.mkdirSync(at("parcels", "71-fix"), { recursive: true })
    await expect(make({ repo, what: "fix" })).rejects.toThrow()
    Fs.writeFileSync(Path.join(repo, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch ${work}/hooked\n`, { mode: 0o755 })
    await make({ repo, what: "next" })
    expect(Fs.existsSync(Path.join(work, "hooked"))).toBe(false)
    for (const what of ["../up", "Up", "a b", "-f", ""]) expect(() => decode({ repo, what })).toThrow()
    expect(() => decode({ repo, what: "fix", branch: "--orphan" })).toThrow()
    expect(() => decode({ repo: "parcels", what: "fix" })).toThrow()
  })
})

describe("clear", () => {
  test("clean ones go in every repo, their branches and other tasks' checkouts stay; again does nothing", async () => {
    const parcels = clone("parcels")
    const stamps = clone("stamps")
    await make({ repo: parcels.repo, what: "fix" })
    await make({ repo: stamps.repo, what: "fix" })
    await run(Checkouts.make(BoardId.make("710"), decode({ repo: parcels.repo, what: "fix" })))
    const path = at("parcels", "71-fix")
    Fs.writeFileSync(Path.join(path, "parcel.txt"), "done\n")
    commit(path, "work")
    Fs.mkdirSync(Path.join(path, "node_modules/x"), { recursive: true })
    Fs.writeFileSync(Path.join(path, "node_modules/x/a.log"), "")
    Fs.symlinkSync(Path.join(parcels.repo, "node_modules"), Path.join(at("stamps", "71-fix"), "node_modules"))
    expect(await clear()).toEqual([
      `removed ${path}; its branch stays`,
      `removed ${at("stamps", "71-fix")}; its branch stays`
    ])
    expect(Fs.existsSync(path)).toBe(false)
    expect(git(parcels.repo, "log", "-1", "--format=%s", "71-fix")).toBe("work")
    expect(Fs.existsSync(at("parcels", "710-fix"))).toBe(true)
    expect(await clear()).toEqual([])
    expect(await make({ repo: parcels.repo, what: "fix", branch: "71-fix" })).toBe(`${path} ## 71-fix`)
  })

  const stays: Record<string, readonly [(path: string) => unknown, string]> = {
    edited: [(path) => Fs.writeFileSync(Path.join(path, "parcel.txt"), "edited\n"), "parcel.txt"],
    "untracked, with Git told to hide it": [
      (path) => {
        git(path, "config", "status.showUntrackedFiles", "no")
        Fs.writeFileSync(Path.join(path, "notes.md"), "")
      },
      "notes.md"
    ],
    "ignored evidence": [(path) => Fs.writeFileSync(Path.join(path, "trace.log"), ""), "trace.log"],
    "on no branch": [(path) => git(path, "checkout", "-q", "--detach"), "on no branch"],
    locked: [(path) => git(path, "worktree", "lock", path), "locked"]
  }
  for (const [name, [change, why]] of Object.entries(stays))
    test(`${name}: stays, and the answer says why`, async () => {
      const { repo } = clone("parcels")
      await make({ repo, what: "fix" })
      const path = at("parcels", "71-fix")
      change(path)
      const [line = "", ...rest] = await clear()
      expect(rest).toEqual([])
      expect(line).toStartWith(`${path} stays: `)
      expect(line).toContain(why)
      expect(Fs.existsSync(Path.join(path, "parcel.txt"))).toBe(true)
    })

  test("a process inside: stays until it ends", async () => {
    const { repo } = clone("parcels")
    await make({ repo, what: "fix" })
    const child = Bun.spawn(["sleep", "60"], { cwd: at("parcels", "71-fix") })
    expect((await clear())[0]).toContain(`stays: process ${child.pid} runs in it`)
    const link = `${work}-link`
    Fs.symlinkSync(work, link)
    expect((await run(Checkouts.clear(task), link))[0]).toContain(`stays: process ${child.pid} runs in it`)
    Fs.rmSync(link)
    child.kill()
    await child.exited
    expect((await clear())[0]).toStartWith("removed")
  })

  test("a link, a clone of its own, a folder and a file with the task's number are left alone", async () => {
    const { repo } = clone("parcels")
    await run(Checkouts.make(BoardId.make("9"), decode({ repo, what: "theirs" })))
    Fs.symlinkSync(at("parcels", "9-theirs"), at("parcels", "71-link"))
    Fs.mkdirSync(at("parcels", "71-folder"))
    git(work, "clone", "-q", repo, at("parcels", "71-clone"))
    Fs.writeFileSync(at("parcels", "71-lint.log"), "")
    const lines = await clear()
    expect(lines).toHaveLength(2)
    expect(lines[0]).toStartWith(`${at("parcels", "71-clone")} stays: `)
    expect(lines[1]).toStartWith(`${at("parcels", "71-folder")} stays: `)
    for (const name of ["9-theirs", "71-folder", "71-clone"]) expect(Fs.existsSync(at("parcels", name))).toBe(true)
  })
})
