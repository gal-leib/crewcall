/** The app's settings, one section under another. */
import { Schema } from "effect"
import { Head } from "effect/ui"
import { Html } from "effect/ui/html"
import { AppRoute } from "../routes.ts"
import { ModelsPage } from "./ModelsPage.ts"

export const SettingsPage = Html.component({
  name: "SettingsPage",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: () => null,
  head: () => [Head.title("Settings")],
  view: (h) =>
    h.div.children(
      h.div.class("masthead page").children(
        h.a
          .class("back")
          .attr("href", AppRoute.Today.href({ search: {} }))
          .children("‹ Today"),
        h.h1.class("headline").children("Settings")
      ),
      ModelsPage(h, { key: "models" })
    )
})
