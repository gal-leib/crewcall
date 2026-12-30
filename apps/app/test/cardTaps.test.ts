import { expect, test } from "bun:test"
import { guardCardTaps } from "../src/client/cardTaps.ts"

/** An element as the guard reads one: `closest`, for a list of `.class`, `tag` or `[attribute]`, each maybe inside another. */
class Part {
  readonly isConnected = true
  constructor(
    readonly names: ReadonlyArray<string>,
    readonly parent?: Part
  ) {}
  matches(selector: string): boolean {
    const [own = "", ...outer] = selector.trim().split(" ").toReversed()
    return (
      this.names.includes(own) && (outer.length === 0 || this.parent?.closest(outer.toReversed().join(" ")) != null)
    )
  }
  closest(selectors: string): Part | null {
    return selectors.split(",").some((selector) => this.matches(selector))
      ? this
      : (this.parent?.closest(selectors) ?? null)
  }
}

const main = new Part(["main"])
const card = new Part([".ask"], main)
const question = new Part(["[data-decision]"], card)
const option = new Part(["button"], question)
const label = new Part(["span"], option)
const other = new Part(["button"], question)
const row = new Part(["button", ".preview"], card)
const next = new Part(["button"], new Part(["[data-decision]"], card))
const outside = new Part(["button", ".preview"], main)

/** Whether a press on one element that ends on another is let through. */
const goesThrough = (from: Part, to: Part) => {
  const before = { Element: globalThis.Element, MutationObserver: globalThis.MutationObserver }
  Object.assign(globalThis, {
    Element: Part,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    }
  })
  try {
    const listeners = new Map<string, (event: object) => void>()
    const root = {
      addEventListener: (type: string, on: (event: object) => void) => listeners.set(type, on),
      removeEventListener: () => {}
    }
    const dispose = guardCardTaps(root as unknown as HTMLElement)
    let through = true
    listeners.get("pointerdown")?.({ target: from })
    listeners.get("click")?.({
      target: to,
      detail: 1,
      preventDefault: () => {},
      stopImmediatePropagation: () => {
        through = false
      }
    })
    dispose()
    return through
  } finally {
    Object.assign(globalThis, before)
  }
}

test("a tap that ends on the button it began on goes through", () => {
  for (const button of [option, row, outside]) expect(goesThrough(button, button)).toBe(true)
  expect(goesThrough(label, option)).toBe(true)
})

test("a card that changes under the finger picks nothing", () => {
  // A second question arrives, and the request's name pushes the options down.
  expect(goesThrough(other, option)).toBe(false)
  // It is withdrawn, and they move up again.
  expect(goesThrough(option, other)).toBe(false)
  // The open question goes, and the row's own question opens with Accept where the row was.
  expect(goesThrough(row, next)).toBe(false)
  expect(goesThrough(outside, next)).toBe(false)
})
