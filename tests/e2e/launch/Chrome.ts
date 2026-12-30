/**
 * A headless browser for the director's side of the shadow app: the system's Chrome (`/usr/bin/google-chrome`, or
 * E2E_CHROME) driven by playwright-core, which downloads none. One browser per layer, closed when its scope closes;
 * each `page` is a fresh context (no cookies, no Outbox carried over) closed with the scope that asked for it.
 *
 * A step that waits for something on the page and does not see it is the checkout's (`Mismatch`: the app does not
 * show it); one the browser itself cannot do is the suite's (`Unavailable`).
 */
import { Array, Config, Context, Effect, Layer, Option, Predicate, type Scope } from "effect"
import { type Browser, chromium, errors, type Page } from "playwright-core"
import { type E2eError, Mismatch, Unavailable } from "./Errors.ts"

/** How long a step waits for what it looks for on the page. */
export const WAIT = 20_000

/** The first line of a Playwright error's message: the rest is its call log. */
const firstLine = (cause: unknown) =>
  Option.getOrElse(
    Array.head(
      (Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)
        ? cause.message
        : String(cause)
      ).split("\n")
    ),
    () => ""
  )

/** A step in the browser: a wait that ran out is a `Mismatch` (the page does not show it), anything else `Unavailable`. */
export const step = <A>(what: string, run: () => Promise<A>): Effect.Effect<A, E2eError> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof errors.TimeoutError
        ? new Mismatch({ message: `${what}: not on the page (${firstLine(cause)})` })
        : new Unavailable({ what, cause: firstLine(cause) })
  })

export class Chrome extends Context.Service<
  Chrome,
  {
    /** A new page at `url`, in a context of its own, until the scope closes. */
    readonly page: (url: string) => Effect.Effect<Page, E2eError, Scope.Scope>
  }
>()("e2e/Chrome") {
  static readonly layer = Layer.effect(
    Chrome,
    Effect.gen(function* () {
      const executablePath = yield* Config.String("E2E_CHROME").pipe(
        Config.withDefault("/usr/bin/google-chrome"),
        Effect.mapError((error) => new Unavailable({ what: "E2E_CHROME", cause: error.message }))
      )
      const chrome = yield* Effect.acquireRelease(
        step(`Chrome at ${executablePath}`, () => chromium.launch({ executablePath, headless: true })),
        // A close that fails leaves nothing to undo: the run's sweep ends what is left under its root.
        (browser: Browser) => Effect.ignore(step("closing Chrome", () => browser.close()))
      )
      return Chrome.of({
        page: (url) =>
          Effect.gen(function* () {
            const context = yield* Effect.acquireRelease(
              step("a browser context", () => chrome.newContext({ viewport: { width: 1400, height: 1000 } })),
              (context) => Effect.ignore(step("closing the context", () => context.close()))
            )
            const page = yield* step("a page", () => context.newPage())
            yield* step(`open ${url}`, () => page.goto(url, { waitUntil: "domcontentloaded" }))
            return page
          })
      })
    })
  )
}
