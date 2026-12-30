import { afterAll, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { placesIn } from "@orchestration/agents/Checkout"
import { until } from "../../../packages/core/test/LocalBoard.ts"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"
import { units } from "../src/DeployUnits.ts"

const script = Path.resolve(import.meta.dir, "../../../scripts/deploy.sh")
const fixtures: Array<() => void> = []
afterAll(() => fixtures.forEach((close) => close()))

/**
 * A home with its own upstream, whose `bun`, `systemctl` and `journalctl` are stand-ins: each unit is a real process
 * started in the live folder. A step named in `kill` or `fail` kills the deploy, or fails, once.
 */
const fixture = () => {
  const dir = repoTestDir("deploy-")
  const home = Path.join(dir, "home")
  const bin = Path.join(dir, "bin")
  const upstream = Path.join(dir, "upstream")
  const { repo, releases, live } = placesIn(home)
  const at = (name: string) => Path.join(dir, name)
  const read = (name: string) => (Fs.existsSync(at(name)) ? Fs.readFileSync(at(name), "utf8").trim() : "")
  const write = (file: string, text: string, mode = 0o600) => {
    Fs.mkdirSync(Path.dirname(file), { recursive: true })
    Fs.writeFileSync(file, text, { mode })
  }
  const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", HOME: home, PATH: `${bin}:/usr/bin:/bin` }
  const git = (cwd: string, ...args: ReadonlyArray<string>) => {
    const ran = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=f@example.test", ...args], {
      cwd,
      env
    })
    if (ran.exitCode !== 0) throw new Error(ran.stderr.toString())
    return ran.stdout.toString().trim()
  }
  const commit = (files: Readonly<Record<string, string>>) => {
    for (const [name, text] of Object.entries(files)) write(Path.join(upstream, name), text)
    git(upstream, "add", ".")
    git(upstream, "commit", "-qm", Object.keys(files).join(" "))
    return git(upstream, "rev-parse", "HEAD")
  }
  const once = `once() {
  echo "$1" >> ${at("trace")}
  if [ "$(cat ${at("fail")} 2>/dev/null)" = "$1" ]; then rm ${at("fail")}; echo "$1 broke" >&2; exit 1; fi
  if [ "$(cat ${at("kill")} 2>/dev/null)" = "$1" ]; then rm ${at("kill")}; kill -KILL "$PPID"; sleep 0.1; fi
}`
  const tool = (name: string, body: string) => write(Path.join(bin, name), `#!/bin/bash\n${once}\n${body}\n`, 0o700)
  tool(
    "bun",
    `case "$*" in
  'install '*) case "$PWD" in *.building-*) once install; touch installed ;; *) once checkout ;; esac ;;
  'run typecheck') once typecheck ;;
  'run board:schemas register') once schemas ;;
  'run state migrate') once migrate
    want=$(cat schema); have=$(cat ${at("schema")} 2>/dev/null || echo 0)
    if [ "$have" -gt "$want" ]; then echo "State schema version $have; expected $want." >&2; exit 1; fi
    echo "$want" > ${at("schema")} ;;
  *) exit 2 ;;
esac`
  )
  tool(
    "systemctl",
    `unit=\${!#}; unit=\${unit%.service}; pid=$(cat ${dir}/$unit.pid 2>/dev/null || echo 0)
case "$*" in
  *daemon-reload) once reload ;;
  *' restart '*) once "restart $unit"
    [ "$pid" = 0 ] || kill "$pid"
    cd ${live} && { setsid sleep 1000 >/dev/null 2>&1 & echo $! > ${dir}/$unit.pid; }
    until [ "$(ps -o sid= -p $! | tr -d " ")" = $! ]; do sleep 0.01; done ;;
  *InvocationID*|*MainPID*) echo "$pid" ;;
  *ActiveState*) echo active ;;
esac`
  )
  tool(
    "journalctl",
    `[ -f ${at("sick")} ] && grep -qx "\${!##*=}" ${dir}/board-app.pid && echo 'Error: made up' || true`
  )

  git(dir, "init", "-q", "-b", "main", upstream)
  commit({ README: "before the releases" })
  commit({
    "apps/app/main": "one",
    "apps/cli/main": "one",
    "apps/cli/src/Releases.ts": "",
    "scripts/board": "one",
    schema: "1",
    ...Object.fromEntries(units.map((unit) => [`deploy/${unit}.service`, "[Service]\n"]))
  })
  write(Path.join(upstream, "scripts/launch.sh"), "#!/bin/sh\nexit 0\n", 0o700)
  commit({ README: "one" })
  git(dir, "clone", "-q", upstream, repo)
  const start = (...args: ReadonlyArray<string>) =>
    Bun.spawn([script, ...args], {
      cwd: dir,
      env: { ...env, ORCH_BUN: process.execPath, DEPLOY_SETTLE: "0" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe"
    })
  const deploy = async (...args: ReadonlyArray<string>) => {
    Fs.rmSync(at("trace"), { force: true })
    const child = start(...args)
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    const code = await child.exited
    return { code, out: out + err, killed: child.signalCode === "SIGKILL", steps: read("trace").split("\n") }
  }
  fixtures.push(() => {
    for (const unit of units) if (read(`${unit}.pid`)) process.kill(Number(read(`${unit}.pid`)))
    Fs.rmSync(dir, { recursive: true, force: true })
  })
  return {
    ...{ at, commit, deploy, git, home, live, releases, repo, start, write },
    head: () => git(upstream, "rev-parse", "HEAD"),
    current: () => Path.basename(Fs.readlinkSync(live)),
    runs: (unit: string) => Path.basename(Fs.readlinkSync(`/proc/${read(`${unit}.pid`)}/cwd`))
  }
}

