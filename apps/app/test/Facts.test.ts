import { describe, expect, test } from "bun:test"
import * as Sample from "@orchestration/core/Sample"
import { AskBody } from "@orchestration/core/Today"
import { Effect, Option, type Scope } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { VirtualKeyboard } from "effect/ui/kit"
import { Locator } from "effect/ui/testing"
import { Outbox, OutboxMessage } from "../src/client/outbox.ts"
import { KeepFieldClear, TaskPage } from "../src/client/pages/TaskPage.ts"

const sample = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00Z"))
const [page, review] = [sample.tasks.get("308"), sample.tasks.get("287")]
if (page === undefined || page.body === null || !AskBody.guards.Decision(page.body)) throw new Error("no decision")
if (review === undefined || review.body === null || !AskBody.guards.Review(review.body)) throw new Error("no review")
const { asked } = page.body
const verdict = review.body
const options = ["Old photos first", "All in one weekend", "A little every night"].map((name) => ({
  name,
  happens: null,
  cost: null
}))
const [first] = asked.questions
if (first === undefined) throw new Error("no question")

const shown = (task: typeof page) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(TaskPage, { id: task.id, file: Option.none() })
    return s
      .given((model) => model, { today: { ...sample.today, disconnected: false }, task })
      .expectMount(VirtualKeyboard.TrackKeyboard())
      .expectMount(KeepFieldClear())
  })
// A page whose thread and brief hold no table, so the ones found are the ask's.
const asking = (details: string, named = options) => {
  const question = {
    ...first,
    details,
    options: named,
    recommendation: { option: "Old photos first", reason: "it is safe." }
  }
  return shown({
    ...page,
    thread: [],
    body: AskBody.cases.Decision.make({ asked: { ...asked, questions: [question] } })
  })
}
const run = <A, E>(steps: () => Generator<Effect.Effect<unknown, E, Scope.Scope>, A>) =>
  Effect.runSync(Effect.scoped(Effect.gen(steps)))
const table = (...rows: ReadonlyArray<string>) =>
  [rows[0], "|---|---|---|", ...rows.slice(1)].map((row) => `${row}\n`).join("")
const drawn = (name: string) => Locator.className(name)
const nth = (what: Locator.Locator, at: number) =>
  Locator.make(`number ${at}`, (root) => Locator.all(root, what).slice(at, at + 1))
const inFold = (what: Locator.Locator) => what.pipe(Locator.inside(Locator.tag("details")))

const plain = table("| | Before | Now |", "| A search | 2 s | 1 s |")
const split = ["| Split | GB | |", "| Not opened | 2,240 | 12 nights |", "| Opened | 160 | 1 hour |"] as const
const tradeoff = [
  "| Tradeoff | Quick | Safe |",
  "| All in one weekend | high | low |",
  "| Old photos first | medium | medium |",
  "| A little every night | low | high |"
] as const

