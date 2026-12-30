import { Option } from "effect"

export const guardCardTaps = (root: HTMLElement) => {
  let focused = Option.none<Element>()
  const focusIn = (event: FocusEvent) => {
    focused = event.target instanceof Element ? Option.some(event.target) : Option.none()
  }
  const observer = new MutationObserver(() => {
    // The element with the focus left the page: a card's goes to the next card, any other's to the page.
    if (Option.exists(focused, (element) => !element.isConnected) && document.activeElement === document.body) {
      const next = Option.filter(focused, (element) => element.closest("[data-decision]:not(a)") !== null).pipe(
        Option.flatMapNullishOr(() => root.querySelector<HTMLElement>("[data-decision] .ask-title"))
      )
      focused = Option.none()
      Option.match(next, {
        onNone: () => root.querySelector("main")?.focus({ preventScroll: true }),
        onSome: (title) => title.focus()
      })
    }
  })
  observer.observe(root, { subtree: true, childList: true })
  // A question that arrives, changes or goes mid-press moves another button under the finger, in the same card or not.
  const decision = (target: EventTarget | null) =>
    target instanceof Element
      ? Option.fromNullishOr(target.closest("[data-decision], .ask button, .preview"))
      : Option.none<Element>()
  let pressed = Option.none<Element>()
  const pointerDown = (event: PointerEvent) => {
    pressed = decision(event.target)
  }
  const click = (event: MouseEvent) => {
    const ended = Option.getOrNull(decision(event.target))
    // The element itself: Option.contains takes two alike for one.
    const changed = Option.exists(pressed, (began) => began !== ended)
    pressed = Option.none()
    if (event.detail === 0 || !changed) return
    if (!(event.target instanceof Element) || !event.target.closest("main")) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  root.addEventListener("focusin", focusIn, true)
  root.addEventListener("pointerdown", pointerDown, true)
  root.addEventListener("click", click, true)
  return () => {
    observer.disconnect()
    root.removeEventListener("focusin", focusIn, true)
    root.removeEventListener("pointerdown", pointerDown, true)
    root.removeEventListener("click", click, true)
  }
}
