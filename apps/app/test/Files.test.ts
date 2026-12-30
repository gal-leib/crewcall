/** The `/files/:id/:name` route over a stand-in PageSource. */
import { afterAll, describe, expect, test } from "bun:test"
import { FileError, type FileFailure, PageSource } from "@orchestration/core"
import { Effect, Layer, Stream } from "effect"
import { HttpRouter } from "effect/http"
import { Files } from "../src/server/Files.ts"

const files: Record<string, { bytes: Uint8Array; type: string } | FileFailure> = {
  att_text: { bytes: new TextEncoder().encode("sample notes"), type: "text/markdown" },
  att_page: { bytes: new TextEncoder().encode("<!doctype html>\n<p>sample page</p>"), type: "text/html" },
  att_script: { bytes: new TextEncoder().encode("echo é\n"), type: "application/octet-stream" },
  att_archive: { bytes: new Uint8Array([0x1f, 0x8b, 8, 0]), type: "application/octet-stream" },
  att_drawing: { bytes: new TextEncoder().encode("<svg/>"), type: "image/svg+xml" },
  att_gone: "Missing",
  att_outage: "Unavailable"
}

const pages = Layer.succeed(PageSource)({
  today: Effect.die("unused"),
  watchToday: Stream.die("unused"),
  project: () => Effect.die("unused"),
  task: () => Effect.die("unused"),
  file: (id) => {
    const found = files[id] ?? "Missing"
    return typeof found === "string"
      ? Effect.fail(new FileError({ id, reason: found, message: `sample ${found}` }))
      : Effect.succeed(found)
  }
})

const { handler, dispose } = HttpRouter.toWebHandler(Files.pipe(Layer.provideMerge(pages)), { disableLogger: true })
afterAll(() => dispose())

const get = (id: string, headers: Record<string, string> = {}) =>
  handler(new Request(`http://127.0.0.1:4180/files/${id}/notes.md`, { headers }))
const policyOf = (response: Response) => (response.headers.get("content-security-policy") ?? "").split("; ")

describe("the file route", () => {
  test("a file is served as plain text, sandboxed, with its name", async () => {
    const response = await get("att_text")
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("sample notes")
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8")
    expect(response.headers.get("cache-control")).toBe("private, max-age=3600")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("content-security-policy")).toContain("sandbox")
    expect(response.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''notes.md")
  })

  test("a page runs only in a frame, in an origin of its own and with nothing from the network", async () => {
    const framed = await get("att_page", { "sec-fetch-dest": "iframe" })
    expect(framed.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(await framed.text()).toMatch(/^<!doctype html><script>[^]*<\/script>\n<p>sample page<\/p>$/)
    const policy = policyOf(framed)
    expect(policy).toContain("sandbox allow-scripts")
    expect(policy).toContain("default-src 'unsafe-inline' 'unsafe-eval' data: blob:")
    expect(policy).toContain("frame-ancestors 'self'")
    expect(policy.join(" ")).not.toMatch(/https?:|\*|allow-same-origin/)
    expect(framed.headers.get("cache-control")).toBe("no-store")
  })

  test.each([{}, { "sec-fetch-dest": "document" }, { "sec-fetch-dest": "empty" }])(
    "a page at its own address is plain text, from no cache (%o)",
    async (headers) => {
      const direct = await get("att_page", headers)
      expect(direct.headers.get("content-type")).toBe("text/plain; charset=utf-8")
      expect(await direct.text()).toBe("<!doctype html>\n<p>sample page</p>")
      expect(policyOf(direct)).toContain("sandbox")
      expect(direct.headers.get("cache-control")).toBe("no-store")
    }
  )

  test("a file the Board has no type for shows when its bytes are text, and downloads when not", async () => {
    const script = await get("att_script")
    expect(script.headers.get("content-type")).toBe("text/plain; charset=utf-8")
    const archive = await get("att_archive")
    expect(archive.headers.get("content-type")).toBe("application/octet-stream")
    expect(archive.headers.get("content-disposition")).toStartWith("attachment")
  })

  test("a drawing shows as an image, its scripts off", async () => {
    const drawing = await get("att_drawing")
    expect(drawing.headers.get("content-type")).toBe("image/svg+xml")
    expect(policyOf(drawing)).toContain("sandbox")
  })

  test("a missing file is a 404", async () => {
    const response = await get("att_gone")
    expect(response.status).toBe(404)
    expect(await response.text()).toBe("No such file.")
  })

  test("a Board that is down is a 503 to try again, never cached", async () => {
    const response = await get("att_outage")
    expect(response.status).toBe(503)
    expect(response.headers.get("retry-after")).toBe("60")
    expect(response.headers.get("cache-control")).toBe("no-store")
  })
})
