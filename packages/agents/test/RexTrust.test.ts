import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import * as RexTrust from "../src/RexTrust.ts"

const other = '-- >>> other-tool >>>\ndofile("/opt/other/init.lua")\n-- <<< other-tool <<<\n'
const changed = (edit: RexTrust.Edit) =>
  RexTrust.Edit.match(edit, {
    Same: () => Option.none(),
    Unclosed: () => Option.none(),
    Changed: ({ text }) => Option.some(text)
  })

describe("withBlock", () => {
  test("an empty or missing file gets the block alone", () => {
    expect(changed(RexTrust.withBlock(""))).toEqual(Option.some(`${RexTrust.block}\n`))
  })

  test("the block goes after the rest, with a blank line between, and is then the same", () => {
    const once = Option.getOrThrow(changed(RexTrust.withBlock(other.trimEnd())))
    expect(once).toBe(`${other}\n${RexTrust.block}\n`)
    expect(RexTrust.Edit.guards.Same(RexTrust.withBlock(once))).toBe(true)
  })

  test("a block that differs is replaced where it is, and nothing around it changes", () => {
    const old = RexTrust.block.replace("values = 1", "values = 2")
    const text = `${other}\n${old}\nrex.bind("ctrl-x", "noop")\n`
    expect(changed(RexTrust.withBlock(text))).toEqual(
      Option.some(`${other}\n${RexTrust.block}\nrex.bind("ctrl-x", "noop")\n`)
    )
  })

  test("a first line with no last line after it leaves the file alone", () => {
    const text = `${other}\n${RexTrust.block.split("\n")[0]}\nrex.bind("ctrl-x", "noop")\n`
    expect(RexTrust.Edit.guards.Unclosed(RexTrust.withBlock(text))).toBe(true)
  })

  test("the block trusts each flag Rex's built-in rule for claude does not, keeping its value", () => {
    expect(RexTrust.block).toContain(
      'rex.set("resume.trust.claude.flags.--append-system-prompt-file", { "keep", values = 1 })'
    )
  })
})
