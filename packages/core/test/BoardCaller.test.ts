import { expect, test } from "bun:test"
import { Effect } from "effect"
import { boardCaller } from "../src/Board.ts"

const caller = (url: string | undefined, connect: () => number) => {
  const before = process.env.BOARD_URL
  if (url === undefined) delete process.env.BOARD_URL
  else process.env.BOARD_URL = url
  try {
    return boardCaller(0, connect)
  } finally {
    if (before === undefined) delete process.env.BOARD_URL
    else process.env.BOARD_URL = before
  }
}

test("a token gap after refusal fails the write and only the next request reconnects", async () => {
  let connections = 0
  const board = caller("http://127.0.0.1:1234/api/board", () => ++connections)
  const writes: Array<number> = []
  const post = board.call("post", async (handle) => {
    writes.push(handle)
    throw Object.assign(new Error("refused"), { code: handle === 0 ? "unauthorized" : "no_project" })
  })
  expect((await Effect.runPromise(Effect.flip(post))).code).toBe("no_project")
  expect(connections).toBe(1)
  const read = board.call("head", async (handle) => handle)
  expect(await Effect.runPromise(Effect.all([read, read], { concurrency: "unbounded" }))).toEqual([2, 2])
  expect(writes).toEqual([0, 1])
})

test("a late missing-token failure cannot invalidate the replacement", async () => {
  let connections = 0
  const board = caller("http://[::1]:1234", () => ++connections)
  const pending = Promise.withResolvers<number>()
  const started = Promise.withResolvers<void>()
  const late = Effect.runPromise(
    Effect.flip(
      board.call("head", () => {
        started.resolve()
        return pending.promise
      })
    )
  )
  await started.promise
  const failed = board.call("head", async () => {
    throw Object.assign(new Error("refused"), { code: "no_project" })
  })
  await Effect.runPromise(Effect.flip(failed))
  const read = board.call("head", async (handle) => handle)
  expect(await Effect.runPromise(read)).toBe(1)
  pending.reject({ code: "no_project" })
  expect((await late).code).toBe("no_project")
  expect(await Effect.runPromise(read)).toBe(1)
})

test("missing configuration makes one attempt per call and only replaces explicit loopback clients", async () => {
  for (const url of [undefined, "http://[invalid", "https://localhost.example.org", "http://localhost"]) {
    let connections = 0
    const board = caller(url, () => ++connections)
    const attempts: Array<number> = []
    const write = board.call("post", async (handle) => {
      attempts.push(handle)
      throw Object.assign(new Error("refused"), { code: "no_project" })
    })
    for (let i = 0; i < 2; i++) expect((await Effect.runPromise(Effect.flip(write))).code).toBe("no_project")
    expect(attempts).toEqual(url === "http://localhost" ? [0, 1] : [0, 0])
  }
})
