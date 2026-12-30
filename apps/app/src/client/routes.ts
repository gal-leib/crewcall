/**
 * The app's URLs. Today keeps the ask that is open in place in `?open=`.
 */
import { Schema } from "effect"
import { Route } from "effect/ui"

export const AppRoute = Route.union({
  Today: Route.make("/", { search: { open: Schema.optional(Schema.String) } }),
  Projects: Route.make("/projects"),
  // Not under /projects, where every name is a project's.
  NewProject: Route.make("/new-project"),
  Project: Route.make("/projects/:channel", { params: { channel: Schema.String } }),
  Settings: Route.make("/settings"),
  // The Models page's old address: Settings, where its section is first.
  Models: Route.make("/models"),
  // Old links to an ask: its task's page.
  Ask: Route.make("/asks/:id", { params: { id: Schema.String } }),
  Task: Route.make("/tasks/:id", { params: { id: Schema.String } }),
  File: Route.make("/tasks/:id/files/:file", { params: { id: Schema.String, file: Schema.String } }),
  NotFound: Route.make("/*")
})
export type AppRoute = typeof AppRoute.Type
