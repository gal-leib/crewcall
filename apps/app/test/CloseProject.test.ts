import { test } from "bun:test"
import { BoardError } from "@orchestration/core/BoardError"
import { Effect } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { CloseProject } from "../src/client/pages/CloseProject.ts"
import { ChangeProject } from "../src/client/queries.ts"

const props = { channel: "recipes", shown: "7@2", workers: 2, tasks: 1, cards: 3 }
const button = (name: string) => HtmlLocator.role("button", { name })

test("closing takes a second tap, after what stops is said, and a failure is said", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CloseProject, props)
    s.expect(button("Close recipes")).toBeAbsent()
    s.click(button("Close this project…"))
      .expect(Locator.text("2 workers", { exact: false }))
      .toExist()
      .expect(Locator.text("1 open task stays as it is."))
      .toExist()
      .expect(Locator.text("3 cards waiting for you leave Today", { exact: false }))
      .toExist()
    s.click(button("Close recipes"))
      .expect(button("Close recipes"))
      .toBeDisabled()
      .expectExact(ChangeProject.make({ channel: "recipes", open: false, shown: "7@2" }))
      .fail(ChangeProject, new BoardError({ operation: "lead", message: "The project is still open." }))
    s.expect(Locator.text("The project is still open.")).toExist()
    s.expect(button("Close recipes")).toExist()
  }).pipe(Effect.scoped, Effect.runSync))
