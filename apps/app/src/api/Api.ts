/**
 * The Board app's HTTP API, shared by the server and the browser client.
 * `pages` reads; `actions` holds the director's one write to the Board: a reply (or, for Tell the
 * lead, a new thread) that the lead acts on. `models` is what new workers run on, a file of this machine's.
 * `leads` stops and starts a project's lead, on this machine.
 */
import { ActionRejected, ActionStale, SendAction, Sent } from "@orchestration/core/ActionRequest"
import { BoardError } from "@orchestration/core/BoardError"
import { LeadAction, LeadState } from "@orchestration/core/LeadState"
import { Levels, Program, Save } from "@orchestration/core/Levels"
import { NotFound, ProjectPage, TaskPage } from "@orchestration/core/Pages"
import { Pane, RexLink } from "@orchestration/core/Pane"
import { Today } from "@orchestration/core/Today"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"

// What opening a project's page answers: the director's visit before this one, on any device (null on the first), and this one.
export const Looked = Schema.Struct({ previous: Schema.NullOr(Schema.String), at: Schema.String })
export type Looked = typeof Looked.Type

const lead = { channel: Schema.String, lead: Schema.String }

/** `folder` is where the lead starts: the home folder when none. */
export const NewProject = Schema.Struct({
  name: Schema.String,
  purpose: Schema.String,
  folder: Schema.OptionFromOptionalKey(Schema.String)
})
export type NewProject = typeof NewProject.Type

export class PagesApi extends HttpApiGroup.make("pages").add(
  // What needs the director, what got done, and each project's state note.
  HttpApiEndpoint.get("today", "/api/today", {
    success: Today,
    error: BoardError
  }),
  // Today now, then again after each burst of Board events.
  HttpApiEndpoint.get("todayEvents", "/api/today/events", {
    success: HttpApiSchema.StreamSse({ data: Today, error: BoardError, keepAlive: "20 seconds" })
  }),
  // A project: its lead's note, the director's asks in it, and its work, with what changed since `since` (a day by default).
  HttpApiEndpoint.get("project", "/api/projects/:channel", {
    params: { channel: Schema.String },
    query: { since: Schema.optional(Schema.String) },
    success: ProjectPage,
    error: [BoardError, NotFound]
  }),
  // The director opened a project's page: the server keeps the time, for every device, and answers their visit before.
  HttpApiEndpoint.post("looked", "/api/projects/:channel/looked", {
    params: { channel: Schema.String },
    payload: Schema.Struct({}),
    success: Looked
  }),
  // A task or review: the lead's verdict, the submission, the brief.
  HttpApiEndpoint.get("task", "/api/tasks/:id", {
    params: { id: Schema.String },
    success: TaskPage,
    error: [BoardError, NotFound]
  }),
  // How a project's lead is: Rex and the launch say it.
  HttpApiEndpoint.get("lead", "/api/projects/:channel/lead/:lead", {
    params: lead,
    success: LeadState,
    error: BoardError
  }),
  // The repos a new project may start in: those an agent was launched in here.
  HttpApiEndpoint.get("folders", "/api/folders", { success: Schema.Array(Schema.String), error: BoardError }),
  // Its own read, so a task's page never waits on Rex.
  HttpApiEndpoint.get("rexLink", "/api/panes/:pane/link", {
    params: { pane: Pane },
    success: Schema.OptionFromNullOr(RexLink)
  })
) {}

export class ActionsApi extends HttpApiGroup.make("actions").add(
  // Answer, ask first, accept or send back, or tell the lead: one message on the Board.
  HttpApiEndpoint.post("send", "/api/actions", {
    payload: SendAction,
    success: Sent,
    error: [BoardError, NotFound, ActionRejected, ActionStale]
  }),
  HttpApiEndpoint.post("createProject", "/api/projects", {
    payload: NewProject,
    success: Schema.Struct({ channel: Schema.String }),
    error: BoardError
  }),
  HttpApiEndpoint.post("changeProject", "/api/projects/:channel", {
    params: { channel: Schema.String },
    payload: Schema.Struct({ open: Schema.Boolean, shown: Schema.String }),
    success: Schema.Void,
    error: BoardError
  }),
  HttpApiEndpoint.post("changeLead", "/api/projects/:channel/lead/:lead", {
    params: lead,
    payload: LeadAction,
    success: LeadState,
    error: BoardError
  })
) {}

export class ModelsApi extends HttpApiGroup.make("models").add(
  HttpApiEndpoint.get("levels", "/api/levels", { success: Levels, error: BoardError }),
  HttpApiEndpoint.post("save", "/api/levels", { payload: Save, success: Levels, error: BoardError }),
  // Its own read: the CLIs take about a second to list their models.
  HttpApiEndpoint.get("programs", "/api/programs", { success: Schema.Array(Program) })
) {}

export class Api extends HttpApi.make("board-app").add(PagesApi).add(ActionsApi).add(ModelsApi) {}
