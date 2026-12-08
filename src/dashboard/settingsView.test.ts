// @vitest-environment happy-dom
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import * as backup from "../lib/tags/backup"
import { db } from "../lib/db"
import type { TagEntryRow } from "../lib/db/types"
import * as store from "../lib/tags/store"
import { mountComponent, type Mounted } from "../ui/component"
import { createSettingsView, type SettingsViewProps } from "./settingsView"

function entry(id: string, tag = "Coffee"): TagEntryRow {
  return { id, tag, date: "2025-01-01", comment: null, source: "user", sourceUpdatedAt: null, syncedAt: "2025-01-01" }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
let mounted: Mounted<SettingsViewProps> | undefined
function setup(overrides: Partial<SettingsViewProps> = {}) {
  const host = document.createElement("div")
  document.body.append(host)
  let props: SettingsViewProps = {
    dailyMetrics: [], tagEntries: [], deletedTagRows: [], lastDedupeIds: [],
    excludeUntaggedDays: false, showTagCounts: false, tagTimingMode: "morning",
    exploreFavoriteMetrics: [], exploreHiddenMetrics: [], analysisDayCount: 0,
    excludedUntaggedDayCount: 0, updateExcludeUntaggedDays: vi.fn(),
    updateShowTagCounts: vi.fn(), updateTagTimingMode: vi.fn(), cycleExploreMetricPreference: vi.fn(),
    isImportOrSyncRunning: false, onDataDeleted: vi.fn(), onTagRenamed: vi.fn(),
    onChange: (patch) => { props = { ...props, ...patch }; mounted!.update(props) }, ...overrides
  }
  mounted = mountComponent(host, createSettingsView, props)
  const update = (patch: Partial<SettingsViewProps>) => { props = { ...props, ...patch }; mounted!.update(props) }
  const button = (text: string) => Array.from(host.querySelectorAll("button")).find((node) => node.textContent?.trim() === text)!
  return { host, update, button, renamed: props.onTagRenamed }
}
beforeEach(async () => {
  await Promise.all([db.dailyMetrics.clear(), db.tagEntries.clear(), db.deletedTagIds.clear(), db.importRuns.clear()])
})
afterEach(() => {
  mounted?.destroy(); mounted = undefined
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe("settings tag operations", () => {
  it("keeps the submitted source label while a rename is pending", async () => {
    const pending = deferred<{ renamedCount: number }>()
    const rename = vi.spyOn(store, "renameTag").mockReturnValue(pending.promise)
    const { host, button, renamed } = setup({ tagEntries: [entry("coffee"), entry("tea", "Tea")] })
    button("Rename tags").click(); await Promise.resolve()
    button("Coffee").click(); await Promise.resolve()
    const input = host.querySelector<HTMLInputElement>('[aria-label="New tag name"]')!
    input.value = "Espresso"; input.dispatchEvent(new Event("input", { bubbles: true }))
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    await Promise.resolve()
    expect(button("Tea").disabled).toBe(true)
    button("Tea").click()
    pending.resolve({ renamedCount: 1 })
    await vi.waitFor(() => expect(renamed).toHaveBeenCalledWith("Coffee", "espresso"))
    expect(rename).toHaveBeenCalledWith("Coffee", "espresso")
  })

  it("deletes only the duplicate IDs confirmed before a backup wait", async () => {
    const old = [entry("one"), entry("two")]
    const newer = [...old, entry("three")]
    await db.tagEntries.bulkPut(newer)
    const pending = deferred<TagEntryRow[]>()
    vi.spyOn(db.tagEntries, "orderBy").mockReturnValue({ toArray: () => pending.promise } as never)
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test")
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    const { button, update } = setup({ tagEntries: old })
    button("Remove 1 duplicates").click(); await Promise.resolve()
    button("Download backup, then remove").click()
    update({ tagEntries: newer }); await Promise.resolve()
    pending.resolve(old)
    await vi.waitFor(async () => expect(await db.tagEntries.get("two")).toBeUndefined())
    expect(await db.tagEntries.get("three")).toBeDefined()
  })

  it("offers local-data deletion for loaded tombstones without active rows", () => {
    const { button } = setup({ deletedTagRows: [{ id: "deleted", deletedAt: "2025-01-01" }] })
    expect(button("Delete local data")?.disabled).toBe(false)
  })

  it("finds tombstones in storage when no loaded rows contain them", async () => {
    await db.deletedTagIds.put({ id: "deleted", deletedAt: "2025-01-01" })
    const { button } = setup()
    await vi.waitFor(() => expect(button("Delete local data")?.disabled).toBe(false))
  })
})

it("keeps Restore tags focusable and natively disables it during restoration", async () => {
  const style = document.createElement("style")
  style.textContent = readFileSync("src/dashboard/settingsView.css", "utf8")
  document.body.append(style)
  const pending = deferred<Awaited<ReturnType<typeof backup.restoreTagBackupFile>>>()
  vi.spyOn(backup, "restoreTagBackupFile").mockReturnValue(pending.promise)
  const { host } = setup()
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!
  expect(getComputedStyle(input).display).not.toBe("none")
  expect(input.tabIndex).toBe(0)
  input.focus()
  expect(document.activeElement).toBe(input)
  // happy-dom does not implement :focus-within matching.
  const focusRule = Array.from(style.sheet!.cssRules).find((rule) =>
    rule instanceof CSSStyleRule && rule.selectorText === ".settings-tag-backup-button:focus-within"
  ) as CSSStyleRule
  expect(focusRule.style.outlineStyle).toBe("solid")

  Object.defineProperty(input, "files", { value: [new File(["{}"], "backup.json")] })
  input.dispatchEvent(new Event("change", { bubbles: true }))
  await Promise.resolve()
  expect(input.disabled).toBe(true)
  pending.resolve({ added: 0, skipped: 0, deleted: 0, invalidRows: 0 })
  await vi.waitFor(() => expect(input.disabled).toBe(false))
})
