/**
 * A throwaway local Board for the tests of apps/cli and packages/mcp: `board serve` on a free port with its own
 * directory, driven from this process, and restartable (a new signing key, as restarting local-board.service gives).
 */
import { afterAll } from "bun:test"
import * as Fs from "node:fs"
import * as Net from "node:net"
import * as Os from "node:os"
import * as Path from "node:path"
import { type Board as BoardClient, board as makeBoardClient } from "@vercel/board"
import { createApp, vb } from "@vercel/board/cli"
import type { Subprocess } from "bun"
import * as Owner from "../src/Owner.ts"
import { repoTestDir as tempDir } from "./RepoTestDir.ts"

export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = Net.createServer()
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      server.close(() => (typeof address === "object" && address !== null ? resolve(address.port) : reject()))
    })
  })

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Waits for `done`: for what another process does, which on a loaded machine takes seconds. */
export const until = async (what: string, done: () => boolean | Promise<boolean>) => {
  for (const limit = Date.now() + 30_000; !(await done()); await sleep(50))
    if (Date.now() > limit) throw new Error(`not within 30 s: ${what}`)
}

export { tempDir }

/** Who a local Board's owner is: the user who runs the tests. */
export const owner = `local:user:${Os.userInfo().username}`

/**
 * Reads `stream` to its end, so a pipe a process writes to never fills and blocks it, and calls `each` with all it has
 * written so far. Resolves with that text when the stream ends: its last 64 KiB, so a long run's warnings stay out of
 * memory.
 */
const drain = async (stream: ReadableStream<Uint8Array>, each?: (text: string) => void) => {
  let text = ""
  const decoder = new TextDecoder()
  for await (const chunk of stream) {
    text = (text + decoder.decode(chunk, { stream: true })).slice(-65_536)
    each?.(text)
  }
  return text
}

/** The url in `board serve`'s "serving a local board at <url> as ..." line, once that line is complete. */
const servedAt = (text: string) =>
  text
    .split("\n")
    .slice(0, -1)
    .find((line) => line.startsWith("serving a local board at "))
    ?.split(" ")[5]

/**
 * The board CLI this repo pins, by node as `board` runs: not the `board` on PATH, which can be another version than
 * the one these tests are for.
 */
const BOARD = [
  "node",
  Path.join(Path.dirname(Bun.resolveSync("@vercel/board/package.json", import.meta.dir)), "dist/cli.mjs")
]

/**
 * The environment without the caller's own agent identity: a command acts as the Board's owner, in no agent's session,
 * also when an agent runs the tests.
 */
export const ownerEnv = () => {
  const { BOARD_PROFILE: _, CLAUDE_CODE_SESSION_ID: __, CODEX_THREAD_ID: ___, ...env } = process.env
  return env
}

/** How long a Board may take to start before it counts as broken: a start on a loaded machine takes seconds. */
const startLimit = 60_000

/** The timeout of a hook that starts a Board: the start's own limit, and room for the rest of the hook. */
export const boardTimeout = startLimit + 30_000

export class LocalBoard {
  server: Subprocess | undefined
  private port = 0

  private constructor(readonly dir: string) {}

  get url() {
    return `http://127.0.0.1:${this.port}/api/board`
  }

  static async start() {
    const board = new LocalBoard(tempDir("board-handoff-"))
    await board.up()
    return board
  }

  /**
   * Starts `board serve` and waits for the line it prints once it answers and has written the director's token, which the
   * board CLI and the SDK go on to use. Port 0 the first time: the kernel picks a free one, which no other suite can
   * take between our choosing it and the Board binding it; a restart keeps the port, so the url stays the same.
   */
  private async up() {
    // Dies with this process: Bun skips `afterAll` when a name filter leaves a file no test, or its top level throws.
    const server = Bun.spawn(
      [
        "setpriv",
        "--pdeathsig",
        "TERM",
        ...BOARD,
        "serve",
        "--port",
        String(this.port),
        "--dir",
        this.dir,
        "--no-inspect",
        "--no-open"
      ],
      { stdout: "pipe", stderr: "pipe" }
    )
    this.server = server
    const errors = drain(server.stderr)
    const served = new Promise<string>((resolve) => {
      void drain(server.stdout, (text) => {
        const url = servedAt(text)
        if (url !== undefined) resolve(url)
      })
    })
    // AbortSignal.timeout: a timer that does not keep the test process alive once the Board is up.
    const limit = AbortSignal.timeout(startLimit)
    const outcome = await Promise.race([
      served,
      server.exited.then(() => "exited" as const),
      new Promise<"late">((resolve) => limit.addEventListener("abort", () => resolve("late")))
    ])
    if (outcome === "exited" || outcome === "late") {
      await this.dispose()
      const why = outcome === "exited" ? (await errors).trim() : `no answer in ${startLimit / 1000} s`
      throw new Error(`temporary Board did not start: ${why}`)
    }
    this.port = Number(new URL(outcome).port)
  }

