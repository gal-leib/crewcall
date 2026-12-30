/** The browser entry: mounts the app with the platform Layers only. */
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Router } from "effect/ui"
import { BrowserHost, BrowserRouter } from "effect/ui/html"
import { App } from "./App.ts"
import { guardCardTaps } from "./cardTaps.ts"
import { AppRoute } from "./routes.ts"

const root = document.getElementById("app")
if (!root) throw new Error("no #app element")

BrowserHost.mount(App, Router.props(AppRoute), root).pipe(
  Layer.provide(
    Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.sync(() => guardCardTaps(root)),
        (dispose) => Effect.sync(dispose)
      )
    )
  ),
  Layer.provide([BrowserRouter.layer({ routes: AppRoute }), FetchHttpClient.layer]),
  Layer.launch,
  Effect.runFork
)