const restarts = (steps: ReadonlyArray<string>) =>
  steps.filter((step) => step.startsWith("restart ")).map((step) => step.slice("restart ".length))

test.concurrent(
  "the first deploy builds a release, points everything at it and starts the units; the next has nothing to do",
  async () => {
    const f = fixture()
    const dry = await f.deploy("--dry-run")
    expect(dry.code, dry.out).toBe(0)
    expect(dry.out).toContain("would restart local-board")
    expect(Fs.existsSync(f.releases)).toBe(false)
    const done = await f.deploy()
    expect(done.code, done.out).toBe(0)
    expect(done.steps).toEqual(
      ["install", "typecheck", "schemas", "migrate", "checkout", "reload"].concat(
        units.map((unit) => `restart ${unit}`)
      )
    )
    expect(f.current()).toBe(f.head())
    for (const unit of units) {
      expect(f.runs(unit)).toBe(f.head())
      const installed = Path.join(f.home, `.config/systemd/user/${unit}.service`)
      expect(Fs.readFileSync(installed, "utf8")).toBe("[Service]\n")
      expect(Fs.lstatSync(installed).isFile()).toBe(true)
    }
    expect(Fs.readlinkSync(Path.join(f.home, ".local/bin/orch-hooks"))).toBe(Path.join(f.live, "scripts/wake.sh"))
    const again = await f.deploy()
    expect(again.code, again.out).toBe(0)
    expect(again.steps).toEqual(["migrate", "checkout", "reload"])
  },
  120_000
)

test.concurrent(
  "a deploy killed at any step leaves a whole release live, and a plain retry finishes it",
  async () => {
    const f = fixture()
    await f.deploy()
    // One in the build, one between the build and the link, one after the link and one between two restarts.
    for (const step of ["typecheck", "migrate", "checkout", "restart board-app"]) {
      const before = f.current()
      const target = f.commit({ "apps/app/main": step, "apps/cli/main": step })
      f.write(f.at("kill"), step)
      const killed = await f.deploy()
      expect(killed.killed, `${step}: ${killed.out}`).toBe(true)
      expect([before, target]).toContain(f.current())
      expect(Fs.existsSync(Path.join(f.live, "installed"))).toBe(true)
      const retried = await f.deploy()
      expect(retried.code, `${step}: ${retried.out}`).toBe(0)
      expect(f.current()).toBe(target)
      expect(f.runs("board-app")).toBe(target)
      expect(f.runs("board-watcher")).toBe(target)
      expect(f.git(f.repo, "rev-parse", "HEAD")).toBe(target)
      expect(Fs.readdirSync(f.releases).filter((name) => name.startsWith("."))).toEqual([])
    }
  },
  300_000
)

test.concurrent(
  "a step that fails before the link moves changes nothing live",
  async () => {
    const f = fixture()
    await f.deploy()
    const before = f.current()
    f.commit({ "apps/app/main": "two" })
    for (const step of ["install", "typecheck", "schemas", "migrate"]) {
      f.write(f.at("fail"), step)
      const failed = await f.deploy()
      expect(failed.code).toBe(1)
      expect(failed.out).toContain(`${step} broke`)
      expect(f.current()).toBe(before)
      expect(restarts(failed.steps)).toEqual([])
      expect(f.git(f.repo, "rev-parse", "HEAD")).toBe(before)
    }
  },
  120_000
)

test.concurrent(
  "a unit restarts only for its own files, and again until its deploy is healthy",
  async () => {
    const f = fixture()
    await f.deploy()
    const board = f.current()
    const target = f.commit({ "apps/app/main": "two" })
    f.write(f.at("sick"), "")
    const sick = await f.deploy()
    expect(sick.code).toBe(1)
    expect(sick.out).toContain("board-app  ERRORS in its new log:\n  Error: made up")
    expect(sick.out).toContain(`to go back: scripts/deploy.sh --to ${board}`)
    Fs.rmSync(f.at("sick"))
    const healthy = await f.deploy()
    expect(healthy.code, healthy.out).toBe(0)
    expect(restarts(healthy.steps)).toEqual(["board-app"])
    expect(f.runs("board-app")).toBe(target)
    expect(f.runs("local-board")).toBe(board)
  },
  120_000
)

