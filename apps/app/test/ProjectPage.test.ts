import { describe, expect, test } from "bun:test"
import { Action } from "@orchestration/core/Action"
import type * as Owner from "@orchestration/core/Owner"
import { HeldWhy, Standing, Start, UpNext, type WorkGroup, type WorkItem } from "@orchestration/core/Pages"
import { RefInput } from "@orchestration/core/Pr"
import * as Sample from "@orchestration/core/Sample"
import { NoteBody } from "@orchestration/core/StateNote"
import { asksReview } from "@orchestration/core/Today"
import { Effect, Schema } from "effect"
import * as Html from "effect/ui/html/Html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { ProjectPage, railItems, railWords, WorkRow } from "../src/client/pages/ProjectPage.ts"

import { projectsWords } from "../src/client/pages/ProjectsPage.ts"

const ref = Schema.decodeUnknownSync(RefInput)
const sample = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00.000Z"))

const later: WorkGroup = {
  kind: "later",
  items: Array.from({ length: 30 }, (_, i) => ({
    id: String(200 - i),
    title: `Later task ${i}`,
    standing: Standing.cases.Later.make({ start: Start.cases.Words.make({ words: `When #${i} merges` }) }),
    starting: false
  }))
}

describe("a rail row in words", () => {
  const now = "2026-12-02T12:00:00.000Z"
  const S = Standing.cases
  const say = (standing: Standing, zone = "Etc/UTC", starting = false) => railWords({ standing, starting }, now, zone)
  const at = "2026-12-02T11:51:00.000Z"

  test("each standing as its word, tone, line and detail", () => {
    expect(say(S.Working.make({ at }))).toEqual({
      word: "Working",
      tone: "plain",
      line: null,
      detail: "last report 9m ago"
    })
    expect(say(S.Failed.make({ reason: "boom", at }))).toEqual({
      word: "Failed",
      tone: "stuck",
      line: "boom",
      detail: "9m ago"
    })
    expect(say(S.InReview.make({ waitingOn: "owner", why: "Design", at }))).toEqual({
      word: "With you",
      tone: "accent",
      line: "Design",
      detail: "9m ago"
    })
    expect(say(S.InReview.make({ waitingOn: "lead", why: null, at }))).toMatchObject({
      word: "With the lead",
      tone: "plain"
    })
    expect(say(S.WithYou.make({ why: HeldWhy.cases.Words.make({ words: "Keep the export?" }) }))).toEqual({
      word: "With you",
      tone: "accent",
      line: "Keep the export?",
      detail: "waits on you"
    })
    expect(
      say(
        S.Answered.make({
          action: Action.cases.DecisionInWords.make({ text: "Ship it.\n\nWith a note." }),
          at: "2026-12-02T11:57:00.000Z"
        })
      )
    ).toEqual({
      word: "With the lead",
      tone: "plain",
      line: "You answered: Ship it.",
      detail: "answered 3m ago"
    })
    expect(
      say(S.Held.make({ why: HeldWhy.cases.Words.make({ words: "Which kitchen first?" }), on: "e-lead" }))
    ).toEqual({
      word: "Held",
      tone: "plain",
      line: "Which kitchen first?",
      detail: "waits on e-lead"
    })
    expect(say(S.NotStarted.make({ needs: ["2", "3"] }))).toMatchObject({
      word: "Waiting",
      line: "Waits on #2, #3"
    })
    expect(say(S.NotStarted.make({ needs: [] }))).toMatchObject({ line: null })
    expect(say(S.Done.make({ result: "merged", at }))).toEqual({
      word: "Done",
      tone: "plain",
      line: "merged",
      detail: "9m ago"
    })
  })

  test("a task waiting on PRs names them short", () => {
    const why = HeldWhy.cases.AfterPrs.make({ prs: [ref("acme/uploader#87"), ref("acme/pages#412")] })
    expect(say(S.Held.make({ why, on: null }))).toEqual({
      word: "Held",
      tone: "plain",
      line: "Waiting on uploader#87, pages#412",
      detail: null
    })
  })

  test("a later task says when it starts, then the lead's words, the date in the Board's time zone", () => {
    const later = (start: Start) => say(S.Later.make({ start }), "Asia/Jerusalem").line
    const dated = Start.cases.Dated.make({ until: "2026-12-13T23:00:00Z", words: "the photo job has run a week" })
    expect(later(dated)).toBe("Starts Mon 14 Dec · the photo job has run a week")
    expect(say(S.Later.make({ start: dated }), "America/New_York").line).toBe(
      "Starts Sun 13 Dec · the photo job has run a week"
    )
    expect(later(Start.cases.After.make({ needs: ["10"], words: null }))).toBe("After #10")
    expect(later(Start.cases.After.make({ needs: ["11"], words: "the design lands" }))).toBe(
      "After #11 · the design lands"
    )
    expect(later(Start.cases.Words.make({ words: "the director says start" }))).toBe("the director says start")
    expect(later(Start.cases.Words.make({ words: null }))).toBeNull()
  })

  test("why a task is up next: ready, due today or another day, overdue, or after work in progress", () => {
    const upNext = (why: UpNext) => say(S.UpNext.make({ why }))
    expect(upNext(UpNext.cases.Ready.make({}))).toEqual({
      word: "Up next",
      tone: "plain",
      line: "Check task status",
      detail: null
    })
    const due = (until: string, overdue: boolean, words: string) =>
      upNext(UpNext.cases.Due.make({ until, overdue, words })).line
    expect(due("2026-12-02T08:00:00Z", true, "the window opens")).toBe("Overdue since 08:00 · the window opens")
    expect(due("2026-12-01T08:00:00Z", true, "the window opens")).toBe(
      "Overdue since Tue 1 Dec 08:00 · the window opens"
    )
    expect(due("2026-12-02T14:00:00Z", false, "the key expires")).toBe("Due 14:00 · the key expires")
    expect(due("2026-12-03T09:00:00Z", false, "the freeze lifts")).toBe("Due Thu 09:00 · the freeze lifts")
    expect(upNext(UpNext.cases.AfterInProgress.make({ ids: ["11"], words: "the design lands" })).line).toBe(
      "After #11, in progress · the design lands"
    )
  })

  test("a task the director started says Starting, over what it says, and keeps its line", () => {
    const start = Start.cases.Words.make({ words: "the director says start" })
    expect(say(S.Later.make({ start }), "Etc/UTC", true)).toEqual({
      word: "Starting",
      tone: "plain",
      line: "the director says start",
      detail: null
    })
    expect(say(S.InReview.make({ waitingOn: "owner", why: null, at }), "Etc/UTC", true)).toMatchObject({
      word: "Starting",
      tone: "plain"
    })
  })

  test("a repeating task says Ongoing, with its lead's words", () => {
    const start = Start.cases.Dated.make({ until: "2026-12-07T08:00:00Z", words: "the weekly look" })
    expect(say(S.Ongoing.make({ start }))).toMatchObject({
      word: "Ongoing",
      line: "Starts Mon 7 Dec · the weekly look"
    })
  })
})

