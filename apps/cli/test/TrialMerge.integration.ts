import { expect, test } from "bun:test"
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import * as Path from "node:path"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"

const script = Path.resolve(import.meta.dir, "../../../scripts/trial-merge.sh")

test("trial-merge reports ordered merges, stops at a conflict, runs selected checks and removes its worktree and refs", async () => {
  const dir = repoTestDir("trial-merge-")
  const remote = Path.join(dir, "remote")
  const checkout = Path.join(dir, "checkout")
  const bin = Path.join(dir, "bin")
  const trace = Path.join(dir, "trace")
  const localEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
  const git = (...args: ReadonlyArray<string>) => {
    const ran = Bun.spawnSync(["git", ...args], { cwd: dir, env: localEnv })
    if (ran.exitCode !== 0) throw new Error(ran.stderr.toString())
    return ran.stdout.toString().trimEnd()
  }
  const commit = (name: string, file: string, contents: string) => {
    writeFileSync(Path.join(remote, file), contents)
    git("-C", remote, "add", file)
    git("-C", remote, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", name)
    return git("-C", remote, "rev-parse", "--short", "HEAD")
  }
  const env = {
    ...localEnv,
    PATH: `${bin}:${process.env.PATH}`,
    ORCH_BUN: process.execPath,
    TRIAL_REPO: checkout,
    XDG_CACHE_HOME: dir,
    TRIAL_TRACE: trace
  }
  const trial = (...args: ReadonlyArray<string>) => Bun.spawnSync([script, ...args], { env })

  try {
    git("init", "-q", "-b", "main", remote)
    const base = commit("base", "conflict-file", "original\n")
    const main = commit("main", "conflict-file", "main\n")
    git("clone", "-q", remote, checkout)
    git("-C", remote, "checkout", "-q", "--detach", base)
    const clean = commit("first", "new-file", "added\n")
    const conflict = commit("conflict", "conflict-file", "other\n")
    git("-C", remote, "update-ref", "refs/pull/11/head", clean)
    git("-C", remote, "update-ref", "refs/pull/12/head", base)
    git("-C", remote, "update-ref", "refs/pull/13/head", conflict)
    mkdirSync(bin)
    writeFileSync(Path.join(bin, "bun"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$TRIAL_TRACE"\n', { mode: 0o700 })
    const ok = trial("--test", "apps/cli/test", "11", "--test", "/abs/test.ts", "12")
    expect(ok.stderr.toString()).toBe("")
    expect(ok.exitCode).toBe(0)
    expect(ok.stdout.toString()).toBe(
      [
        `#11  ${clean}  merges clean`,
        `#12  ${base}  already contained (in main or an earlier PR)`,
        "install  ok",
        "typecheck  ok",
        "test  ok",
        "integration  ok",
        `verdict: OK (#11 #12 onto main ${main})`,
        ""
      ].join("\n")
    )
    const checks =
      "install --frozen-lockfile --ignore-scripts\nrun typecheck\ntest ./apps/cli/test /abs/test.ts\nrun test:integration\n"
    expect(readFileSync(trace, "utf8")).toBe(checks)
    const failed = trial("13", "11")
    expect(failed.stderr.toString()).toBe("")
    expect(failed.exitCode).toBe(1)
    expect(failed.stdout.toString()).toBe(
      `#13  ${conflict}  CONFLICT: conflict-file\n#11  ${clean}  not tried\nverdict: CONFLICT in #13 (#13 #11 onto main ${main})\n`
    )
    expect(readFileSync(trace, "utf8")).toBe(checks)
    const bad = trial("1e2")
    expect(bad.exitCode).toBe(2)
    expect(bad.stdout.toString()).toBe("")
    expect(bad.stderr.toString()).toBe("usage: trial-merge.sh [--test PATH]... PR...\n")
    writeFileSync(Path.join(bin, "bun"), "#!/bin/sh\nexec sleep 20\n", { mode: 0o700 })
    const interrupted = Bun.spawn([script, "12"], { env, stdout: "pipe" })
    try {
      const stdout = interrupted.stdout.getReader()
      const first = await stdout.read()
      stdout.releaseLock()
      expect(new TextDecoder().decode(first.value)).toContain("already contained")
      interrupted.kill("SIGTERM")
      expect(await interrupted.exited).toBe(143)
    } finally {
      interrupted.kill()
      await interrupted.exited
    }
    expect(git("-C", checkout, "worktree", "list", "--porcelain").split("worktree ")).toHaveLength(2)
    expect(git("-C", checkout, "for-each-ref", "refs/trial-merge/")).toBe("")
    expect(readdirSync(Path.join(dir, "trial-merge"))).toEqual([])
    expect(git("-C", checkout, "rev-parse", "--short", "HEAD")).toBe(main)
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}, 20_000)