test.concurrent(
  "cleanup keeps a release a process still uses, and the live one whatever its age",
  async () => {
    const f = fixture()
    await f.deploy()
    const first = f.current()
    f.commit({ README: "two" })
    await f.deploy()
    const old = f.current()
    const listener = Bun.spawn(["sleep", "1000"], { cwd: Path.join(f.releases, old) })
    const more = async (count: number) => {
      for (let n = 0; n < count; n++) {
        f.commit({ README: `${old} ${f.head()}` })
        expect(restarts((await f.deploy()).steps)).toEqual([])
      }
    }
    await more(1)
    const unused = f.current()
    // Five newer releases, as many as are kept.
    for (const digit of "12345") {
      const newer = Path.join(f.releases, digit.repeat(40))
      Fs.mkdirSync(newer)
      Fs.utimesSync(newer, Date.now() / 1000 + 3600, Date.now() / 1000 + 3600)
    }
    await more(1)
    // The units still run from the first release, and the listener from the second.
    expect(f.runs("local-board")).toBe(first)
    expect(Fs.readdirSync(f.releases)).toEqual(expect.arrayContaining([first, old]))
    expect(Fs.readdirSync(f.releases)).not.toContain(unused)
    listener.kill()
    await listener.exited
    const back = await f.deploy("--to", old)
    expect(back.code, back.out).toBe(0)
    expect(f.current()).toBe(old)
    expect(Fs.existsSync(Path.join(f.live, "installed"))).toBe(true)
    await more(1)
    expect(Fs.readdirSync(f.releases)).not.toContain(old)
  },
  120_000
)

test.concurrent(
  "--to goes back and forward between releases, but not across a migration or off main",
  async () => {
    const f = fixture()
    await f.deploy()
    const one = f.current()
    const two = f.commit({ "apps/app/main": "two" })
    await f.deploy()
    for (const commit of [one, two]) {
      const moved = await f.deploy("--to", commit)
      expect(moved.code, moved.out).toBe(0)
      expect(restarts(moved.steps)).toEqual(["board-app"])
      expect(moved.steps).not.toContain("install")
      expect(f.current()).toBe(commit)
      expect(f.git(f.repo, "rev-parse", "HEAD")).toBe(two)
    }
    // Back to a release that was healthy once is no proof that it is now.
    f.write(f.at("sick"), "")
    expect((await f.deploy("--to", one)).code).toBe(1)
    expect((await f.deploy("--to", one)).code).toBe(1)
    Fs.rmSync(f.at("sick"))
    // With GitHub and the Board down.
    Fs.renameSync(f.at("upstream"), f.at("offline"))
    const offline = await f.deploy("--to", two)
    expect(offline.code, offline.out).toBe(0)
    expect(offline.steps).not.toContain("schemas")
    Fs.renameSync(f.at("offline"), f.at("upstream"))
    const migrated = f.commit({ schema: "2" })
    expect((await f.deploy()).code).toBe(0)
    const refused = await f.deploy("--to", two)
    expect(refused.code).toBe(1)
    expect(refused.out).toContain("State schema version 2; expected 1")
    expect(f.current()).toBe(migrated)
    f.git(f.repo, "commit", "--allow-empty", "-qm", "not landed")
    const off = await f.deploy("--to", f.git(f.repo, "rev-parse", "HEAD"))
    expect(off.code).toBe(3)
    expect(off.out).toContain("is not a commit of origin/main")
    const older = await f.deploy("--to", f.git(f.repo, "rev-list", "--max-parents=0", "HEAD"))
    expect(older.code).toBe(3)
    expect(older.out).toContain("is from before the releases")
    // The checkout's main has a commit of its own now.
    const diverged = await f.deploy()
    expect(diverged.code).toBe(3)
    expect(diverged.steps).toEqual([""])
  },
  120_000
)

test.concurrent(
  "one deploy at a time, from a clean main and never a worktree's code, and no child keeps the lock",
  async () => {
    const f = fixture()
    f.write(Path.join(f.repo, "README"), "edited")
    const dirty = await f.deploy()
    expect(dirty.code).toBe(3)
    expect(dirty.out).toContain("is not on a clean main")
    f.git(f.repo, "checkout", "README")
    const worktree = f.at("worktree")
    f.git(f.repo, "worktree", "add", "-q", "--detach", worktree)
    Fs.copyFileSync(script, Path.join(worktree, "scripts/deploy.sh"))
    const own = Bun.spawnSync([Path.join(worktree, "scripts/deploy.sh")], { env: { HOME: f.home, PATH: "/usr/bin" } })
    expect(own.exitCode).toBe(3)
    expect(own.stderr.toString()).toContain("a worktree's own code never deploys")
    const bun = Path.join(f.at("bin"), "bun")
    f.write(bun, Fs.readFileSync(bun, "utf8").replace("once typecheck", `touch ${f.at("waiting")}; sleep 5`))
    const first = f.start()
    await until("the first deploy typechecks", () => Fs.existsSync(f.at("waiting")))
    const second = await f.deploy()
    expect(second.code).toBe(3)
    expect(second.out).toBe("deploy: another deploy is running\n")
    first.kill("SIGKILL")
    await first.exited
    // The orphaned typecheck still runs.
    const third = await f.deploy("--dry-run")
    expect(third.code, third.out).toBe(0)
  },
  120_000
)