describe("the rail's groups", () => {
  test("Later shows its newest until opened, then all of them", () => {
    expect(railItems(later, [])).toMatchObject({ more: 29, open: false })
    expect(railItems(later, []).items.map((i) => i.id)).toEqual(["200"])
    const open = railItems(later, ["later"])
    expect(open).toMatchObject({ more: 0, open: true })
    expect(open.items.length).toBe(30)
  })

  test("Ongoing is always open, right below Working now", () => {
    const work = sample.projects.get("recipes")?.work ?? []
    expect(work.slice(0, 2).map(({ kind }) => kind)).toEqual(["working", "ongoing"])
    expect(railItems({ ...later, kind: "ongoing" }, [])).toMatchObject({ more: 0, open: false })
  })

  test("a group that does not trim shows everything and no control", () => {
    const held: WorkGroup = { ...later, kind: "held" }
    expect(railItems(held, [])).toMatchObject({ more: 0, open: false })
    expect(railItems(held, []).items.length).toBe(30)
  })
})

describe("the Later list on a Project page", () => {
  test("Show N more opens it, Show fewer closes it", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const page = sample.projects.get("recipes")
          if (page === undefined) throw new Error("no sample recipes page")
          const project = { ...page, work: [...page.work.filter((g) => g.kind !== "later"), later] }
          const s = yield* HtmlScene.make(ProjectPage, { channel: "recipes" })
          s.given((model) => ({ ...model, looked: true }), {
            today: { ...sample.today, disconnected: false },
            project
          })
          const more = HtmlLocator.role("button", { name: "Show 29 more" })
          const fewer = HtmlLocator.role("button", { name: "Show fewer" })
          s.expect(Locator.text("When #0 merges"))
            .toExist()
            .expect(Locator.text("When #1 merges"))
            .toBeAbsent()
            .expect(more)
            .toHaveAttributes({ "aria-expanded": "false" })
            .click(more)
            .expect(Locator.text("When #29 merges"))
            .toExist()
            .expect(fewer)
            .toHaveAttributes({ "aria-expanded": "true" })
            .click(fewer)
            .expect(Locator.text("When #1 merges"))
            .toBeAbsent()
            .expect(more)
            .toExist()
        })
      )
    ))
})

test("the Projects headline counts projects, including empty, stuck and waiting", () => {
  for (const [projects, stuck, waiting, count, rest] of [
    [4, 1, 2, "Four projects.", "One is stuck, two wait on you."],
    [4, 0, 1, "Four projects.", "One waits on you."],
    [0, 0, 0, "No projects.", null],
    [1, 0, 0, "One project.", null]
  ] as const)
    expect(projectsWords({ projects, stuck, waiting })).toEqual({ count, rest })
})

