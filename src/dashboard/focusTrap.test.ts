// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { trapFocus } from "./focusTrap"

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren() })

it("cycles between buttons and a native details summary", () => {
  const dialog = document.createElement("section")
  const first = document.createElement("button")
  const details = document.createElement("details")
  const summary = document.createElement("summary")
  details.append(summary); dialog.append(first, details); document.body.append(dialog)
  for (const element of [first, summary]) {
    Object.defineProperty(element, "offsetParent", { get: () => document.body })
  }
  const trap = trapFocus(dialog)
  try {
    summary.focus()
    const forward = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })
    summary.dispatchEvent(forward)
    expect(forward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)
    const backward = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })
    first.dispatchEvent(backward)
    expect(backward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(summary)
  } finally { trap.destroy() }
})

it("cancels deferred initial focus when a dialog closes before the frame", () => {
  vi.spyOn(window, "requestAnimationFrame").mockReturnValue(42)
  const cancel = vi.spyOn(window, "cancelAnimationFrame")
  const dialog = document.createElement("section")
  const trap = trapFocus(dialog)
  trap.destroy()
  expect(cancel).toHaveBeenCalledWith(42)
})
