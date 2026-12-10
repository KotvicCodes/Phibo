// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import type { TagEntryRow } from "../lib/db/types"
import * as store from "../lib/tags/store"
import { mountComponent, type Mounted } from "../ui/component"
import { createTagsView, type TagsViewProps } from "./tagsView"

function entry(id: string, date = "2025-01-01"): TagEntryRow {
  return { id, date, tag: "Coffee", comment: "Same note", source: "user", sourceUpdatedAt: null, syncedAt: date }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
let mounted: Mounted<TagsViewProps> | undefined
function setup(overrides: Partial<TagsViewProps> = {}) {
  const host = document.createElement("div"); document.body.append(host)
  let props: TagsViewProps = {
    tagEntries: [], deletedTagRows: [], sessionDeletedTagRows: [], tagsViewDate: "2025-01-01",
    tagsFilterSearch: "", tagsFilterTags: [], dailyMetrics: [], availableTags: [], tagNightCounts: new Map(),
    showTagCounts: false, tagSortMode: "alpha", setTagSortMode: vi.fn(),
    onChange: (patch) => { props = { ...props, ...patch }; mounted!.update(props) }, ...overrides
  }
  mounted = mountComponent(host, createTagsView, props)
  return { host, update: (patch: Partial<TagsViewProps>) => { props = { ...props, ...patch }; mounted!.update(props) } }
}
afterEach(() => {
  mounted?.destroy(); mounted = undefined; vi.restoreAllMocks(); document.body.replaceChildren()
})

describe("tag editor state", () => {
  it("starts a fresh day-note input when two days have the same saved note", async () => {
    const { host, update } = setup({ tagEntries: [entry("one"), entry("two", "2025-01-02")] })
    const input = host.querySelector<HTMLInputElement>('[aria-label="Day note"]')!
    input.value = "Unsaved first-day edit"
    update({ tagsViewDate: "2025-01-02" }); await Promise.resolve()
    const next = host.querySelector<HTMLInputElement>('[aria-label="Day note"]')!
    expect(next.value).toBe("Same note")
    expect(next).not.toBe(input)
  })

  it("keeps same-day typing through unrelated renders", async () => {
    const { host, update } = setup({ tagEntries: [entry("one")] })
    const input = host.querySelector<HTMLInputElement>('[aria-label="Day note"]')!
    input.value = "Still typing"
    update({ showTagCounts: true }); await Promise.resolve()
    expect(host.querySelector('[aria-label="Day note"]')).toBe(input)
    expect(input.value).toBe("Still typing")
  })

  it("keeps a selected filter removable after its final user tag disappears", async () => {
    const { host, update } = setup({ tagEntries: [entry("one")], tagsFilterTags: ["Coffee"] })
    update({ tagEntries: [], availableTags: [] }); await Promise.resolve()
    const chip = host.querySelector<HTMLButtonElement>(".tags-filter-control .tag-picker button.active")
    expect(chip?.textContent?.trim()).toBe("Coffee")
    chip!.click(); await Promise.resolve()
    expect(host.querySelector(".tags-filter-control .tag-picker button.active")).toBeNull()
  })

  it("searches deleted labels without active tags and uses the correct empty state", async () => {
    const deleted = entry("one"); deleted.source = "oura"
    const { host, update } = setup({ deletedTagRows: [{ id: deleted.id, deletedAt: "2025-01-01", entry: deleted }] })
    expect(host.querySelector(".tags-filter-control input[type=search]")).not.toBeNull()
    update({ tagsFilterSearch: "no match" }); await Promise.resolve()
    expect(host.querySelector(".tags-filter-control .empty-state")?.textContent).toBe("No tags match your search.")
  })

  it("ignores repeated picker adds while a write is pending and releases on failure", async () => {
    const pending = deferred<TagEntryRow>()
    const add = vi.spyOn(store, "addUserTagEntry").mockReturnValueOnce(pending.promise).mockResolvedValueOnce(entry("new"))
    const { host } = setup({ tagEntries: [entry("other-day", "2025-01-02")] })
    host.querySelector<HTMLButtonElement>(".tags-add")!.click(); await Promise.resolve()
    const chip = Array.from(host.querySelectorAll<HTMLButtonElement>(".tags-picker-modal .tag-picker button")).find((node) => node.textContent?.trim() === "Coffee")!
    chip.click(); chip.click()
    expect(add).toHaveBeenCalledTimes(1)
    pending.reject(new Error("synthetic failure"))
    await vi.waitFor(() => expect(host.textContent).toContain("Could not save that tag."))
    chip.click()
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(2))
  })
  it("tracks picker writes by day and releases the guard after success", async () => {
    const first = deferred<TagEntryRow>()
    const second = deferred<TagEntryRow>()
    const add = vi.spyOn(store, "addUserTagEntry")
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(entry("third"))
    const other = entry("other-day", "2025-01-03")
    const { host, update } = setup({ tagEntries: [other] })
    host.querySelector<HTMLButtonElement>(".tags-add")!.click(); await Promise.resolve()
    const chip = Array.from(host.querySelectorAll<HTMLButtonElement>(".tags-picker-modal .tag-picker button"))
      .find((node) => node.textContent?.trim() === "Coffee")!
    chip.click()
    update({ tagsViewDate: "2025-01-02" }); await Promise.resolve()
    chip.click()
    expect(add).toHaveBeenCalledTimes(2)
    expect(add.mock.calls.map(([input]) => input.date)).toEqual(["2025-01-01", "2025-01-02"])
    first.resolve(entry("first")); second.resolve(entry("second", "2025-01-02"))
    await vi.waitFor(() => expect(host.querySelector(".tags-picker-modal .tag-picker button.active")).not.toBeNull())
    update({ tagEntries: [other] }); await Promise.resolve()
    chip.click()
    expect(add).toHaveBeenCalledTimes(3)
  })

})