describe("the tables in an ask's details", () => {
  test("a plain one stands open above the options, once, and the other words stay folded", () =>
    run(function* () {
      const s = yield* asking(`We move 190 GB a night.\n\n${plain}`)
      s.expect(Locator.tag("table")).toHaveCount(1)
      s.expect(inFold(Locator.tag("table"))).toBeAbsent()
      s.expect(inFold(Locator.text("We move 190 GB a night."))).toExist()
      const only = yield* asking(plain)
      only.expect(Locator.text("Details")).toBeAbsent()
    }))

  test("a review's shows with the verdict", () =>
    run(function* () {
      const body = AskBody.cases.Review.make({ ...verdict, review: { ...verdict.review, detail: plain, choice: null } })
      const s = yield* shown({ ...review, thread: [], body })
      s.expect(Locator.tag("table")).toHaveCount(1)
    }))

  test("a review's choice on the chart says that it accepts", () =>
    run(function* () {
      const choice = { ...first, options, recommendation: { option: "All in one weekend", reason: "it is quick." } }
      const detail = table(...tradeoff)
      const body = AskBody.cases.Review.make({ ...verdict, review: { ...verdict.review, detail, choice } })
      const s = yield* shown({ ...review, thread: [], body })
      const buttons = HtmlLocator.role("button", { name: /^Accept: / })
      s.expect(buttons.pipe(Locator.inside(drawn("tradeoff")))).toHaveCount(3)
    }))

  test("the bar is full when the amounts add up to less than one", () =>
    run(function* () {
      const s = yield* asking(table("| Split | TB | |", "| Old | 0.2 | |", "| New | 0.3 | |"))
      for (const share of [40, 60])
        s.expect(
          Locator.attr("style", new RegExp(`flex-grow: ${share}$`)).pipe(Locator.inside(drawn("split")))
        ).toExist()
    }))

  test("Split is one bar, with each part's amount, share, name and note as a list", () =>
    run(function* () {
      const s = yield* asking(table(...split))
      s.expect(drawn("split")).toExist()
      s.expect(Locator.tag("table")).toBeAbsent()
      const lines = Locator.tag("li").pipe(Locator.inside(drawn("bullets")))
      s.expect(nth(lines, 0)).toHaveText("2,240 GB · 93% · Not opened12 nights")
      s.expect(nth(lines, 1)).toHaveText("160 GB · 7% · Opened1 hour")
    }))

  test("Tradeoff places each option, more to the right and up, with its table folded under it", () =>
    run(function* () {
      const s = yield* asking(table(...tradeoff))
      const cells = Locator.tag("div").pipe(Locator.inside(drawn("tradeoff")))
      s.expect(cells).toHaveCount(9)
      for (const [at, words] of [
        [0, "A little every night"],
        [4, "Old photos firstrecommended"],
        [8, "All in one weekend"]
      ] as const)
        s.expect(nth(cells, at)).toHaveText(words)
      s.expect(inFold(Locator.tag("table"))).toHaveCount(1)
    }))

  test("a pick on the chart sends what the option's button sends", () =>
    run(function* () {
      const sent = []
      for (const place of ["tradeoff", "option"]) {
        const s = yield* asking(table(...tradeoff))
        const button = HtmlLocator.role("button", { name: /^Old photos first/ })
        s.click(button.pipe(Locator.inside(drawn(place))))
        const [{ message } = { message: null }] = s.current.sent
        if (message === null || !OutboxMessage.guards.Answered(message)) throw new Error("nothing was sent")
        s.sent(Outbox, message)
        sent.push(message)
      }
      expect(sent[0]).toEqual(sent[1])
      expect(sent[0]).toMatchObject({ answer: { action: { option: "Old photos first" } } })
    }))

  test("two options with one name keep the table", () =>
    run(function* () {
      const twice = [...options.slice(0, 2), ...options.slice(1, 2)]
      const s = yield* asking(table(...tradeoff.slice(0, 3)), twice)
      s.expect(drawn("tradeoff")).toBeAbsent()
      s.expect(Locator.tag("table")).toHaveCount(1)
    }))

  test("percentages that make the whole are drawn, thirds too", () =>
    run(function* () {
      const s = yield* asking(table("| Split | % | |", "| A | 33.3 | |", "| B | 33.3 | |", "| C | 33.3 | |"))
      s.expect(drawn("split")).toExist()
    }))

  const [sHead, sOne, sTwo] = split
  const [tHead, tOne, tTwo, tThree] = tradeoff
  test.each([
    ["a part with no number", [sHead, sOne, "| Opened | | 1 hour |"]],
    ["words for a number", [sHead, sOne, "| Opened | a few | 1 hour |"]],
    ["a number a comma makes unsure", [sHead, sOne, "| Opened | 1,60 | 1 hour |"]],
    ["the total as a part", [sHead, sOne, sTwo, "| Total | 2,400 | |"]],
    ["a total by another word", [sHead, sOne, sTwo, "| Grand total | 2,400 | |"]],
    ["a note with a heading", ["| Split | GB | Nights |", sOne, sTwo]],
    ["percentages of less than the whole", ["| Split | % | |", "| Old | 35 | |", "| New | 15 | |"]],
    ["a part too small to see", [sHead, "| Not opened | 65 | |", "| Opened | 0.01 | |"]],
    ["one part", [sHead, sOne]],
    ["a link in a cell", [sHead, sOne, "| Opened | 160 | [why](https://example.com) |"]],
    ["an option with no value", [tHead, tOne, tTwo, "| A little every night | low | |"]],
    ["another word for a level", [tHead, tOne, tTwo, "| A little every night | low | 9 |"]],
    ["two options on one spot", [tHead, tOne, tTwo, "| A little every night | medium | medium |"]],
    ["a name that is not an option", [tHead, tOne, tTwo, "| Every night | low | high |"]],
    ["an option left out", [tHead, tOne, tTwo]],
    ["a row more than the options", [tHead, tOne, tTwo, tThree, "| Never | low | low |"]],
    ["a quality with no name", ["| Tradeoff | Quick | |", tOne, tTwo, tThree]]
  ])("%s: the table stays a table, open", (_, rows) =>
    run(function* () {
      const s = yield* asking(table(...rows))
      s.expect(Locator.tag("table")).toHaveCount(1)
      s.expect(inFold(Locator.tag("table"))).toBeAbsent()
      for (const name of ["split", "tradeoff"]) s.expect(drawn(name)).toBeAbsent()
    })
  )
})
