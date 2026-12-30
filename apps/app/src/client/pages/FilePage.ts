/**
 * A file a worker attached, open inside the app at its own address: full width on a phone, a wide page on a Mac. A bar
 * on top leads back to its task, to the other files of its message, and to its download. A Markdown file is a document,
 * an HTML page runs in a frame that cannot reach the app or the network, and a picture, a diff, a table and any text
 * are drawn to be read. Anything else says so and is a download.
 */
import { Attachment, filesWith } from "@orchestration/core/Pages"
import { Array, Cache, Effect, Exit, Filter, Match, Option, Schema, Stream, String } from "effect"
import { Csv } from "effect/encoding"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { Command, Head, Mount, Router, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { PageSaid } from "../../api/PageSaid.ts"
import { Target } from "../actions.ts"
import { Doc } from "../markdown.ts"
import { GetFileText, GetTask, isMissing, lastRead } from "../queries.ts"
import { AppRoute } from "../routes.ts"
import { fileNote } from "../ui.ts"

// --- Text: a document, a diff, a table, or as it is --------------------------------

type DiffTone = "file" | "hunk" | "added" | "removed" | "same"

/** A diff's lines, each with what it is: a hunk says how many lines it holds, so a removed `-- x` is no file header. */
export const diffLines = (text: string): ReadonlyArray<{ readonly line: string; readonly tone: DiffTone }> => {
  let before = 0
  let after = 0
  return text.split("\n").map((line) => {
    if (before > 0 || after > 0) {
      const mark = line.charAt(0)
      if (mark === "\\") return { line, tone: "same" }
      if (mark !== "+") before -= 1
      if (mark !== "-") after -= 1
      return { line, tone: mark === "+" ? "added" : mark === "-" ? "removed" : "same" }
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
    if (hunk === null) return { line, tone: "file" }
    before = Number(hunk[1] ?? 1)
    after = Number(hunk[2] ?? 1)
    return { line, tone: "hunk" }
  })
}

export const tableRows = (text: string): Option.Option<ReadonlyArray<Csv.Row>> =>
  Stream.succeed(text).pipe(
    Stream.pipeThroughChannel(Csv.decodeString()),
    Stream.runCollect,
    Effect.option,
    Effect.runSync
  )

// The most lines or rows drawn one by one: past these a phone stalls, and the download has them all.
const mostDrawn = 5000

const FileText = Html.component({
  name: "FileText",
  props: Schema.Struct({ file: Attachment, maxTask: Schema.Option(Schema.Finite) }),
  model: Schema.Null,
  message: UiSchema.TaggedEnum({}),
  queries: {
    text: { query: GetFileText, args: ({ props }) => ({ href: props.file.href }), restore: false }
  }
}).make({
  init: () => null,
  update: {},
  view: (h) => {
    const { file, maxTask } = h.props
    const plain = (text: string) => h.pre.class("file-text").children(text)
    const cut = (all: number, what: string) =>
      all > mostDrawn &&
      h.p.class("note-small").children(`The first ${mostDrawn} of ${all} ${what}. The download has them all.`)
    const document = (text: string) =>
      h.article.class("file-document").children(Doc(h, text, { maxTask: Option.getOrNull(maxTask), levels: true }))
    const diff = (text: string) => {
      const lines = diffLines(text)
      return h.div.children(
        h.pre
          .class("file-text diff")
          .children(
            lines.slice(0, mostDrawn).map(({ line, tone }) => h.span.class(`diff-${tone}`).children(`${line}\n`))
          ),
        cut(lines.length, "lines")
      )
    }
    const table = (text: string) =>
      Option.match(tableRows(text), {
        onNone: () => plain(text),
        onSome: ([names = [], ...rows]) =>
          h.div.children(
            h.div
              .class("file-table md")
              .children(
                h.table.children(
                  h.thead.children(h.tr.children(names.map((name) => h.th.children(name)))),
                  h.tbody.children(
                    rows.slice(0, mostDrawn).map((row) => h.tr.children(row.map((cell) => h.td.children(cell))))
                  )
                )
              ),
            cut(rows.length, "rows")
          )
      })
    const drawn = (text: string) =>
      Match.value(file.kind).pipe(
        Match.when("document", () => document(text)),
        Match.when("diff", () => diff(text)),
        Match.when("table", () => table(text)),
        Match.whenOr("text", "other", "image", "page", () => plain(text)),
        Match.exhaustive
      )
    return AsyncResult.match(lastRead(h.queries.text), {
      onInitial: () => h.p.class("loading").children("Reading the file…"),
      onFailure: (failure) =>
        h.p
          .class("loading")
          .children(
            isMissing(failure)
              ? "The Board no longer has this file."
              : "Couldn't read this file from the Board. Trying again…"
          ),
      onSuccess: ({ value }) =>
        Option.match(value, {
          onNone: () => h.p.class("loading").children("This file does not open here. Download it to open it."),
          onSome: drawn
        })
    })
  }
})

// --- An HTML page, in its frame ----------------------------------------------------

const PageFrameMessage = UiSchema.TaggedEnum({
  MissedPart: { name: Schema.String },
  AskedToOpen: { href: Schema.String }
})
type PageFrameMessage = typeof PageFrameMessage.Type

/**
 * What the page's frame said, as the File page shows it. An address beside the page's own is a file it expected to
 * find there; any other site's is named by its host; a link is offered only when it is a web address.
 */
export const heard = (said: PageSaid, origin: string): Option.Option<PageFrameMessage> => {
  const url = Option.fromNullishOr(URL.parse(said.address))
  const beside = url.pipe(
    Option.filter(({ origin: site, pathname }) => site === origin && pathname.startsWith("/files/")),
    Option.map(({ pathname }) => PageFrameMessage.MissedPart({ name: pathname.split("/").slice(3).join("/") }))
  )
  const web = Option.filter(url, ({ protocol }) => protocol === "https:" || protocol === "http:")
  return PageSaid.match(said, {
    Missing: ({ address }) =>
      Option.orElseSome(beside, () =>
        PageFrameMessage.MissedPart({ name: Option.match(web, { onNone: () => address, onSome: ({ host }) => host }) })
      ),
    Link: () => Option.orElse(beside, () => Option.map(web, ({ href }) => PageFrameMessage.AskedToOpen({ href })))
  })
}

const readSaid = Schema.decodeUnknownOption(PageSaid)

export const HearPage = Mount.makeStream("HearPage", {}, (frame: HTMLIFrameElement) =>
  Stream.fromEventListener<MessageEvent>(window, "message").pipe(
    Stream.filter(({ source }) => source === frame.contentWindow),
    Stream.filterMap(
      Filter.fromPredicateOption(({ data }: MessageEvent) =>
        Option.flatMap(readSaid(data), (said) => heard(said, window.location.origin))
      )
    )
  )
)

export const PageFrame = Html.component({
  name: "PageFrame",
  props: Schema.Struct({ file: Attachment }),
  model: Schema.Struct({ missing: Schema.Array(Schema.String), link: Schema.Option(Schema.String) }),
  message: PageFrameMessage,
  restore: false
}).make({
  init: () => ({ missing: [], link: Option.none() }),
  update: {
    MissedPart: ($, { name }) => $.evolve({ missing: (names) => Array.dedupe([...names, name]) }),
    AskedToOpen: ($, { href }) => $.evolve({ link: () => Option.some(href) })
  },
  view: (h, { missing, link }) =>
    h.div.class("page-frame").children(
      // Its own origin (no `allow-same-origin`), so it is not the app to the browser: `Files.ts` serves it the same way.
      h.iframe
        .attr("sandbox", "allow-scripts")
        .attr("src", h.props.file.href)
        .attr("title", h.props.file.name)
        .onMount(HearPage()),
      h.div
        .class("page-said")
        .attr("role", "status")
        .children(
          missing.length > 0 &&
            h.p.children(`Not loaded: ${missing.join(", ")}. A page here has only what its own file carries.`),
          Option.match(link, {
            onNone: () => null,
            onSome: (href) =>
              h.p.children(
                "The page asks to open ",
                h.a.attr("href", href).attr("target", "_blank").attr("rel", "noreferrer").children(href)
              )
          })
        )
    )
})

// --- Writing to the lead from a Markdown file ---------------------------------------

const QuoteButtonMessage = UiSchema.TaggedEnum({
  Selected: { text: Schema.Option(Schema.String) },
  Clicked: { text: Schema.String }
})
export const QuoteButtonEvents = UiSchema.TaggedEnum({ Quoted: { target: Target, text: Schema.String } })

// A selection may end past the document. What is around it can't be selected (styles.css), so its words are never in it.
const selectedInDocument = (): Option.Option<string> => {
  const selection = document.getSelection()
  const article = document.querySelector(".file-document")
  if (selection === null || article === null || !selection.containsNode(article, true)) return Option.none()
  return Option.liftPredicate(selection.toString().trim(), String.isNonEmpty)
}

/**
 * "Write to the lead", while text of the open document is selected. It sits at the foot of the page, clear of the menu
 * a phone shows at the selection. It follows the selection a moment late: a tap may clear the selection before it clicks.
 */
export const QuoteButton = Html.component({
  name: "QuoteButton",
  props: Schema.Struct({ target: Target }),
  model: Schema.Struct({ target: Target, text: Schema.Option(Schema.String) }),
  message: QuoteButtonMessage,
  events: QuoteButtonEvents,
  restore: false
}).make({
  // The target stays as it was at first: a file shows nothing the lead writes after that.
  init: ({ props }) => ({ target: props.target, text: Option.none() }),
  update: {
    Selected: ($, { text }) => $.evolve({ text: () => text }),
    Clicked: ($, { text }) =>
      $.evolve({ text: () => Option.none() }).emit(QuoteButtonEvents.Quoted({ target: $.model.target, text }))
  },
  subscriptions: () => [
    Subscription.make(
      "selection",
      Stream.suspend(() => Stream.fromEventListener(document, "selectionchange")).pipe(
        Stream.debounce("400 millis"),
        Stream.map(() => QuoteButtonMessage.Selected({ text: selectedInDocument() }))
      )
    )
  ],
  view: (h, { text }) =>
    h.div.children(
      Option.match(text, {
        onNone: () => null,
        onSome: (text) =>
          h.button
            .attr("type", "button")
            .class("button primary quote")
            .on("click", QuoteButtonMessage.Clicked({ text }))
            .children("Write to the lead")
      })
    )
})

// --- The page ------------------------------------------------------------------------

/**
 * Goes back to the task in history when the director came from it, so it opens where they had scrolled to, and opens it
 * otherwise. `history.back` would not do: a link within an HTML page adds an entry of its own.
 */
export class ReturnToTask extends Command.Service<ReturnToTask>()("app/ReturnToTask", {
  args: { href: Schema.String }
}) {
  static readonly layer = this.toLayer(
    Effect.map(Router.Router, (router) => ({ href }) => {
      // A browser without the Navigation API opens the task afresh.
      const before =
        "navigation" in window ? window.navigation.entries().slice(0, window.navigation.currentEntry?.index ?? 0) : []
      const task = before.findLast(({ url }) => url !== null && new URL(url).pathname === href)
      return task === undefined
        ? Effect.asVoid(router.navigate(href))
        : Effect.sync(() => void window.navigation.traverseTo(task.key))
    })
  )
}

export const FilePageMessage = UiSchema.TaggedEnum({
  Left: { href: Schema.String },
  TappedDownload: { file: Attachment },
  EndedShare: { failed: Schema.Boolean }
})

// An iPhone's Home Screen app opens a download over itself, with no way back. A Mac's is `standalone` too, but saves it.
const downloadTraps = () => "standalone" in navigator && navigator.standalone === true && navigator.maxTouchPoints > 0

export class ShareFile extends Command.Service<ShareFile>()("app/ShareFile", {
  args: { file: Attachment },
  success: FilePageMessage
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* Effect.map(HttpClient.HttpClient, HttpClient.filterStatusOk)
      // The sheet opens only within five seconds of a tap: after a slower read, the next tap finds the file here.
      const read = yield* Cache.makeWith(
        (href: string) => Effect.flatMap(client.get(href), ({ arrayBuffer }) => arrayBuffer),
        { capacity: 1, timeToLive: (exit) => (Exit.isSuccess(exit) ? "Infinity" : 0) }
      )
      const share = (shared: File) =>
        // Lockdown Mode has no `share`.
        navigator.share?.({ files: [shared] }).then(
          () => false,
          (cause) => !(cause instanceof DOMException && cause.name === "AbortError")
        ) ?? Promise.resolve(true)
      return ({ file }) =>
        Cache.get(read, file.href).pipe(
          Effect.flatMap((bytes) => Effect.promise(() => share(new File([bytes], file.name)))),
          Effect.orElseSucceed(() => true),
          Effect.map((failed) => FilePageMessage.EndedShare({ failed }))
        )
    })
  )
}

