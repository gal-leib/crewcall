/**
 * The app's `/files/:id/:name` route: the bytes of a file from a message on the Board. The File page draws from it,
 * Download saves it, and it is what opens at the file's own address.
 *
 * It is someone else's content served from the app's own origin, so every answer is sandboxed into an origin of its
 * own: images show, text shows as plain text, anything else downloads. An HTML page runs only in a frame, which only
 * the app may draw, and gets nothing from the network; at its own address it is plain text.
 */
import { isUtf8 } from "node:buffer"
import { Pages, PageSource } from "@orchestration/core"
import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import type { PageSaid } from "../api/PageSaid.ts"

const still = "sandbox; default-src 'none'; style-src 'unsafe-inline'"
// A page may use all its own file carries, inline or as `data:` and `blob:`, and nothing with an address elsewhere.
// `default-src` does not cover the last three: a page's base, its forms, and who frames it.
const running = [
  "sandbox allow-scripts",
  "default-src 'unsafe-inline' 'unsafe-eval' data: blob:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'"
].join("; ")

/**
 * Runs first in the page, as text: it tells the File page what the policy blocked, and hands it a tapped link, which
 * the frame may not follow. A link within the page works as it is. A page's own Back button does nothing: WebKit would
 * take the whole app back. That is a courtesy, not a wall.
 */
const tellTheApp = () => {
  history.back = history.forward = history.go = () => {}
  const say = (said: PageSaid) => window.parent.postMessage(said, "*")
  document.addEventListener("securitypolicyviolation", ({ blockedURI }) =>
    say({ _tag: "Missing", address: blockedURI })
  )
  addEventListener(
    "click",
    (event) => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null
      const address = link && URL.parse(link.getAttribute("href") ?? "", document.baseURI)
      if (!address?.protocol.startsWith("http")) return
      if (address.href.split("#")[0] === location.href.split("#")[0]) return
      event.preventDefault()
      say({ _tag: "Link", address: address.href })
    },
    true
  )
}

// After the doctype, without which the page would draw in quirks mode.
const withTelling = (html: string) =>
  html.replace(
    /^(?:\s|<!--[\s\S]*?-->)*(?:<!doctype[^>]*>)?/i,
    (start) => `${start}<script>(${tellTheApp.toString()})()</script>`
  )

const isText = (bytes: Uint8Array) => !bytes.includes(0) && isUtf8(bytes)

const shown = (file: { readonly bytes: Uint8Array; readonly type: string }, framed: boolean) => {
  const type = Pages.mediaType(file.type)
  const kind = Pages.kindOfType(type)
  const as = { body: file.bytes, inline: true, policy: still, cache: "private, max-age=3600" }
  if (kind === "image") return { ...as, type }
  if (kind === "page") {
    // Never from a cache: what the frame got must not come back at the file's own address, nor the other way round.
    const page = { ...as, cache: "no-store" }
    if (!framed) return { ...page, type: "text/plain; charset=utf-8" }
    const body = new TextEncoder().encode(withTelling(new TextDecoder().decode(file.bytes)))
    return { ...page, body, type: "text/html; charset=utf-8", policy: running }
  }
  // The Board has no type for a `.patch`, a `.sh` or a `.ts`: their bytes say they are text.
  if (kind !== "other" || isText(file.bytes)) return { ...as, type: "text/plain; charset=utf-8" }
  return { ...as, type: "application/octet-stream", inline: false }
}

// A Board that is down gets a 503 nothing caches, and a frame or tab on it reads again by itself.
const unavailable = HttpServerResponse.text("The Board is not answering. Trying again in a few seconds.", {
  status: 503,
  headers: { "retry-after": "60", refresh: "5", "cache-control": "no-store" }
})
const noSuchFile = HttpServerResponse.text("No such file.", { status: 404 })

export const Files = HttpRouter.add(
  "GET",
  "/files/:id/:name",
  Effect.gen(function* () {
    const pages = yield* PageSource
    const { id, name } = yield* HttpRouter.params
    const { headers } = yield* HttpServerRequest.HttpServerRequest
    const file = yield* pages.file(id ?? "")
    const { body, type, inline, policy, cache } = shown(file, headers["sec-fetch-dest"] === "iframe")
    return HttpServerResponse.uint8Array(body, {
      contentType: type,
      headers: {
        "cache-control": cache,
        "x-content-type-options": "nosniff",
        "content-security-policy": policy,
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name ?? "file")}`
      }
    })
  }).pipe(
    Effect.catchTag("FileError", (error) =>
      error.reason === "Unavailable"
        ? Effect.logWarning(`File ${error.id}: the Board is unavailable (${error.message})`).pipe(
            Effect.as(unavailable)
          )
        : Effect.succeed(noSuchFile)
    )
  )
)
