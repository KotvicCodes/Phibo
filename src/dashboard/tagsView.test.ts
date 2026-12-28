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
    tagEntries: [], deletedTagRows: [], sessionDeletedTagRows: [], today: "2025-01-10", tagsViewDate: "2025-01-01",
    tagsFilterSearch: "", tagsFilterTags: [], dailyMetrics: [], availableTags: [], tagNightCounts: new Map(),
    showTagCounts: false, tagSortMode: "alpha", setTagSortMode: vi.fn(), setDayInUse: vi.fn(),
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

  it("keeps a query typed while an added tag is being saved (#93)", async () => {
    const pending = deferred<TagEntryRow>()
    vi.spyOn(store, "addUserTagEntry").mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ...entry("two"), tag: "yoga" })
    const { host } = setup()
    host.querySelector<HTMLButtonElement>(".tags-add")!.click(); await Promise.resolve()
    const search = host.querySelector<HTMLInputElement>(".tags-picker-modal input")!
    const type = async (text: string) => {
      search.value = text; search.dispatchEvent(new Event("input", { bubbles: true })); await Promise.resolve()
    }
    await type("sauna")
    host.querySelector<HTMLButtonElement>(".tags-create")!.click()
    await type("yoga")
    pending.resolve({ ...entry("one"), tag: "sauna" })
    await vi.waitFor(() => expect(host.querySelector(".tags-chip-list")!.textContent).toContain("Sauna"))
    expect(search.value).toBe("yoga")
    host.querySelector<HTMLButtonElement>(".tags-create")!.click()
    await vi.waitFor(() => expect(search.value).toBe(""))
  })

  it("offers an existing tag, not a second one, for the name shown on screen (#131)", async () => {
    const { host } = setup({ tagEntries: [{ ...entry("one", "2025-01-02"), tag: "slept alone" }] })
    host.querySelector<HTMLButtonElement>(".tags-add")!.click(); await Promise.resolve()
    const search = host.querySelector<HTMLInputElement>(".tags-picker-modal input")!
    search.value = "Sleep solo"; search.dispatchEvent(new Event("input", { bubbles: true })); await Promise.resolve()
    expect(host.querySelector(".tags-create")).toBeNull()
    expect(host.querySelector(".tags-picker-modal .tag-picker button")!.textContent).toBe("Sleep Solo")
  })
})

describe("day notes", () => {
  const save = (field: HTMLTextAreaElement, text: string) => {
    field.value = text
    field.dispatchEvent(new Event("change", { bubbles: true }))
  }

  it("keeps line breaks and trims the rest (#132)", async () => {
    const update = vi.spyOn(store, "updateDayComment").mockResolvedValue({ entries: [], tombstones: [] })
    const note = "first line\nsecond line"
    const { host } = setup({ tagEntries: [{ ...entry("one"), comment: note }] })
    const field = host.querySelector<HTMLTextAreaElement>('[aria-label="Day note"]')!
    expect(field.value).toBe(note)
    save(field, "  first   line \r\n second line!\n ")
    expect(update).toHaveBeenCalledWith("2025-01-01", "first line\nsecond line!", note)
    await vi.waitFor(() => expect(host.textContent).toContain("changed in another tab"))
  })

  it("shows and edits each tag's own note (#120)", async () => {
    const wine = { ...entry("one"), tag: "wine", comment: "two glasses" }
    const stress = { ...entry("two"), tag: "stress", comment: "deadline" }
    vi.spyOn(store, "updateDayComment").mockResolvedValue({
      entries: [{ ...stress, comment: "big deadline" }], tombstones: []
    })
    const { host } = setup({ tagEntries: [wine, stress] })
    const field = (tag: string) =>
      host.querySelector<HTMLTextAreaElement>(`[aria-label="Note for ${tag}"]`)!
    save(field("Stress"), "big deadline")
    expect(store.updateDayComment).toHaveBeenCalledWith("2025-01-01", "big deadline", "deadline")
    await vi.waitFor(() => expect(host.querySelector('[title="big deadline"]')).not.toBeNull())
    expect(field("Wine").value).toBe("two glasses")
  })

  it("offers an empty note for the tags without one", () => {
    const update = vi.spyOn(store, "updateDayComment").mockResolvedValue({ entries: [], tombstones: [] })
    const { host } = setup({
      tagEntries: [
        { ...entry("one"), tag: "sauna", comment: null },
        { ...entry("two"), tag: "wine", comment: "two glasses" },
        { ...entry("three"), tag: "yoga", comment: null }
      ]
    })
    const fields = [...host.querySelectorAll<HTMLTextAreaElement>(".tags-comment-rows textarea")]
    expect(fields.map((field) => [field.getAttribute("aria-label"), field.value])).toEqual([
      ["Note for Sauna, Yoga", ""],
      ["Note for Wine", "two glasses"]
    ])
    expect(host.querySelector<HTMLDetailsElement>(".tags-comment-editor")!.open).toBe(true)
    save(fields[0], "long session")
    expect(update).toHaveBeenCalledWith("2025-01-01", "long session", "")
  })

  it("keeps typing in one note while another one is saved", async () => {
    const stress = { ...entry("one"), tag: "stress", comment: "deadline" }
    const wine = { ...entry("two"), tag: "wine", comment: "two glasses" }
    const pending = deferred<Awaited<ReturnType<typeof store.updateDayComment>>>()
    vi.spyOn(store, "updateDayComment").mockReturnValue(pending.promise)
    const { host } = setup({ tagEntries: [stress, wine] })
    const [first, second] = host.querySelectorAll<HTMLTextAreaElement>(".tags-comment-rows textarea")
    save(first, "big deadline")
    second.value = "three gla"
    pending.resolve({ entries: [{ ...stress, comment: "big deadline" }], tombstones: [] })
    await vi.waitFor(() => expect(host.querySelector('[title="big deadline"]')).not.toBeNull())

    expect([...host.querySelectorAll(".tags-comment-rows textarea")]).toEqual([first, second])
    expect(second.value).toBe("three gla")
    expect(second.getAttribute("aria-label")).toBe("Note for Wine")
  })
})
