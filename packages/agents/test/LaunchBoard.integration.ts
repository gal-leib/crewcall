/**
 * The Board as a terminal launch uses it (`LaunchBoard.cli`, `TerminalBoard.cli`): the board CLI runs as the
 * launch's profile on its Board, their answers read; and the MCP endpoint's probe (`Endpoint.probe`).
 */
import { afterEach, describe, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { BoardId, Channel, Cursor, Profile } from "@orchestration/core/Ids"
import { Effect, Layer, Option } from "effect"
import { tempDir } from "../../core/test/LocalBoard.ts"
import { Endpoint, LaunchBoard, TerminalBoard, type Where } from "../src/Launch.ts"

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) Fs.rmSync(dir, { recursive: true, force: true })
})

/** What `step` answers, or how it fails, on the CLI's services. */
const use = <A, E>(board: string, step: Effect.Effect<A, E, LaunchBoard | TerminalBoard | Endpoint>) =>
  step.pipe(
    Effect.provide(
      Layer.mergeAll(LaunchBoard.cli(board), TerminalBoard.cli(board), Endpoint.probe).pipe(
        Layer.provide(BunServices.layer)
      )
    ),
    Effect.match({ onSuccess: (answer) => ({ answer }), onFailure: (error) => ({ error }) }),
    Effect.runPromise
  )

/** A task's thread as `board --json read` gives it. */
const thread = (state: string, labels: Record<string, string>) =>
  JSON.stringify({
    message: {
      id: "77",
      channel: "proj",
      text: "Fix it",
      re: null,
      labels,
      by: { actor: "owner", principal: "owner", profile: null },
      createdAt: "2026-12-07T08:00:00.000Z",
      editedAt: null,
      deleted: false,
      task: { state, owner: null, by: null, for: null, blocked: null, result: null, reason: null, needs: [] }
    },
    replies: []
  })

describe("LaunchBoard.cli and TerminalBoard.cli", () => {
  test("the board CLI runs as the launch's profile, on its Board; what they answer read", async () => {
    const dir = tempDir("launch-board-")
    dirs.push(dir)
    const log = Path.join(dir, "log")
    const script = (name: string, body: string) => {
      const file = Path.join(dir, name)
      Fs.writeFileSync(
        file,
        `#!/bin/bash\nprintf '%s\\n' "\${BOARD_PROFILE:-owner=$BOARD_OWNER} $BOARD_URL ${name} $*" >> ${JSON.stringify(log)}\n${body}\n`,
        { mode: 0o755 }
      )
      return file
    }
    const cli = script(
      "board",
      `case "$3" in
  proj) echo '{"cursor":"c-9"}' ;;
  77) echo '${thread("ready", { pane: "block:w" })}' ;;
  78) echo '${thread("waiting", { pane: "not-a-pane" })}' ;;
  79) echo '[]' ;;
  *) [[ $1 == label ]] && exit 0; echo "no such message" >&2; exit 1 ;;
esac`
    )
    const at: Where = { board: "http://board.test/api/board", profile: Option.some(Profile.make("proj-lead")) }
    const board = <A, E>(step: (board: LaunchBoard["Service"]) => Effect.Effect<A, E>) =>
      use(cli, Effect.flatMap(LaunchBoard, step))
    expect(await board((board) => board.cursor(at, Channel.make("proj")))).toEqual({
      answer: Option.some(Cursor.make("c-9"))
    })
    expect(await board((board) => board.task(at, BoardId.make("77")))).toEqual({
      answer: {
        channel: Channel.make("proj"),
        text: "Fix it",
        parked: false,
        pane: Option.some("block:w"),
        claimant: Option.none()
      }
    })
    expect(await board((board) => board.task(at, BoardId.make("78")))).toEqual({
      answer: {
        channel: Channel.make("proj"),
        text: "Fix it",
        parked: true,
        pane: Option.none(),
        claimant: Option.none()
      }
    })
    expect(await board((board) => board.task(at, BoardId.make("79")))).toMatchObject({
      error: { message: "board read 79 answered something other than a message" }
    })
    expect(await board((board) => board.task(at, BoardId.make("80")))).toMatchObject({
      error: { message: "board read failed (1): no such message" }
    })
    expect(await board((board) => board.label(at, BoardId.make("77"), "block:w", ["later"]))).toEqual({
      answer: undefined
    })
    // No profile: the environment's, else the director's, said so that the board CLI lets an agent's launch write.
    const before = process.env.BOARD_PROFILE
    process.env.BOARD_PROFILE = "owner"
    await board((board) => board.cursor({ ...at, profile: Option.none() }, Channel.make("proj")))
    delete process.env.BOARD_PROFILE
    await board((board) => board.label({ ...at, profile: Option.none() }, BoardId.make("77"), "block:w", []))
    if (before === undefined) delete process.env.BOARD_PROFILE
    else process.env.BOARD_PROFILE = before
    expect(Fs.readFileSync(log, "utf8").trimEnd().split("\n")).toEqual([
      "proj-lead http://board.test/api/board board --json read proj",
      "proj-lead http://board.test/api/board board --json read 77",
      "proj-lead http://board.test/api/board board --json read 78",
      "proj-lead http://board.test/api/board board --json read 79",
      "proj-lead http://board.test/api/board board --json read 80",
      "proj-lead http://board.test/api/board board label 77 pane=block:w --unset later",
      "owner http://board.test/api/board board --json read proj",
      "owner=1 http://board.test/api/board board label 77 pane=block:w"
    ])
  })

  test("a command that cannot be run is a refusal naming it, not an exit status", async () => {
    const missing = "/nonexistent/board"
    const at: Where = { board: "http://board.test/api/board", profile: Option.none() }
    expect(
      await use(
        missing,
        Effect.flatMap(LaunchBoard, (board) => board.task(at, BoardId.make("77")))
      )
    ).toMatchObject({
      error: { _tag: "LaunchError", message: "board --json read 77 could not be run" }
    })
    expect(
      await use(
        missing,
        Effect.flatMap(LaunchBoard, (board) => board.cursor(at, Channel.make("proj")))
      )
    ).toEqual({
      answer: Option.none()
    })
  })
})

describe("Endpoint.probe", () => {
  test("the endpoint is up when a call with no token is refused (401), and only then", async () => {
    const up = (url: string) =>
      use(
        "board",
        Effect.flatMap(Endpoint, (endpoint) => endpoint.up(url))
      )
    // Each answer in turn, the last for the rest.
    let statuses = [401]
    let posts = 0
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        posts += request.method === "POST" ? 1 : 0
        const status = statuses.length > 1 ? (statuses.shift() ?? 401) : (statuses[0] ?? 401)
        return new Response(null, { status })
      }
    })
    const url = `http://127.0.0.1:${server.port}/mcp`
    try {
      expect(await up(url)).toEqual({ answer: true })
      statuses = [200]
      expect(await up(url)).toEqual({ answer: false })
      expect(posts).toBe(2)
      // A restarting app's 503 is tried again.
      statuses = [503, 401]
      expect(await up(url)).toEqual({ answer: true })
      expect(posts).toBe(4)
    } finally {
      await server.stop(true)
    }
    // Nothing listening: five tries a second apart, then down.
    const started = Date.now()
    expect(await up(url)).toEqual({ answer: false })
    expect(Date.now() - started).toBeGreaterThanOrEqual(4000)
  }, 15_000)
})
