/**
 * The root: the route, the frame around every screen, and the page for the
 * route. On Mac/iPad a bar with Today and Projects; on a phone, Today and
 * Projects are tabs at the bottom and the other screens open full width.
 * Settings is a link at the end of the top bar, apart from the two.
 */
import { cardsOf } from "@orchestration/core/Today"
import { Layer, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Head, Router, UiSchema } from "effect/ui"
import { Html, HtmlHead } from "effect/ui/html"
import { heldTasks, SendOwnerAction, TabStorage } from "./actions.ts"
import { Outbox, OutboxBar } from "./outbox.ts"
import { ReturnToTask, ShareFile } from "./pages/FilePage.ts"
import { NewProjectPage } from "./pages/NewProjectPage.ts"
import { ProjectPage } from "./pages/ProjectPage.ts"
import { ProjectsPage } from "./pages/ProjectsPage.ts"
import { SettingsPage } from "./pages/SettingsPage.ts"
import { TaskPage } from "./pages/TaskPage.ts"
import { TodayPage } from "./pages/TodayPage.ts"
import {
  ChangeLead,
  ChangeProject,
  CreateProject,
  GetFileText,
  GetFolders,
  GetLead,
  GetLevels,
  GetPrograms,
  GetProject,
  GetRexLink,
  GetTask,
  LookProject,
  SaveLevels,
  SentAsks,
  TodayLive
} from "./queries.ts"
import { AppRoute } from "./routes.ts"
import { dateline } from "./ui.ts"

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute }
})

const Section = Schema.Literals(["today", "projects", "settings"])
type Section = typeof Section.Type

const sectionOf = (route: AppRoute): Section =>
  AppRoute.match(route, {
    Today: (): Section => "today",
    NotFound: (): Section => "today",
    Settings: (): Section => "settings",
    Models: (): Section => "settings",
    Projects: (): Section => "projects",
    NewProject: (): Section => "projects",
    Project: (): Section => "projects",
    Ask: (): Section => "projects",
    Task: (): Section => "projects",
    File: (): Section => "projects"
  })

// Today and Projects are the phone's tabs; other screens have a back link.
const isTab = (route: AppRoute) => route._tag === "Today" || route._tag === "Projects"

// The phone's tabs. Today's badge counts what waits on the director, less what they have
// just answered and can still undo.
const Tabs = Html.component({
  name: "Tabs",
  props: Schema.Struct({ section: Section }),
  model: Schema.Null,
  message: UiSchema.TaggedEnum({}),
  queries: { today: { query: TodayLive, args: () => ({}) } },
  reads: { outbox: Outbox }
}).make({
  init: () => null,
  update: {},
  view: (h) => {
    const held = heldTasks(h.reads.outbox)
    const today = AsyncResult.isSuccess(h.queries.today) ? h.queries.today.value : null
    const owner = today === null ? 0 : cardsOf(today.asks.filter((ask) => !held.has(ask.id))).length
    const current = (s: Section) => (h.props.section === s ? "page" : "false")
    return h.nav
      .class("tabs phone-only")
      .attr("aria-label", "Sections")
      .children(
        h.a
          .class("tab")
          .attr("href", AppRoute.Today.href({ search: {} }))
          .attr("aria-current", current("today"))
          .children("Today", owner > 0 && h.span.class("badge").children(String(owner))),
        h.a
          .class("tab")
          .attr("href", AppRoute.Projects.href())
          .attr("aria-current", current("projects"))
          .children("Projects")
      )
  }
})

