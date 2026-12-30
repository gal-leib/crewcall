/** A project page's Close: what stops, then one button. */
import { Option, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ChangeProject, settled } from "../queries.ts"
import { counted, Section } from "../ui.ts"

const Message = UiSchema.TaggedEnum({
  Asked: { asking: Schema.Boolean },
  Clicked: {},
  Changed: { failed: Schema.Option(Schema.String) }
})
type Msg = typeof Message.Type

// `asking` holds the note the confirm was opened on, so a change to it closes the confirm and keeps the failure.
const Model = Schema.Struct({
  asking: Schema.Option(Schema.String),
  pending: Schema.Boolean,
  failed: Schema.Option(Schema.String)
})

export const CloseProject = Html.component({
  name: "CloseProject",
  props: Schema.Struct({
    channel: Schema.String,
    shown: Schema.String,
    workers: Schema.NullOr(Schema.Finite),
    tasks: Schema.Finite,
    cards: Schema.Finite
  }),
  model: Model,
  message: Message
}).make({
  init: () => ({ asking: Option.none(), pending: false, failed: Option.none() }),
  update: ($, message: Msg) =>
    Message.match(message, {
      Asked: ({ asking }) =>
        $.evolve({ asking: asking ? Option.some($.props.shown) : Option.none(), failed: Option.none() }),
      Clicked: () =>
        $.evolve({ pending: true, failed: Option.none() }).run(
          ChangeProject.make({ channel: $.props.channel, open: false, shown: $.props.shown }).pipe(
            settled((failed) => Message.Changed({ failed }))
          )
        ),
      Changed: ({ failed }) => $.evolve({ pending: false, failed })
    }),
  view: (h, model) => {
    const { cards, channel, tasks, workers } = h.props
    const button = (words: string, tone: string, message: Msg) =>
      h.button.attr("type", "button").class(tone).disabled(model.pending).on("click", message).children(words)
    const said = (words: string) => h.p.class("prose").children(words)
    return Section(h, "This project", "", [
      ...(Option.contains(model.asking, h.props.shown)
        ? [
            said(
              `Its lead and ${workers === null ? "its workers stop" : counted(workers, "worker stops", "workers stop")}, even mid-turn, and their tabs close with whatever runs in them. A lead the app did not start keeps running.`
            ),
            said(`${counted(tasks, "open task stays", "open tasks stay")} as ${tasks === 1 ? "it is" : "they are"}.`),
            said(`${counted(cards, "card waiting for you leaves", "cards waiting for you leave")} Today, unanswered.`),
            said("Nothing is deleted. You can open it again from Projects."),
            h.div
              .class("buttons")
              .children(
                button(`Close ${channel}`, "button primary", Message.Clicked()),
                button("Keep it open", "button", Message.Asked({ asking: false }))
              )
          ]
        : [h.div.class("buttons").children(button("Close this project…", "button", Message.Asked({ asking: true })))]),
      Option.isSome(model.failed) && h.p.class("prose stuck").attr("role", "alert").children(model.failed.value)
    ])
  }
})
