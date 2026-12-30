/** `scripts/board`, as the director and agents run it, on a throwaway local Board: whose writes it refuses, and whose it lets through. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import * as Path from "node:path"
import type { Runtime } from "@orchestration/core/LaunchRecord"
import { boardTimeout, LocalBoard, ownerEnv } from "../../../packages/core/test/LocalBoard.ts"

const shim = Path.join(import.meta.dir, "../../../scripts/board")
let board: LocalBoard

beforeAll(async () => {
  board = await LocalBoard.start()
}, boardTimeout)
afterAll(() => board.dispose())

/** Runs `argv` with only `env` of what tells the shim who calls. */
const run = async (argv: ReadonlyArray<string>, env: Record<string, string>) => {
  const { CLAUDECODE: _, CODEX_THREAD_ID: _thread, BOARD_OWNER: _owner, ...base } = ownerEnv()
  const child = Bun.spawn([...argv], {
    env: { ...base, BOARD_NODE: Bun.which("node") ?? "node", BOARD_URL: board.url, ...env },
    stdout: "pipe",
    stderr: "pipe"
  })
  const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  return { code, err }
}

/** What each harness marks the commands it runs with: a new harness needs its own here, and in `scripts/board`. */
const marks = {
  claude: { CLAUDECODE: "1" },
  codex: { CODEX_THREAD_ID: "sample-thread" },
  antigravity: { ANTIGRAVITY_CONVERSATION_ID: "sample-conversation" }
} satisfies Record<Runtime, Record<string, string>>
const { claude, codex, antigravity } = marks
const post = [shim, "post", "sample", "hi"]

test("an agent's write with no profile is refused, however it is run, and none reaches the Board", async () => {
  const runs = await Promise.all([
    run(post, claude),
    run(post, codex),
    run(post, antigravity),
    run(["timeout", "60", ...post], claude),
    run(["bash", "-c", `x=post; "${shim}" $x sample hi`], codex),
    run(post, { ...claude, BOARD_PROFILE: "" }),
    run(post, { ...claude, BOARD_OWNER: "yes" })
  ])
  for (const { code, err } of runs) {
    expect(err).toContain("`board post` writes with no profile")
    expect(code).toBe(1)
  }
  expect(board.run("channels").channels).toEqual([])
}, 60_000)

test("The director at a terminal, a named profile, the director on purpose, and an agent's reads pass", async () => {
  const runs = await Promise.all([
    run(post, {}),
    run(post, { ...claude, BOARD_PROFILE: "sample-lead" }),
    run([...post, "--as", "sample-lead"], codex),
    run(post, { ...claude, BOARD_OWNER: "1" }),
    run([shim, "channels"], claude)
  ])
  for (const ran of runs) expect(ran).toEqual({ code: 0, err: "" })
}, 60_000)
