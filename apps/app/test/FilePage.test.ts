/** The File page: how a file reads, what its bar leads to, and what an attached page's frame may make it show. */
import { afterEach, describe, expect, test } from "bun:test"
import * as Sample from "@orchestration/core/Sample"
import * as SampleFiles from "@orchestration/core/SampleFiles"
import { Effect, Layer, Option, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { PageSaid } from "../src/api/PageSaid.ts"
import { Doc } from "../src/client/markdown.ts"
import {
  diffLines,
  FilePage,
  FilePageMessage,
  heard,
  HearPage,
  PageFrame,
  ReturnToTask,
  ShareFile,
  tableRows
} from "../src/client/pages/FilePage.ts"

const page = Sample.make("trimmed", Date.parse("2026-12-03T12:00:00.000Z")).tasks.get("236")
if (page === undefined) throw new Error("no sample task page")
const Document = Html.component({
  name: "Document",
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Null,
  message: UiSchema.TaggedEnum({})
}).make({ init: () => null, update: {}, view: (h) => h.div.children(Doc(h, h.props.text, { levels: true })) })
const files = page.submission?.files ?? []
const report = files.find((file) => file.kind === "page")
if (report === undefined) throw new Error("the sample has a page")

describe("how a file reads", () => {
  test("a diff's lines by what they are; a removed `-- x` is a removal, not a file header", () => {
    const patch = SampleFiles.files.find((file) => file.name === "photo-job.patch")
    const lines = diffLines(new TextDecoder().decode(patch?.bytes))
    const toneOf = (start: string) => lines.find(({ line }) => line.startsWith(start))?.tone
    expect(toneOf("--- a/src")).toBe("file")
    expect(toneOf("@@ -12")).toBe("hunk")
    expect(toneOf("--- one row")).toBe("removed")
    expect(toneOf("+-- every")).toBe("added")
    expect(toneOf(" insert")).toBe("same")
  })

  test("a table's quoted cells; text that is no CSV is no table", () => {
    expect(tableRows('a,b\n1,"two, ""2"""\n')).toEqual(
      Option.some([
        ["a", "b"],
        ["1", 'two, "2"']
      ])
    )
    expect(tableRows('a,"b\n')).toEqual(Option.none())
  })
})

describe("a document in a file", () => {
  test("a link or image with no site of its own is only its words", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(Document, {
            text: "# Goals\n\n[the job](src/job.ts) ![flow](flow.svg) [the run](https://example.com/runs/7)"
          })
          s.expect(HtmlLocator.role("heading", { level: 2, name: "Goals" }))
            .toExist()
            .expect(HtmlLocator.role("link", { name: "the run" }))
            .toHaveAttributes({ href: "https://example.com/runs/7" })
            .expect(HtmlLocator.role("link", { name: "the job" }))
            .toBeAbsent()
            .expect(HtmlLocator.role("link", { name: "flow" }))
            .toBeAbsent()
        })
      )
    ))
})

describe("the bar", () => {
  test("leads to the task, the files beside it, and the download", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(FilePage, { id: page.id, file: "att-sequence" })
          s.given((model) => model, { task: page })
          s.expect(HtmlLocator.role("link", { name: `‹ ${page.title}` }))
            .toHaveAttributes({ href: "/tasks/236" })
            .expect(HtmlLocator.role("link", { name: "Previous: photo-job.patch" }))
            .toHaveAttributes({ href: "/tasks/236/files/att-diff" })
            .expect(HtmlLocator.role("link", { name: "Next: runs.csv" }))
            .toHaveAttributes({ href: "/tasks/236/files/att-runs" })
            .expect(HtmlLocator.role("link", { name: "Download" }))
            .toHaveAttributes({ href: "/files/att-sequence/sequence.svg", download: "sequence.svg" })
            .click(HtmlLocator.role("link", { name: `‹ ${page.title}` }))
            .resolve(ReturnToTask, Component.noop)
        })
      )
    ))
})

