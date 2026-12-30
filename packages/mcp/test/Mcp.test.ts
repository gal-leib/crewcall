import { expect, test } from "bun:test"
import { Cause, ConfigProvider, Effect, Exit, Option, Stream } from "effect"
import { Headers, HttpServerResponse } from "effect/http"
import { endSubscription, listenerConfig } from "../src/Mcp.ts"

test("an MCP port enables the endpoint only with a Board address", async () => {
  const read = (env: Record<string, string>) =>
    Effect.runPromiseExit(listenerConfig.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))))
  expect(await read({})).toEqual(Exit.succeed(Option.none()))
  expect(await read({ MCP_PORT: "4181", BOARD_URL: "http://board.example/api/board" })).toEqual(
    Exit.succeed(Option.some({ port: 4181, board: "http://board.example/api/board" }))
  )
  for (const env of [{ MCP_PORT: "4181" }, { MCP_PORT: "4181", BOARD_URL: " " }]) {
    const exit = await read(env)
    expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain("BOARD_URL")
  }
})

test("a late subscription ends even when shutdown already started", async () => {
  const headers = Headers.fromInput({ "mcp-protocol-version": "2026-07-28", "mcp-method": "subscriptions/listen" })
  const response = HttpServerResponse.stream(Stream.fromEffect(Effect.never), { contentType: "text/event-stream" })
  const ended = endSubscription(headers, response, Effect.void)
  expect(await HttpServerResponse.toWeb(ended).text()).toBe("")
})

test("shutdown preserves finite tool streams and ignores 2025 routing hints", async () => {
  for (const [version, method] of [
    ["2026-07-28", "tools/call"],
    ["2025-11-25", "subscriptions/listen"],
    ["2025-06-18", "subscriptions/listen"]
  ] as const) {
    const headers = Headers.fromInput({ "mcp-protocol-version": version, "mcp-method": method })
    const result = "data: result\n\n"
    const stream = Stream.fromEffect(Effect.as(Effect.yieldNow, new TextEncoder().encode(result)))
    const response = HttpServerResponse.stream(stream, { contentType: "text/event-stream" })
    const finite = endSubscription(headers, response, Effect.void)
    expect(finite).toBe(response)
    expect(await HttpServerResponse.toWeb(finite).text()).toBe(result)
  }
})
