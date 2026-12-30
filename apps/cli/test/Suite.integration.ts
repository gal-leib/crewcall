/** `scripts/suite.sh`, which `test:integration` and `e2e:launch` run through, in a home folder of the test's own. */
import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"

const script = resolve(import.meta.dir, "../../../scripts/suite.sh")
const home = repoTestDir("suite-")
const cache = join(home, ".cache")
const lock = join(cache, "orch-suite.lock")
afterAll(() => rmSync(home, { recursive: true, force: true }))

const spawn = (command: ReadonlyArray<string>, TMPDIR = "/tmp") =>
  Bun.spawn([...command], { env: { PATH: process.env.PATH, HOME: home, TMPDIR }, stdout: "pipe", stderr: "ignore" })
const suite = (...command: ReadonlyArray<string>) => spawn([script, ...command])
const said = async (run: ReturnType<typeof suite>) => [(await new Response(run.stdout).text()).trim(), await run.exited]

test("without the lock file the command runs as it is, with its own exit status", async () => {
  expect(await said(suite("sh", "-c", 'echo "$TMPDIR"; exit 3'))).toEqual(["/tmp", 3])
  expect(existsSync(cache)).toBe(false)
})

test("with it, one suite runs at a time, in a scratch folder emptied for each", async () => {
  mkdirSync(cache)
  writeFileSync(lock, "")
  const log = join(home, "log")
  const turn = `ls $TMPDIR; touch $TMPDIR/left; echo start >> ${log}; sleep 0.3; echo end >> ${log}; echo $TMPDIR; exit 3`
  const runs = await Promise.all([suite("sh", "-c", turn), suite("sh", "-c", turn)].map(said))
  expect(runs).toEqual([
    [join(cache, "orch-suite"), 3],
    [join(cache, "orch-suite"), 3]
  ])
  expect((await Bun.file(log).text()).split("\n")).toEqual(["start", "end", "start", "end", ""])
})

test("a suite whose caller took the lock by hand does not wait for it", async () => {
  const scratch = join(cache, ".o.abcdef/t")
  expect(await said(spawn(["flock", lock, script, "sh", "-c", "echo $TMPDIR"], scratch))).toEqual([scratch, 0])
})

test("a process the suite leaves behind does not keep the lock", async () => {
  const leave =
    'const left = Bun.spawn(["sleep", "30"], { stdio: ["ignore", "ignore", "ignore"] }); left.unref(); console.log(left.pid)'
  const [pid] = await said(suite(process.execPath, "-e", leave))
  expect(await said(spawn(["flock", "--nonblock", lock, "echo", "free"]))).toEqual(["free", 0])
  // Throws when it is gone: then this test showed nothing.
  process.kill(Number(pid))
})
