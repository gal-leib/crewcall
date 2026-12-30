/**
 * The tables in an ask's details, open above its options. The first cell asks for a drawing: `Split`, a whole in parts,
 * or `Tradeoff`, the options on two qualities. One that cannot be drawn whole stays a table.
 */
import { isRecommended, type Question, type QuestionOption } from "@orchestration/core/Question"
import { Array, Option } from "effect"
import type { Html, Markdown } from "effect/ui/html"
import { Doc, read } from "./markdown.ts"

/** The question a `Tradeoff` places the options of. A pick there is the pick on the option's card. */
interface Choice<M> {
  readonly question: Question
  readonly click: ((option: QuestionOption) => M) | null
  readonly picked: string | null
  readonly label: (name: string) => string
}

type Rows = ReadonlyArray<ReadonlyArray<string>>

const amount = /^(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/

const Split = <M>(h: Html.H<M>, head: ReadonlyArray<string>, rows: Rows) => {
  const sizes = rows.map(([, size = ""]) => (amount.test(size) ? Number(size.replaceAll(",", "")) : 0))
  const total = sizes.reduce((sum, size) => sum + size, 0)
  // A row for the total is not a part of the whole.
  const parts = rows.every(([name = ""]) => name !== "" && !/\b(total|sum|overall|all)\b/i.test(name))
  if (!parts || head.length > 3 || head[2] || rows.length < 2 || sizes.includes(0)) return null
  const shares = sizes.map((size) => (100 * size) / total)
  if (/%|percent/i.test(head[1] ?? "") && Math.round(total) !== 100) return null
  if (shares.some((share) => Math.round(share) % 100 === 0)) return null
  const color = (i: number) => `--part: color-mix(in oklab, #c98534 ${(100 * i) / (rows.length - 1)}%, var(--accent))`
  const bar = shares.map((share, i) => h.span.attr("style", `${color(i)}; flex-grow: ${share}`))
  const lines = rows.map(([name, size, note], i) => {
    const words = ` · ${Math.round(shares[i] ?? 0)}% · ${name}`
    return h.li
      .attr("style", color(i))
      .children(h.b.children(`${size} ${head[1]}`), words, h.div.class("muted").children(note))
  })
  return h.div
    .class("part")
    .children(h.div.class("split").attr("aria-hidden", "true").children(bar), h.ul.class("bullets").children(lines))
}

const level = (word = "") => Array.findFirstIndex(["low", "medium", "high"], (name) => name === word.toLowerCase())

const Tradeoff = <M>(
  h: Html.H<M>,
  head: ReadonlyArray<string>,
  rows: Rows,
  { click, label, picked, question }: Choice<M>
) => {
  // Each option's square of nine, from the top left: more of the first quality is to the right, of the second is up.
  const places = question.options.map(({ name }) => {
    const [, x, y] = rows.find(([option]) => option === name) ?? []
    return Option.map(Option.all([level(x), level(y)]), ([right, up]) => (2 - up) * 3 + right)
  })
  const squares = Array.getSomes(places)
  const placed = new Set(squares).size === places.length && places.length === rows.length
  if (!placed || head.length !== 3 || head.includes("")) return null
  const cells = Array.makeBy(9, (square) => {
    const option = question.options[squares.indexOf(square)]
    if (option === undefined) return h.div
    const [recommended, on] = [isRecommended(question, option), picked === option.name]
    const button = h.button
      .attr("type", "button")
      .attr("aria-pressed", `${on}`)
      .class(`button${recommended ? " primary" : ""}${on ? " picked" : ""}`)
      .children(label(option.name), recommended && [h.br, h.small.children("recommended")])
    return h.div.children(click === null ? button.disabled(true) : button.on("click", click(option)))
  })
  return [
    h.div.class("muted").children(`↑ ${head[2]}`),
    h.div.class("tradeoff").children(cells),
    h.div.class("muted").attr("style", "text-align: right").children(`${head[1]} →`)
  ]
}

export const Facts = <M>(h: Html.H<M>, text: string | null, choice: Choice<M> | null) =>
  read(text ?? "").blocks.map((table) => {
    if (table._tag !== "Table") return null
    const plain = Doc(h, { blocks: [table] })
    const cells = [table.headerRow, ...table.bodyRows].map((row) => row.cells.map(({ content }) => content))
    // A drawing holds plain words only: a link or a bold word would be lost.
    if (cells.flat(2).some(({ _tag }) => _tag !== "Text")) return plain
    const [head = [], ...rows] = cells.map((row) => row.map(([text]) => (text?._tag === "Text" ? text.value : "")))
    if (head[0] === "Split") return Split(h, head, rows) ?? plain
    const chart = head[0] === "Tradeoff" && choice !== null && Tradeoff(h, head, rows, choice)
    if (!chart) return plain
    return h.div.children(chart, h.details.class("fold").children(h.summary.children("As a table"), plain))
  })

/** The details without the tables that `Facts` shows; null when nothing is left. */
export const withoutTables = (text: string | null): Markdown.Document | null => {
  const blocks = read(text ?? "").blocks.filter(({ _tag }) => _tag !== "Table")
  return blocks.length > 0 ? { blocks } : null
}