describe("Download in an iPhone's Home Screen app", () => {
  const phone = { standalone: true, maxTouchPoints: 5 }
  const on = (value: object) => Object.defineProperty(globalThis, "navigator", { configurable: true, value })
  const before = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  afterEach(() => {
    if (before) Object.defineProperty(globalThis, "navigator", before)
  })
  const download = HtmlLocator.role("link", { name: "Download" })
  const scene = Effect.gen(function* () {
    const s = yield* HtmlScene.make(FilePage, { id: page.id, file: report.id })
    s.given((model) => model, { task: page })
    return s
  })

  test("opens the share sheet instead of the file, and says when it did not open", () => {
    on(phone)
    const again = HtmlLocator.role("link", { name: "Try again" })
    Effect.runSync(
      Effect.scoped(
        Effect.map(scene, (s) =>
          s
            .click(download)
            .resolve(ShareFile, FilePageMessage.EndedShare({ failed: true }))
            .click(again)
            .resolve(ShareFile, FilePageMessage.EndedShare({ failed: false }))
            .expect(download)
            .toExist()
        )
      )
    )
  })

  test.each([
    ["a browser tab", { standalone: false, maxTouchPoints: 5 }],
    ["Android", { maxTouchPoints: 5 }],
    ["a Mac's web app", { standalone: true, maxTouchPoints: 0 }]
  ])("%s keeps the plain download", (_, device) => {
    on(device)
    Effect.runSync(Effect.scoped(Effect.map(scene, (s) => s.click(download).expectIgnored())))
  })

  const answering = (...answers: Array<Response>) => {
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, answers.shift() ?? new Response("", { status: 500 })))
    )
    return ShareFile.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))
  }
  const tap = ShareFile.make({ file: { ...report, href: `https://board.example.com${report.href}` } })

  test.each([
    ["a file handed over", 200, () => Promise.resolve(), false],
    ["a closed sheet", 200, () => Promise.reject(new DOMException("", "AbortError")), false],
    ["a tap too long ago", 200, () => Promise.reject(new DOMException("", "NotAllowedError")), true],
    ["a phone without a share sheet", 200, undefined, true],
    ["a Board that is down", 503, () => Promise.resolve(), true]
  ])("%s", async (_, status, sheet, failed) => {
    on({ share: sheet })
    const ended = await Effect.runPromise(tap.effect.pipe(Effect.provide(answering(new Response("x", { status })))))
    expect(ended).toEqual(FilePageMessage.EndedShare({ failed }))
  })

  test("a file is read once for the taps it needs, and again after a failed read", async () => {
    const sheets = [Promise.reject(new DOMException("", "NotAllowedError")), Promise.resolve()]
    on({ share: () => sheets.shift() })
    const layer = answering(new Response("", { status: 503 }), new Response("x"))
    const ended = await Effect.runPromise(Effect.all([tap.effect, tap.effect, tap.effect]).pipe(Effect.provide(layer)))
    expect(ended).toMatchObject([{ failed: true }, { failed: true }, { failed: false }])
  })
})

describe("an attached page's frame", () => {
  const origin = "https://board.example.com:8443"
  const said = (tag: "Missing" | "Link", address: string) =>
    Option.getOrNull(Option.map(heard(PageSaid.cases[tag].make({ address }), origin), (message) => ({ ...message })))

  test("is sandboxed without the app's origin, and names what the page lacks once", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(PageFrame, { file: report })
          const lacks = Option.getOrThrow(
            heard(PageSaid.cases.Missing.make({ address: `${origin}/files/a1/x.css` }), origin)
          )
          s.expect(Locator.tag("iframe"))
            .toHaveAttributes({ sandbox: "allow-scripts", src: report.href })
            .mounted(HearPage, lacks)
            .mounted(HearPage, lacks)
            .expect(Locator.text("Not loaded: x.css. A page here has only what its own file carries."))
            .toExist()
        })
      )
    ))

  test("what it asked for reads as a site or a file name", () => {
    expect(said("Missing", "https://fonts.example.com/css2?family=Inter")).toMatchObject({ name: "fonts.example.com" })
    expect(said("Missing", `${origin}/files/a1/img/chart.png`)).toMatchObject({ name: "img/chart.png" })
    expect(said("Link", `${origin}/files/a1/other.html`)).toMatchObject({ _tag: "MissedPart", name: "other.html" })
  })

  test("a `data:` part the page may not use is named by its scheme, as the browser reports it", () => {
    expect(said("Missing", "data")).toMatchObject({ name: "data" })
  })

  test("only a web link is offered", () => {
    expect(said("Link", "https://example.com/pull/7")).toMatchObject({ href: "https://example.com/pull/7" })
    expect(said("Link", "javascript:alert(1)")).toBeNull()
    expect(said("Link", "not an address")).toBeNull()
  })
})
