/**
 * Markdown as a document to read: a brief, a worker's report, a thread
 * message, a lead's own notes, a question's details. It is drawn with Effect
 * UI's Markdown (CommonMark and tables, no raw HTML, `http(s)` links only),
 * and never read for data: what the app lays out comes from typed blocks, but for a worker's steps (core's `Steps`)
 * and the tables of an ask (`facts.ts`).
 *
 * A heading is a small label, since the page already has its own headline (a
 * file of its own keeps its `levels`), and `#123` in the text is a task on the
 * Board; a mention (`@[<principal>+<profile>]`) reads as `@<profile>`.
 */
import { profileOf } from "@orchestration/core/Domain"
import { type Html, Markdown, MarkdownParser } from "effect/ui/html"
import { AppRoute } from "./routes.ts"

// Parsed documents by their text: a page redraws far more often than its text changes.
const cache = new Map<string, Markdown.Document>()

export const read = (text: string): Markdown.Document => {
  const hit = cache.get(text)
  if (hit !== undefined) return hit
  const { document } = MarkdownParser.parseMarkdownLenient(text)
  if (cache.size > 300) cache.clear()
  cache.set(text, document)
  return document
}

const words = (block: Markdown.Block): number => JSON.stringify(block).split(/\s+/).length

/**
 * A document's opening: whole blocks up to about `limit` words, so a fold
 * never cuts a sentence. Its first block of text is always in it, however
 * long (a brief's Goal under its heading), and no heading is left with
 * nothing under it.
 */
export const opening = (document: Markdown.Document, limit: number): { document: Markdown.Document; more: boolean } => {
  const blocks: Array<Markdown.Block> = []
  let total = 0
  let text = false
  for (const block of document.blocks) {
    const n = words(block)
    if (text && total + n > limit) break
    blocks.push(block)
    total += n
    text = text || block._tag !== "Heading"
  }
  while (blocks.length > 1 && blocks.at(-1)?._tag === "Heading") blocks.pop()
  return { document: { blocks }, more: blocks.length < document.blocks.length }
}

// In a text node: a task, `#123`, or a mention, `@[<principal>+<profile>]`, which reads as `@<profile>`.
const inText = /(?<![\w&/#])#(\d{1,7})\b|@\[([^\]\s]+)\]/g

const headingAt = <M>(h: Html.H<M>, level: number) => {
  if (level === 1) return h.h2
  return level === 2 ? h.h3 : h.h4
}

/**
 * The document, drawn. `opening` shows only its opening. `maxTask` is the
 * newest ID the Board had when the page was read: a higher `#n` is something
 * else's number (a pull request), and stays text. `levels` keeps the headings'
 * levels. A link or image with no site of its own is only its words: the app
 * has nothing at that path.
 */
export const Doc = <M>(
  h: Html.H<M>,
  text: string | Markdown.Document,
  options: { readonly opening?: number; readonly maxTask?: number | null; readonly levels?: boolean } = {}
) => {
  const whole = typeof text === "string" ? read(text) : text
  const shown = options.opening === undefined ? whole : opening(whole, options.opening).document
  const isTask = (id: string) => options.maxTask == null || Number(id) <= options.maxTask
  return Markdown.view<M>(h, shown, {
    views: {
      Heading: (h, { level }, content) => (options.levels ? headingAt(h, level) : h.h4).children(content),
      Link: (h, link, content) =>
        URL.canParse(link.url)
          ? h.a.attr("href", link.url).attr("rel", "noreferrer").children(content)
          : h.span.children(content),
      // Board files are served by the app; any other image is a link, never a request to someone's server.
      Image: (h, image) => {
        const words = image.alt.length > 0 ? image.alt : image.url
        return URL.canParse(image.url) ? h.a.attr("href", image.url).children(words) : h.span.children(words)
      },
      Text: (h, text) => {
        const parts: Array<string | Html.Element<M, never, Html.EventsOf<"a">, HTMLAnchorElement, "a">> = []
        let last = 0
        for (const match of text.value.matchAll(inText)) {
          const [found, task, actor] = match
          const profile = profileOf(actor)
          if (task === undefined ? profile === undefined : !isTask(task)) continue
          parts.push(text.value.slice(last, match.index))
          parts.push(
            task === undefined
              ? `@${profile}`
              : h.a
                  .class("task-ref")
                  .attr("href", AppRoute.Task.href({ params: { id: task } }))
                  .children(found)
          )
          last = match.index + found.length
        }
        if (parts.length === 0) return text.value
        parts.push(text.value.slice(last))
        return h.span.children(parts)
      }
    }
  }).class("md")
}

/** Whether the document has more than its opening of `limit` words. */
export const hasMore = (text: string, limit: number) => opening(read(text), limit).more
