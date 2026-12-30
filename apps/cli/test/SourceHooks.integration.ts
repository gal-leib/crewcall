import { Database } from "bun:sqlite"
import { expect, onTestFinished, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { stateVersion } from "@orchestration/core/state/Database"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"

test("the Stop hook ignores project files on entry and when retrying a newer schema", () => {
  const cwd = repoTestDir("hook project ")
  onTestFinished(() => Fs.rmSync(cwd, { recursive: true, force: true }))
  Fs.writeFileSync(Path.join(cwd, "bunfig.toml"), 'preload = ["./marker.ts"]')
  Fs.writeFileSync(Path.join(cwd, "marker.ts"), 'console.error("project preload")')
  const session = "11111111-2222-4333-8444-555555555555"
  Fs.mkdirSync(Path.join(cwd, "orchestration"))
  const file = Path.join(cwd, "orchestration/state.db")
  const db = new Database(file)
  db.run("CREATE TABLE bindings (agent_session TEXT, profile TEXT)")
  db.run("INSERT INTO bindings VALUES (?, ?)", [session, "test-lead"])
  db.run(`PRAGMA user_version = ${stateVersion + 1}`)
  db.close()
  Fs.writeFileSync(Path.join(cwd, ".env"), "ORCH_DB=unrelated.db\n")
  const retry = Bun.spawnSync([Path.join(import.meta.dir, "../../../scripts/wake.sh"), "--hook", "--queue"], {
    cwd,
    env: { HOME: cwd, WAKE_BUN: process.execPath, XDG_STATE_HOME: cwd },
    stdin: Buffer.from(JSON.stringify({ session_id: session })),
    timeout: 5000
  })
  expect(retry.exitCode).toBe(0)
  expect(retry.stdout.toString()).toBe("")
  expect(retry.stderr.toString()).toBe(
    `wake.sh --hook: not listening as test-lead: ${file} is at schema version ${stateVersion + 1}, this checkout's is ${stateVersion}\n`
  )
})
