/** The phone's Projects tab (and the Projects link on Mac/iPad): every project in one line. */
import type { ProjectCounts } from "@orchestration/core/Today"
import { projectCounts } from "@orchestration/core/Today"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { available, Outbox } from "../outbox.ts"
import { ChangeProject, settled, TodayLive } from "../queries.ts"
import { AppRoute } from "../routes.ts"
import { capitalised, counted, countWord, Headline, ProjectRow, Section } from "../ui.ts"

/** The Projects tab's headline in words: "Four projects." and a muted count of states. */
export const projectsWords = (counts: ProjectCounts): { count: string; rest: string | null } => {
  const lower = (n: number) => countWord(n).toLowerCase()
  const parts = [
    ...(counts.stuck > 0 ? [`${lower(counts.stuck)} ${counts.stuck === 1 ? "is" : "are"} stuck`] : []),
    ...(counts.waiting > 0 ? [`${lower(counts.waiting)} wait${counts.waiting === 1 ? "s" : ""} on you`] : [])
  ]
  return {
    count:
      counts.projects === 0
        ? "No projects."
        : `${countWord(counts.projects)} project${counts.projects === 1 ? "" : "s"}.`,
    rest: parts.length === 0 ? null : `${capitalised(parts.join(", "))}.`
  }
}

const Message = UiSchema.TaggedEnum({
  Clicked: { channel: Schema.String, shown: Schema.String },
  Changed: { failed: Schema.Option(Schema.String) }
})
type Msg = typeof Message.Type

const Model = Schema.Struct({ pending: Schema.Boolean, failed: Schema.Option(Schema.String) })

export const ProjectsPage = Html.component({
  name: "ProjectsPage",
  model: Model,
  message: Message,
  reads: { outbox: Outbox },
  queries: { today: { query: TodayLive, args: () => ({}) } }
}).make({
  init: () => ({ pending: false, failed: Option.none() }),
  update: ($, message: Msg) =>
    Message.match(message, {
      Clicked: ({ channel, shown }) =>
        $.evolve({ pending: true, failed: Option.none() }).run(
          ChangeProject.make({ channel, open: true, shown }).pipe(settled((failed) => Message.Changed({ failed })))
        ),
      Changed: ({ failed }) => $.evolve({ pending: false, failed })
    }),
  head: () => [Head.title("Projects")],
  view: (h, model) =>
    AsyncResult.match(h.queries.today, {
      onInitial: () => h.div.class("loading").children("Reading the Board…"),
      onFailure: () => h.div.class("loading").children("Lost the connection to the app server."),
      onSuccess: ({ value: today }) => {
        const words = projectsWords(projectCounts(today.projects))
        return h.div.children(
          h.div
            .class("masthead today")
            .children(
              h.div.class("projects").children(Headline(h, { mark: null, plain: words.count, rest: words.rest }))
            ),
          h.div.class("columns today").children(
            h.section.class("main").children(
              h.a.class("button new-link").attr("href", AppRoute.NewProject.href()).children("New project"),
              today.projects.map((project) => ProjectRow(h, available(project, h.reads.outbox), today.generatedAt)),
              Option.isSome(model.failed) &&
                h.p.class("prose stuck").attr("role", "alert").children(model.failed.value),
              (today.closed ?? []).length > 0 &&
                Section(
                  h,
                  "Closed",
                  null,
                  (today.closed ?? []).map(({ channel, shown, questions }) =>
                    h.div
                      .key(channel)
                      .class("closed-row")
                      .children(
                        h.p
                          .class("prose")
                          .children(
                            questions === 0
                              ? channel
                              : `${channel} · ${counted(questions, "question waits", "questions wait")}`
                          ),
                        h.button
                          .attr("type", "button")
                          .class("button")
                          .disabled(model.pending)
                          .on("click", Message.Clicked({ channel, shown }))
                          .children("Open again")
                      )
                  )
                )
            )
          )
        )
      }
    })
})
