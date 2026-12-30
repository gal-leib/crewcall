/** New project: a name, a line on what it is for and a folder. Its lead starts in a tab of its own. */
import { channelNamed } from "@orchestration/core/Ids"
import { Option, Schema, String } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { CreateProject, GetFolders, lastRead, settled } from "../queries.ts"
import { AppRoute } from "../routes.ts"

const Message = UiSchema.TaggedEnum({
  Named: { name: Schema.String },
  Described: { purpose: Schema.String },
  Picked: { folder: Schema.String },
  Clicked: {},
  Changed: { failed: Schema.Option(Schema.String) }
})
type Msg = typeof Message.Type

const Model = Schema.Struct({
  name: Schema.String,
  purpose: Schema.String,
  folder: Schema.String,
  pending: Schema.Boolean,
  failed: Schema.Option(Schema.String)
})

export const NewProjectPage = Html.component({
  name: "NewProjectPage",
  model: Model,
  message: Message,
  queries: { folders: { query: GetFolders, args: () => ({}) } }
}).make({
  init: () => ({ name: "", purpose: "", folder: "", pending: false, failed: Option.none() }),
  update: ($, message: Msg) =>
    Message.match(message, {
      Named: ({ name }) => $.evolve({ name, failed: Option.none() }),
      Described: ({ purpose }) => $.evolve({ purpose }),
      Picked: ({ folder }) => $.evolve({ folder }),
      Clicked: () => {
        const { name, purpose, folder } = $.model
        return $.evolve({ pending: true, failed: Option.none() }).run(
          CreateProject.make({ name, purpose, folder: Option.liftPredicate(folder, String.isNonEmpty) }).pipe(
            settled((failed) => Message.Changed({ failed }))
          )
        )
      },
      Changed: ({ failed }) => $.evolve({ pending: false, failed })
    }),
  head: () => [Head.title("New project")],
  view: (h, model) => {
    const channel = channelNamed(model.name)
    const folders = AsyncResult.getOrElse(lastRead(h.queries.folders), () => [])
    const said = (words: string) => h.p.class("note").children(words)
    return h.div.children(
      h.div
        .class("masthead page")
        .children(
          h.a.class("back").attr("href", AppRoute.Projects.href()).children("‹ Projects"),
          h.h1.children("New project"),
          h.p.class("prose").children("It starts a lead, who plans the work with you and starts the workers.")
        ),
      h.div.class("columns").children(
        h.section.class("section new-project").children(
          h.label.children(
            "Name",
            h.input
              .class("field")
              .value(model.name)
              .on("input", ({ value }) => Message.Named({ name: value }))
          ),
          said(
            channel !== ""
              ? `Shown as ${channel}. The name stays, so check it.`
              : model.name
                ? "Use some letters a to z."
                : "The name stays, so check it."
          ),
          h.label.children(
            "What is it for?",
            h.input
              .class("field")
              .attr("maxlength", "220")
              .value(model.purpose)
              .on("input", ({ value }) => Message.Described({ purpose: value }))
          ),
          said("One line is enough. The lead starts from it."),
          h.label.children(
            "Folder",
            h.select
              .class("field")
              .value(model.folder)
              .on("change", ({ value }) => Message.Picked({ folder: value }))
              .children(
                h.option.attr("value", "").children("Home folder"),
                folders.map((folder) => h.option.key(folder).attr("value", folder).children(folder))
              )
          ),
          said("Where the lead and its workers start."),
          h.p
            .class("prose")
            .children(
              "It runs on your Hard list, as new work does. ",
              h.a.class("link").attr("href", AppRoute.Settings.href()).children("Change the list")
            ),
          Option.isSome(model.failed) && h.p.class("prose stuck").attr("role", "alert").children(model.failed.value),
          h.button
            .attr("type", "button")
            .class("button primary")
            .disabled(model.pending || channel === "" || model.purpose.trim() === "")
            .on("click", Message.Clicked())
            .children(model.pending ? "Starting its lead…" : "Create and start the lead")
        )
      )
    )
  }
})
