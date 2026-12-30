import { test } from "bun:test"
import { BoardError } from "@orchestration/core/BoardError"
import { LeadAction, LeadState } from "@orchestration/core/LeadState"
import { Effect } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { LeadSection } from "../src/client/pages/LeadSection.ts"
import { ChangeLead } from "../src/client/queries.ts"

const props = { channel: "recipes", lead: "recipes-lead" }
const button = (name: string) => HtmlLocator.role("button", { name })
const pane = "block:a"
const scene = (state: LeadState) =>
  Effect.map(HtmlScene.make(LeadSection, props), (s) => s.given((model) => model, { state }))

test("a lead mid-turn is stopped mid-turn, once: the button waits for the answer", () =>
  Effect.gen(function* () {
    const s = yield* scene(LeadState.cases.Working.make({ pane }))
    s.expect(button("Stop the lead")).toBeAbsent()
    s.click(button("Stop it mid-turn"))
      .expect(button("Stop it mid-turn"))
      .toBeDisabled()
      .expectExact(ChangeLead.make({ ...props, action: LeadAction.cases.Stop.make({ pane }) }))
      .resolve(ChangeLead, LeadState.cases.Stopped.make({ pane }))
  }).pipe(Effect.scoped, Effect.runSync))

test("a stopped lead offers Start, and a failure is said", () =>
  Effect.gen(function* () {
    const s = yield* scene(LeadState.cases.Stopped.make({ pane }))
    s.expect(Locator.text("The lead's tab is closed")).toExist()
    s.click(button("Start the lead")).fail(
      ChangeLead,
      new BoardError({ operation: "lead", message: "Its conversation is gone." })
    )
    s.expect(Locator.text("Its conversation is gone.")).toExist()
    s.expect(button("Start the lead")).toExist()
  }).pipe(Effect.scoped, Effect.runSync))

test("a lead the app did not launch has no button", () =>
  Effect.gen(function* () {
    const s = yield* scene(LeadState.cases.ByHand.make({}))
    s.expect(Locator.text("no record of starting this lead", { exact: false })).toExist()
    s.expect(button("Start the lead")).toBeAbsent()
  }).pipe(Effect.scoped, Effect.runSync))

test("a lead that left its tab at a shell offers to close the tab, not to start", () =>
  Effect.gen(function* () {
    const s = yield* scene(LeadState.cases.Shell.make({ pane }))
    s.expect(button("Start the lead")).toBeAbsent()
    s.click(button("Close this tab"))
      .expectExact(ChangeLead.make({ ...props, action: LeadAction.cases.CloseTab.make({ pane }) }))
      .resolve(ChangeLead, LeadState.cases.Stopped.make({ pane }))
  }).pipe(Effect.scoped, Effect.runSync))
