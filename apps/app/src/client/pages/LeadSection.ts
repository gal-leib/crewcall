/** A project page's lead: how it is, and its Stop and Start. */
import { LeadAction, LeadState } from "@orchestration/core/LeadState"
import type { Pane } from "@orchestration/core/Pane"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { ChangeLead, GetLead, lastRead, settled } from "../queries.ts"
import { AppRoute } from "../routes.ts"
import { Section } from "../ui.ts"
import { OpenInRex } from "./TaskPage.ts"

const RESTARTS = "Stopped, it can start again. Its workers go on, and their questions wait."
const UNSTARTED = "It has not finished a turn: stopped now, it may not be able to start again from here."

const Message = UiSchema.TaggedEnum({
  Clicked: { action: LeadAction },
  Changed: { failed: Schema.Option(Schema.String) }
})
type Msg = typeof Message.Type

const Model = Schema.Struct({ pending: Schema.Boolean, failed: Schema.Option(Schema.String) })

export const LeadSection = Html.component({
  name: "LeadSection",
  props: Schema.Struct({ channel: Schema.String, lead: Schema.String }),
  model: Model,
  message: Message,
  queries: { state: { query: GetLead, args: ({ props }) => props } }
}).make({
  init: () => ({ pending: false, failed: Option.none() }),
  update: ($, message: Msg) =>
    Message.match(message, {
      Clicked: ({ action }) =>
        $.evolve({ pending: true, failed: Option.none() }).run(
          ChangeLead.make({ ...$.props, action }).pipe(settled((failed) => Message.Changed({ failed })))
        ),
      Changed: ({ failed }) => $.evolve({ pending: false, failed })
    }),
  view: (h, model) => {
    const { lead } = h.props
    const section = <C extends View.Children<Msg>>(title: string, tone: string, content: C) =>
      Section(h, title, tone, [
        ...content,
        Option.isSome(model.failed) && h.p.class("prose stuck").attr("role", "alert").children(model.failed.value)
      ])
    const said = (words: string) => h.p.class("prose").children(words)
    const button = (words: string, tone: string, action: LeadAction) =>
      h.button
        .attr("type", "button")
        .class(tone)
        .disabled(model.pending)
        .on("click", Message.Clicked({ action }))
        .children(words)
    const running = (words: string, stop: string, pane: Pane, after = RESTARTS) =>
      section("The lead", "", [
        said(words),
        h.div
          .class("buttons")
          .children(
            button(stop, "button", LeadAction.cases.Stop.make({ pane })),
            OpenInRex(h, { key: pane, props: { pane } })
          ),
        h.p.class("note").children(after)
      ])
    return AsyncResult.match(lastRead(h.queries.state), {
      onInitial: () => section("The lead", "", [said("Reading how it is…")]),
      onFailure: () => section("The lead", "", [said("Couldn't read how it is. Trying again…")]),
      onSuccess: ({ value }) =>
        LeadState.match(value, {
          Working: ({ pane }) => running("Working now.", "Stop it mid-turn", pane),
          Waiting: ({ pane }) => running("Waiting for news.", "Stop the lead", pane),
          Idle: ({ pane }) => running("Idle.", "Stop the lead", pane),
          Starting: ({ pane }) => running("Starting.", "Stop the lead", pane, UNSTARTED),
          Stuck: ({ pane }) =>
            running(
              "It has not started. Open its tab: it may ask whether to trust the folder.",
              "Stop the lead",
              pane,
              UNSTARTED
            ),
          Stopped: ({ pane }) =>
            section("The lead's tab is closed", "stuck", [
              said("Its workers go on, and their questions wait."),
              h.div
                .class("buttons")
                .children(button("Start the lead", "button primary", LeadAction.cases.Start.make({ pane })))
            ]),
          Shell: ({ pane }) =>
            section("The lead left its tab at a shell", "stuck", [
              said("Start works once the tab is closed. Look first if you may have left something running there."),
              h.div
                .class("buttons")
                .children(
                  button("Close this tab", "button primary", LeadAction.cases.CloseTab.make({ pane })),
                  OpenInRex(h, { key: pane, props: { pane } })
                )
            ]),
          Unstarted: ({ why }) =>
            section("The lead's start is not confirmed", "stuck", [
              said(
                Option.match(why, {
                  onNone: () => "The project is made, but no start of its lead is recorded.",
                  onSome: (why) => `The project is made. ${why}`
                })
              ),
              h.div
                .class("buttons")
                .children(button("Start the lead", "button primary", LeadAction.cases.StartFirst.make({})))
            ]),
          ByHand: () =>
            section("The lead", "", [
              said("The app has no record of starting this lead, so it cannot stop or start it. Use its tab.")
            ]),
          Elsewhere: ({ channel: home }) =>
            section("The lead", "", [
              said(`${lead} also leads ${home}.`),
              h.a
                .class("ready-link")
                .attr("href", AppRoute.Project.href({ params: { channel: home } }))
                .children(`Stop and start it on ${home}`)
            ])
        })
    })
  }
})
