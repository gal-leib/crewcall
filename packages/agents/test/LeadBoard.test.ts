/**
 * LeadBoard's writes after a Board restart: a refused token is answered with a new client, and the write is made
 * again through it, not through the refused one.
 */
import { describe, expect, test } from "bun:test"
import type { Board as BoardClient } from "@vercel/board"
import { Effect } from "effect"
import { message } from "../../core/test/fixtures.ts"
import { LeadBoard } from "../src/LeadBoard.ts"

describe("LeadBoard", () => {
  test("a write refused after a restart is made again through a new client", async () => {
    const writes: Array<string> = []
    const clients = ["old", "new"]
    const connect = () => {
      const token = clients.shift() ?? "none"
      return {
        reply: async (id: string) => {
          writes.push(`${token} reply`)
          if (token === "old") throw Object.assign(new Error("invalid token"), { code: "unauthorized" })
          return message({ id: "9", re: id })
        }
      } as unknown as BoardClient
    }
    const lead = LeadBoard.make(connect, "demo-lead")
    expect((await Effect.runPromise(lead.reply("5", "Started.", "key-1"))).id).toBe("9")
    expect(writes).toEqual(["old reply", "new reply"])
  })

  test("a new client that cannot be made is the write's failure, a BoardError", async () => {
    let made = 0
    const connect = () => {
      if (made++ > 0) throw new Error("cannot read the Board's token")
      return {
        reply: async () => {
          throw Object.assign(new Error("invalid token"), { code: "unauthorized" })
        }
      } as unknown as BoardClient
    }
    const error = await Effect.runPromise(Effect.flip(LeadBoard.make(connect, "demo-lead").reply("5", "x", "key-2")))
    expect(error).toMatchObject({ _tag: "BoardError", operation: "reconnect" })
  })
})