export const AppNoDeps = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({ route: AppRoute }),
  message: AppMessage,
  queries: { today: { query: TodayLive, args: () => ({}) } }
}).make({
  init: ($) => ({ route: $.props.route }),
  update: {
    ChangedRoute: ($, { route }) => $.set({ route })
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route }))
  ],
  head: () => [Head.titleTemplate((title) => `${title} · Board`), HtmlHead.lang("en")],
  view: (h, { route }) => {
    const today = AsyncResult.isSuccess(h.queries.today) ? h.queries.today.value : null
    const date = today === null ? "" : dateline(today.generatedAt)
    const section = sectionOf(route)
    const current = (s: Section) => (section === s ? "page" : "false")
    const settings = h.a
      .class("nav-link settings-link")
      .attr("href", AppRoute.Settings.href())
      .attr("aria-current", current("settings"))
      .children("Settings")
    // One page for a task and its files, so a note they are writing goes with them from one to the other.
    const task = (id: string, file = Option.none<string>()) => TaskPage(h, { key: `task-${id}`, props: { id, file } })
    // The Outbox holds each action for its undo window, above every page, so
    // moving between pages keeps it; its bar shows on every page.
    return Outbox(h, {
      key: "outbox",
      view: () =>
        h.div.class("app daily").children(
          h.header.class("bar wide-only").children(
            h.a
              .class("brand")
              .attr("href", AppRoute.Today.href({ search: {} }))
              .children("Board"),
            h.nav.children(
              h.a
                .class("nav-link")
                .attr("href", AppRoute.Today.href({ search: {} }))
                .attr("aria-current", current("today"))
                .children("Today"),
              h.a
                .class("nav-link")
                .attr("href", AppRoute.Projects.href())
                .attr("aria-current", current("projects"))
                .children("Projects")
            ),
            h.div.class("date").children(date),
            settings
          ),
          isTab(route) &&
            h.header
              .class("phone-bar phone-only")
              .children(h.span.class("brand").children("Board"), h.span.class("date").children(date), settings),
          h.main
            .attr("tabindex", "-1")
            .class("view")
            .children(
              today?.disconnected &&
                h.p
                  .class("disconnected")
                  .attr("role", "status")
                  .children("Updates paused · Showing the last Board snapshot. Reconnecting…"),
              AppRoute.match(route, {
                Today: (route) =>
                  TodayPage(h, { key: AppRoute.printPath(route), props: { open: route.search.open ?? null } }),
                Projects: (route) => ProjectsPage(h, { key: AppRoute.printPath(route) }),
                NewProject: (route) => NewProjectPage(h, { key: AppRoute.printPath(route) }),
                Project: (route) =>
                  ProjectPage(h, { key: AppRoute.printPath(route), props: { channel: route.params.channel } }),
                Settings: (route) => SettingsPage(h, { key: AppRoute.printPath(route) }),
                Models: (route) => SettingsPage(h, { key: AppRoute.printPath(route) }),
                Ask: ({ params }) => task(params.id),
                Task: ({ params }) => task(params.id),
                File: ({ params }) => task(params.id, Option.some(params.file)),
                NotFound: () =>
                  h.div.class("loading").children(
                    h.p.children("Nothing here. "),
                    h.a
                      .class("link")
                      .attr("href", AppRoute.Today.href({ search: {} }))
                      .children("Back to Today")
                  )
              })
            ),
          // The undo bar sits above the phone tabs; both stay at the bottom.
          h.footer
            .class("foot")
            // A task and its files have the undo bar in a foot of their own, with the answer bar or the note box.
            .children(
              !AppRoute.isAnyOf(["Task", "Ask", "File"])(route) && OutboxBar(h, { key: "outbox-bar" }),
              isTab(route) && Tabs(h, { key: "tabs", props: { section } })
            )
        )
    })
  }
})

// Every page reads through these: one Today stream and one cache per query,
// and one record of sent asks shared by the stream and the send.
export const App = AppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      TodayLive.layer,
      GetProject.layer,
      GetTask.layer,
      GetFileText.layer,
      ReturnToTask.layer,
      ShareFile.layer,
      GetRexLink.layer,
      LookProject.layer,
      GetLevels.layer,
      GetPrograms.layer,
      SaveLevels.layer,
      SendOwnerAction.layer,
      GetLead.layer,
      ChangeLead.layer,
      ChangeProject.layer,
      GetFolders.layer,
      CreateProject.layer,
      TabStorage
    ).pipe(Layer.provide(SentAsks.layer))
  )
)
