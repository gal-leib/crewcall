/**
 * The page (at every client route) and its assets. The client is bundled with Bun.build when the
 * server starts, and kept in memory.
 */
import { Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"

class BuildError extends Schema.TaggedError<BuildError>()("BuildError", {
  message: Schema.String
}) {}

const clientDir = new URL("../client/", import.meta.url)

const bundle = Effect.tryPromise({
  try: async () => {
    const result = await Bun.build({
      entrypoints: [new URL("main.ts", clientDir).pathname],
      target: "browser",
      minify: true,
      sourcemap: "none"
    })
    if (!result.success) throw new Error(result.logs.map((log) => log.message).join("\n"))
    const [output] = result.outputs
    if (!output) throw new Error("the client bundle has no output")
    return await output.text()
  },
  catch: (cause) => new BuildError({ message: cause instanceof Error ? cause.message : String(cause) })
})

const read = (name: string) =>
  Effect.tryPromise({
    try: () => Bun.file(new URL(name, clientDir)).text(),
    catch: (cause) => new BuildError({ message: `reading ${name}: ${String(cause)}` })
  })

const readBytes = (name: string) =>
  Effect.tryPromise({
    try: async () => new Uint8Array(await Bun.file(new URL(name, clientDir)).arrayBuffer()),
    catch: (cause) => new BuildError({ message: `reading ${name}: ${String(cause)}` })
  })

const noStore = { "cache-control": "no-store" }
const javascript = { contentType: "text/javascript; charset=utf-8", headers: noStore }
const gzipped = { ...javascript, headers: { ...noStore, "content-encoding": "gzip" } }
// The Home Screen's files change only with a release: a day is plenty.
const day = { "cache-control": "public, max-age=86400" }

// The Home Screen app: its manifest and its mark.
const pwa = [
  ["/hills.svg", "hills.svg", "image/svg+xml"],
  ["/manifest.webmanifest", "pwa/manifest.webmanifest", "application/manifest+json"],
  ["/icons/icon.svg", "pwa/icon.svg", "image/svg+xml"],
  ["/icons/icon-180.png", "pwa/icon-180.png", "image/png"],
  ["/icons/icon-192.png", "pwa/icon-192.png", "image/png"],
  ["/icons/icon-512.png", "pwa/icon-512.png", "image/png"]
] as const

export const ClientAssets = {
  routes: Layer.unwrap(
    Effect.gen(function* () {
      const assets = [bundle, read("styles.css"), read("index.html")] as const
      const [script, styles, page] = yield* Effect.all(assets, { concurrency: "unbounded" })
      const files = yield* Effect.forEach(pwa, ([path, name, contentType]) =>
        Effect.map(readBytes(name), (bytes) =>
          HttpRouter.add("GET", path, HttpServerResponse.uint8Array(bytes, { contentType, headers: day }))
        )
      )
      const bundled = Bun.gzipSync(script)
      yield* Effect.logInfo(`Client bundle: ${Math.round(bundled.length / 1024)} KiB gzipped`)
      const html = HttpServerResponse.text(page, {
        contentType: "text/html; charset=utf-8",
        // An attached page in its frame cannot leave for another site, nor draw the app inside itself.
        headers: { ...noStore, "content-security-policy": "frame-src 'self'; frame-ancestors 'none'" }
      })
      return Layer.mergeAll(
        // The client routes: each serves the page, and the client reads the URL.
        HttpRouter.add("GET", "/", html),
        HttpRouter.add("GET", "/projects", html),
        HttpRouter.add("GET", "/new-project", html),
        HttpRouter.add("GET", "/settings", html),
        HttpRouter.add("GET", "/models", html),
        HttpRouter.add("GET", "/projects/:channel", html),
        HttpRouter.add("GET", "/asks/:id", html),
        HttpRouter.add("GET", "/tasks/:id", html),
        HttpRouter.add("GET", "/tasks/:id/files/:file", html),
        HttpRouter.add("GET", "/app.js", HttpServerResponse.uint8Array(bundled, gzipped)),
        HttpRouter.add(
          "GET",
          "/app.css",
          HttpServerResponse.text(styles, { contentType: "text/css; charset=utf-8", headers: noStore })
        ),
        ...files
      )
    })
  )
}
