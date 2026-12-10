import { describe, expect, it, vi } from "vitest"
import { handleTypeToSearchKeydown } from "./typeToSearch"

describe("type to search", () => {
  it("leaves keys a focused widget already handled alone", () => {
    const searchInput = { focus: vi.fn(), blur: vi.fn() } as unknown as HTMLInputElement
    const onEscape = vi.fn(() => "clear" as const)

    for (const key of ["+", "0", " ", "Escape"]) {
      handleTypeToSearchKeydown(
        { key, defaultPrevented: true } as KeyboardEvent,
        searchInput,
        onEscape
      )
    }

    expect(searchInput.focus).not.toHaveBeenCalled()
    expect(onEscape).not.toHaveBeenCalled()
  })
})