test("done work is listed once, as links, also when the lead's note is too old to show", () =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const page = sample.projects.get("recipes")
        if (page === undefined) throw new Error("no sample recipes page")
        const standing = Standing.cases.Done.make({ result: "Merged and live: #12", at: page.generatedAt })
        const s = yield* HtmlScene.make(ProjectPage, { channel: "recipes" })
        s.given((model) => ({ ...model, looked: true }), {
          today: { ...sample.today, disconnected: false },
          project: {
            ...page,
            project: {
              ...page.project,
              note: NoteBody.cases.Old.make({ direction: "Ship it all.", stuck: [], next: null, leadNotes: null })
            },
            work: [{ kind: "done", items: [{ id: "8", title: "Ship it", standing, starting: false }] }]
          }
        })
        // A second row would make the locator ambiguous.
        s.expect(HtmlLocator.role("link", { name: /Ship it/ })).toHaveAttributes({ href: "/tasks/8" })
        s.expect(Locator.text("Merged and live: #12")).toExist()
        s.expect(Locator.text("Nothing is open.")).toExist()
      })
    )
  ))

test("a request is one row, with where it stands", () =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const page = sample.projects.get("recipes")
        if (page === undefined) throw new Error("no sample recipes page")
        const s = yield* HtmlScene.make(ProjectPage, { channel: "recipes" })
        s.given((model) => ({ ...model, looked: true }), {
          today: { ...sample.today, disconnected: false },
          // Its lead's note is old: the page says what the Board has.
          project: {
            ...page,
            project: {
              ...page.project,
              note: NoteBody.cases.Old.make({ direction: "Ship it all.", stuck: [], next: null, leadNotes: null })
            }
          }
        })
        const row = HtmlLocator.role("link", { name: /^Get the recipe book ready.*Waits for you/ })
        s.expect(row).toHaveAttributes({ href: "/tasks/221" })
        // A line can stand for several tasks: no headline counts them.
        s.expect(Locator.className("direction")).toBeAbsent()
        s.expect(Locator.text("1 question for you · 1 working · 1 with the lead · 2 done")).toExist()
      })
    )
  ))

test("a request's own failed task and its line can stand side by side: two siblings with one key break the page", () => {
  const at = "2026-12-03T11:00:00.000Z"
  const failed = {
    id: "10",
    title: "Sale",
    standing: Standing.cases.Failed.make({ reason: null, at }),
    starting: false
  }
  const line = { ...failed, standing: Standing.cases.Working.make({ at }), parts: { asks: 0, states: [] } }
  // The row asks only for elements.
  const h = Html.tags as unknown as Html.H<never>
  const keyOf = (item: WorkItem) => WorkRow(h, item, at, "Etc/UTC").elementKey
  expect(keyOf(failed)).not.toBe(keyOf(line))
})

test("a project with only a review waiting on the director lists it under Needs you", () =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const page = sample.projects.get("recipes")
        const review = sample.today.asks.find((ask) => asksReview(ask.body))
        if (page === undefined || review === undefined) throw new Error("the sample has a project and a review")
        const s = yield* HtmlScene.make(ProjectPage, { channel: "recipes" })
        s.given((model) => ({ ...model, looked: true }), {
          today: { ...sample.today, disconnected: false },
          project: {
            ...page,
            asks: [{ ...review, id: "71", title: "Read the parcel report" }]
          }
        })
        s.expect(Locator.text("Needs you", { exact: true })).toExist()
        s.expect(HtmlLocator.role("link", { name: "Read the parcel report ›" })).toHaveAttributes({ href: "/tasks/71" })
      })
    )
  ))

for (const ready of [false, true])
  test("the Project preserves PR badges, ready=" + ready, () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const page = sample.projects.get("recipes")
          if (page === undefined) throw new Error("no sample recipes page")
          const pull = ref("acme/demo#12")
          const status = {
            pr: pull.key,
            url: "https://github.com/acme/demo/pull/12",
            title: "Update demo",
            word: "Outdated badge",
            tone: "accent",
            state: "open",
            head: "abcd012",
            checks: { state: "success", failing: [] },
            review: { decision: "approved", requested: [], unresolved: 0 },
            queue: null,
            merge: "clean",
            quiet: null,
            changed: [],
            at: "2026-12-02T11:51:00.000Z"
          } satisfies Owner.PrStatus
          const project = {
            ...page,
            project: {
              ...page.project,
              ready: ready
                ? [{ id: "9191", title: "Update demo", needs: [], lastActivityAt: status.at, previouslyClaimed: false }]
                : []
            },
            work: [
              {
                kind: "working",
                items: [
                  {
                    id: "9191",
                    title: "Update demo",
                    standing: ready
                      ? Standing.cases.NotStarted.make({ needs: [] })
                      : Standing.cases.Working.make({ at: status.at }),
                    starting: false,
                    prs: [{ ref: pull, status }]
                  }
                ]
              }
            ]
          } satisfies typeof page
          const scene = yield* HtmlScene.make(ProjectPage, { channel: "recipes" })
          scene.given((model) => ({ ...model, looked: true }), {
            today: { ...sample.today, disconnected: false },
            project
          })
          scene
            .expect(Locator.text("demo#12 approved", { exact: true }))
            .toExist()
            .expect(Locator.text("Outdated badge"))
            .toBeAbsent()
        })
      )
    )
  )