  async stop() {
    this.handles.clear()
    this.server?.kill()
    await this.server?.exited
    this.server = undefined
  }

  /** What restarting local-board.service does: a new signing key and token file. */
  async restart() {
    await this.stop()
    await this.up()
  }

  async dispose() {
    await this.stop()
    Fs.rmSync(this.dir, { recursive: true, force: true })
  }

  private handles = new Map<string | undefined, BoardClient>()

  /**
   * A `board` command as `profile`, run in this process by the SDK's own CLI (`vb`): a `board` process takes seconds
   * to start on a loaded machine. Its claims are kept in this process only: see `claim`. Needs `BOARD_URL` set to this Board's.
   */
  // `any`: the board CLI's JSON, read field by field in the tests
  async exec(profile: string | undefined, ...args: Array<string>): Promise<any> {
    if (process.env.BOARD_URL !== this.url) throw new Error("set BOARD_URL to this Board's url first")
    let handle = this.handles.get(profile)
    if (handle === undefined) {
      // `as(null)`: the Board's owner, whatever BOARD_PROFILE the caller has.
      handle = makeBoardClient().as(profile ?? null)
      this.handles.set(profile, handle)
    }
    const out = await vb(handle, ["--json", ...args])
    if (out.code !== 0) throw new Error(`${args.join(" ")}: ${out.stderr}`)
    return JSON.parse(out.stdout)
  }

  /** A `board` process as the director, for a file that does not set `BOARD_URL`; elsewhere `exec`. */
  // `any`: the board CLI's JSON, read field by field in the tests
  run(...args: Array<string>): any {
    const command = [...BOARD, "--url", this.url, "--json", ...args]
    const out = Bun.spawnSync(command, { env: ownerEnv(), stdout: "pipe", stderr: "pipe", timeout: 8000 })
    if (out.exitCode !== 0) throw new Error(`${args.join(" ")}: ${out.stderr.toString()}`)
    return JSON.parse(out.stdout.toString())
  }

  /** Registers the block schemas, as `bun run board:schemas register` does. Needs `BOARD_URL` set to this Board's. */
  async ownerSchemas() {
    const client = makeBoardClient()
    await Promise.all(Owner.definitions.map((definition) => client.createSchema(definition)))
  }

  /** Claims `task` as `profile` and saves the claim on disk, as the `board` command in the profile's pane does. */
  async claim(profile: string, task: string, ...flags: Array<string>) {
    const failures: Array<string> = []
    const app = createApp({ appName: "board", onError: (failure) => failures.push(failure.message) })
    const code = await app.run(["tasks", "claim", task, "--as", profile, "--url", this.url, ...flags])
    if (code !== 0) throw new Error(`claim ${task}: ${failures.join(" ")}`)
  }
}

/**
 * A test file's one Board, with the block schemas, and `BOARD_URL` set to it until the file ends. Await it at the
 * file's top level, never in a hook: when a test times out, Bun kills every process a hook or a test started, and with
 * the Board gone each later test of the file fails too. A test that restarts the Board goes last in its file, for the
 * same reason. `--isolate`, and `--parallel` without `--no-isolate`, make Bun kill the top level's processes as well.
 */
export const fileBoard = async () => {
  const before = process.env.BOARD_URL
  const board = await LocalBoard.start()
  process.env.BOARD_URL = board.url
  await board.ownerSchemas()
  afterAll(async () => {
    if (before === undefined) delete process.env.BOARD_URL
    else process.env.BOARD_URL = before
    await board.dispose()
  })
  return board
}
