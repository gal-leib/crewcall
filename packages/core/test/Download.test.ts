/**
 * An attachment's download tells a missing file from a Board that is down. The stand-in handle throws what
 * the SDK throws: its own `BoardError` with the Board's status, or fetch's error with none.
 */
import { describe, expect, test } from "bun:test"
import { type Board as BoardClient, BoardError as SdkBoardError } from "@vercel/board"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { Board } from "../src/Board.ts"

const clientWith = (download: (id: string, options?: { signal?: AbortSignal }) => Promise<Response>) => {
  const handle = { download, as: () => handle }
  return handle as unknown as BoardClient
}

const failure = (thrown: unknown) =>
  Effect.runPromise(
    Board.make(
      clientWith(async () => {
        throw thrown
      })
    )
      .download("att_sample")
      .pipe(Effect.flip)
  )

describe("Board.download", () => {
  test.each([
    ["attachment_not_found", 404, "Missing"],
    ["forbidden", 403, "Missing"],
    ["http_error", 404, "Unavailable"],
    ["http_error", 408, "Unavailable"],
    ["rate_limited", 429, "Unavailable"],
    ["http_error", 502, "Unavailable"],
    ["unavailable", 503, "Unavailable"]
  ] as const)("a %s %d is %s", async (code, status, reason) => {
    const error = await failure(new SdkBoardError(code, `sample ${code}`, status))
    expect(error).toMatchObject({ _tag: "FileError", id: "att_sample", reason })
  })

  test("a Board that does not answer at all is Unavailable", async () => {
    expect((await failure(new TypeError("fetch failed: connection refused"))).reason).toBe("Unavailable")
  })

  test("a token the Board still refuses after a reconnect is the app's trouble, Unavailable", async () => {
    let reconnects = 0
    const unauthorized = clientWith(async () => {
      throw new SdkBoardError("unauthorized", "token expired", 401)
    })
    const board = Board.make(unauthorized, () => {
      reconnects++
      return unauthorized
    })
    const error = await Effect.runPromise(board.download("att_sample").pipe(Effect.flip))
    expect(reconnects).toBe(1)
    expect(error.reason).toBe("Unavailable")
  })

  test("a Board that holds the connection without answering is Unavailable after 30 s, and the request aborted", async () => {
    let aborted = false
    const silent = clientWith(
      (_id, options) =>
        new Promise((_, reject) =>
          options?.signal?.addEventListener("abort", () => {
            aborted = true
            reject(new Error("aborted"))
          })
        )
    )
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Board.make(silent).download("att_sample").pipe(Effect.flip, Effect.forkChild)
        yield* TestClock.adjust("30 seconds")
        return yield* Fiber.join(fiber)
      }).pipe(Effect.provide(TestClock.layer()))
    )
    expect(error.reason).toBe("Unavailable")
    expect(aborted).toBe(true)
  })

  test("a file comes back with its bytes and type", async () => {
    const client = clientWith(async () => new Response("sample text", { headers: { "content-type": "text/plain" } }))
    const file = await Effect.runPromise(Board.make(client).download("att_sample"))
    expect(new TextDecoder().decode(file.bytes)).toBe("sample text")
    expect(file.type).toBe("text/plain")
  })
})