export const FilePage = Html.component({
  name: "FilePage",
  props: Schema.Struct({ id: Schema.String, file: Schema.String }),
  model: Schema.Struct({ shareFailed: Schema.Boolean }),
  message: FilePageMessage,
  queries: { task: { query: GetTask, args: ({ props }) => ({ id: props.id }) } }
}).make({
  init: () => ({ shareFailed: false }),
  update: {
    Left: ($, { href }) => $.run(Command.asNoop(ReturnToTask.make({ href }))),
    TappedDownload: ($, { file }) => $.run(ShareFile.make({ file })),
    EndedShare: ($, { failed }) => $.evolve({ shareFailed: () => failed })
  },
  head: ({ props, queries }) => [
    Head.title(
      AsyncResult.value(lastRead(queries.task)).pipe(
        Option.flatMap((task) => Array.findFirst(filesWith(task, props.file), ({ id }) => id === props.file)),
        Option.match({ onNone: () => "File", onSome: ({ name }) => name })
      )
    )
  ],
  view: (h, { shareFailed }) => {
    const { id } = h.props
    const task = AppRoute.Task.href({ params: { id } })
    const nothing = (words: string) =>
      h.div.class("loading").children(h.p.children(words), h.a.class("link").attr("href", task).children(`Task #${id}`))
    return AsyncResult.match(lastRead(h.queries.task), {
      onInitial: () => h.div.class("loading").children("Reading the Board…"),
      onFailure: (failure) =>
        nothing(
          isMissing(failure)
            ? `No task #${id} on the Board.`
            : "Couldn't read this file's task from the Board. Trying again…"
        ),
      onSuccess: ({ value: page }) => {
        const files = filesWith(page, h.props.file)
        return Option.match(
          Array.findFirstWithIndex(files, (file) => file.id === h.props.file),
          {
            onNone: () => nothing("This task has no such file."),
            onSome: ([file, at]) => {
              const step = (to: number, name: string, mark: string) =>
                Option.match(Array.get(files, to), {
                  onNone: () => h.span.class("step").attr("aria-hidden", "true").children(mark),
                  onSome: (other) =>
                    h.a
                      .class("step")
                      .attr("href", AppRoute.File.href({ params: { id, file: other.id } }))
                      .attr("aria-label", `${name}: ${other.name}`)
                      .children(mark)
                })
              return h.div.class("file-page").children(
                h.header.class("file-bar").children(
                  h.a
                    .class("back")
                    .attr("href", task)
                    .on(
                      "click",
                      // A click for a new tab stays the browser's.
                      ({ ctrl, meta, shift }) =>
                        ctrl || meta || shift ? undefined : FilePageMessage.Left({ href: task }),
                      { preventDefault: true }
                    )
                    .children(`‹ ${page.title}`),
                  h.div
                    .class("file-title")
                    .children(h.h1.children(file.name), h.span.class("file-note").children(fileNote(file))),
                  files.length > 1 &&
                    h.nav
                      .class("file-steps")
                      .attr("aria-label", "Files of this message")
                      .children(
                        step(at - 1, "Previous", "‹"),
                        `${at + 1} of ${files.length}`,
                        step(at + 1, "Next", "›")
                      ),
                  h.a
                    .class("button download")
                    .attr("href", file.href)
                    .attr("download", file.name)
                    .on("click", () => (downloadTraps() ? FilePageMessage.TappedDownload({ file }) : undefined), {
                      preventDefault: true
                    })
                    .children(shareFailed ? "Try again" : "Download")
                ),
                Match.value(file.kind).pipe(
                  Match.when("page", () => PageFrame(h, { key: file.id, props: { file } })),
                  Match.when("image", () => h.img.class("file-image").attr("src", file.href).attr("alt", file.name)),
                  Match.whenOr("document", "diff", "table", "text", "other", () =>
                    FileText(h, {
                      key: file.id,
                      props: {
                        file,
                        // Only a document reads it: another file would be drawn again with each reply on the task.
                        maxTask: Option.fromUndefinedOr(page.head).pipe(
                          Option.filter(() => file.kind === "document"),
                          Option.map(Number)
                        )
                      }
                    })
                  ),
                  Match.exhaustive
                )
              )
            }
          }
        )
      }
    })
  }
})
