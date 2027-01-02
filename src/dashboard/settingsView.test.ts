// @vitest-environment happy-dom
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import * as backup from "../lib/tags/backup"
import { db } from "../lib/db"
import type { TagEntryRow } from "../lib/db/types"
import { createTransferCode, encryptPhoneTags, newPhoneTagId } from "../lib/tags/phoneTransfer"
import * as store from "../lib/tags/store"
import { importOuraFiles } from "../lib/oura/import"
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
    supportsApiSync: true,
    dailyMetrics: [], tagEntries: [], deletedTagRows: [], lastDedupeIds: [],
    excludeUntaggedDays: false, showTagCounts: false, tagTimingMode: "morning",
    exploreFavoriteMetrics: [], exploreHiddenMetrics: [], analysisDayCount: 0,
    excludedUntaggedDayCount: 0, updateExcludeUntaggedDays: vi.fn(),
    updateShowTagCounts: vi.fn(), updateTagTimingMode: vi.fn(), cycleExploreMetricPreference: vi.fn(),
    isImportOrSyncRunning: false, onDataDeleted: vi.fn(), onTagRenamed: vi.fn(),
    reloadData: async () => update({
      tagEntries: await db.tagEntries.getAllByIndex("date"), deletedTagRows: await db.deletedTagIds.toArray()
    }),
    onChange: (patch) => { props = { ...props, ...patch }; mounted!.update(props) }, ...overrides
  }
  mounted = mountComponent(host, createSettingsView, props)
  const update = (patch: Partial<SettingsViewProps>) => { props = { ...props, ...patch }; mounted!.update(props) }
  const button = (text: string) => Array.from(host.querySelectorAll("button")).find((node) => node.textContent?.trim() === text)!
  return { host, update, button, renamed: props.onTagRenamed }
}
beforeEach(async () => {
  await Promise.all([db.authTokens.clear(), db.dailyMetrics.clear(), db.tagEntries.clear(), db.deletedTagIds.clear(), db.importRuns.clear()])
})
afterEach(() => {
  mounted?.destroy(); mounted = undefined
  vi.restoreAllMocks()
  localStorage.clear()
  document.body.replaceChildren()
})

describe("settings tag operations", () => {
  it("keeps the submitted source label while a rename is pending", async () => {
    const pending = deferred<Awaited<ReturnType<typeof store.renameTag>>>()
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
    pending.resolve({ entries: [entry("coffee", "espresso")], tombstones: [] })
    await vi.waitFor(() => expect(renamed).toHaveBeenCalledWith("Coffee", "espresso"))
    expect(rename).toHaveBeenCalledWith("Coffee", "espresso")
  })

  it("deletes only the duplicate IDs confirmed before a backup wait", async () => {
    const old = [entry("one"), entry("two")]
    const newer = [...old, entry("three")]
    await db.tagEntries.bulkPut(newer)
    const pending = deferred<[TagEntryRow[], []]>()
    vi.spyOn(db, "transaction").mockReturnValueOnce(pending.promise)
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test")
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    const { button, update } = setup({ tagEntries: old })
    button("Remove 1 duplicates").click(); await Promise.resolve()
    button("Download backup, then remove").click()
    update({ tagEntries: newer }); await Promise.resolve()
    pending.resolve([old, []])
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

  it("exports persisted tags in date order, with deletion tombstones and experiments", async () => {
    const later = { ...entry("later"), date: "2025-01-03" }
    const earlier = { ...entry("earlier"), date: "2025-01-01" }
    const deleted = { id: "deleted", deletedAt: "2025-01-02", entry: entry("deleted") }
    await db.tagEntries.bulkPut([later, earlier])
    await db.deletedTagIds.put(deleted)
    const experiment = { id: "x", name: "No late coffee", startDate: "2025-01-01", plan: "1001" }
    localStorage.setItem("phibo.experiments", JSON.stringify([experiment]))
    const buildBackup = vi.spyOn(backup, "buildTagBackup")
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test")
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    // Loaded props can lag behind another tab's committed writes.
    const { button } = setup({ tagEntries: [later] })
    button("Export tags").click()
    await vi.waitFor(() => expect(buildBackup).toHaveBeenCalledWith([earlier, later], [deleted], [experiment]))
    expect(buildBackup.mock.results[0].value).toMatchObject({
      tagEntries: [earlier, later], deletedTagIds: [deleted], experiments: [experiment]
    })
  })

  it("exports a tag that another tab restores at the same moment", async () => {
    await db.tagEntries.put(entry("moving"))
    await store.deleteTagEntries(["moving"])
    const buildBackup = vi.spyOn(backup, "buildTagBackup")
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test")
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    const { button } = setup({ tagEntries: [entry("other")] })
    button("Export tags").click()
    await store.restoreTagEntriesExact(["moving"])
    await vi.waitFor(() => expect(buildBackup).toHaveBeenCalled())
    const [active, deleted] = buildBackup.mock.calls[0]
    expect([...active, ...deleted].map((row) => row.id)).toEqual(["moving"])
  })

  it("wipes all data stores, retains the API token, and cancels a pending restore", async () => {
    await importOuraFiles([new File(["day,score\n2025-01-01,80\n"], "dailysleep.csv")])
    await db.tagEntries.put(entry("stored"))
    await db.deletedTagIds.put({ id: "deleted", deletedAt: "2025-01-01", entry: entry("deleted") })
    const token = {
      id: "oura" as const, accessToken: "synthetic-token", expiresAt: null,
      scopes: [], tokenType: "bearer" as const, updatedAt: "2025-01-01"
    }
    await db.authTokens.put(token)
    const reading = deferred<string>()
    const file = { text: vi.fn(() => reading.promise) }
    const restoring = backup.restoreTagBackupFile(file)
    const rejected = expect(restoring).rejects.toThrow("Restore stopped because local data was deleted.")
    await vi.waitFor(() => expect(file.text).toHaveBeenCalled())
    expect(await db.dailyMetrics.count()).toBe(1)
    expect(await db.importRuns.count()).toBe(2)
    const onDataDeleted = vi.fn()
    const { button } = setup({ tagEntries: [entry("stored")], onDataDeleted })
    button("Delete local data").click()
    await Promise.resolve()
    button("Confirm delete").click()
    await vi.waitFor(() => expect(onDataDeleted).toHaveBeenCalledOnce())
    reading.resolve(JSON.stringify(backup.buildTagBackup([entry("restoring")], [])))
    await rejected
    expect(await db.dailyMetrics.count()).toBe(0)
    expect(await db.tagEntries.count()).toBe(0)
    expect(await db.deletedTagIds.count()).toBe(0)
    expect(await db.importRuns.count()).toBe(0)
    expect(await db.authTokens.get("oura")).toEqual(token)
  })
})

describe("results and focus after a saved change", () => {
  const type = async (host: HTMLElement, name: string) => {
    const input = host.querySelector<HTMLInputElement>('[aria-label="New tag name"]')!
    input.value = name
    input.dispatchEvent(new Event("input", { bubbles: true }))
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    await Promise.resolve()
  }
  const openRename = async (button: (text: string) => HTMLButtonElement, tag: string) => {
    button("Rename tags").click(); await Promise.resolve()
    button(tag).click(); await Promise.resolve()
  }
  const chooseFile = (host: HTMLElement, file: unknown) => {
    const input = host.querySelector<HTMLInputElement>('input[accept=".json,application/json"]')!
    Object.defineProperty(input, "files", { configurable: true, value: [file] })
    input.dispatchEvent(new Event("change", { bubbles: true }))
  }

  it("renames without reading the data again (#90)", async () => {
    const rows = [entry("one", "tea"), entry("two", "coffee")]
    await db.tagEntries.bulkPut(rows)
    const reloadData = vi.fn().mockRejectedValue(new Error("synthetic failure"))
    const { host, button } = setup({ tagEntries: rows, reloadData })
    await openRename(button, "Tea")
    await type(host, "Green tea")
    await vi.waitFor(() => expect(host.textContent).toContain("Renamed 1 entries to Green tea."))
    expect(button("Green tea")).toBeDefined()
    expect(button("Tea")).toBeUndefined()
    expect(host.querySelector("form")).toBeNull()
  })

  it("merges two tags only after a second click, for names shown on screen too (#121, #131)", async () => {
    const rows = [entry("one", "slept alone"), entry("two", "solo night")]
    await db.tagEntries.bulkPut(rows)
    const { host, button } = setup({ tagEntries: rows })
    await openRename(button, "Solo night")
    await type(host, "SLEEP solo")
    expect(host.textContent).toContain("Another tag already uses that name.")
    expect((await db.tagEntries.get("two"))?.tag).toBe("solo night")

    button("Merge").click()
    await vi.waitFor(async () => expect((await db.tagEntries.get("two"))?.tag).toBe("slept alone"))
  })

  const experiment = { id: "x", name: "No late coffee", startDate: "2025-01-01", plan: "1001" }

  it("restores experiments and says how many", async () => {
    const { host } = setup()

    chooseFile(host, { text: async () => JSON.stringify(backup.buildTagBackup([], [], [experiment])) })
    await vi.waitFor(() => expect(host.textContent).toContain("added 1 experiment"))
    expect(JSON.parse(localStorage.getItem("phibo.experiments")!)).toEqual([experiment])
  })

  // Found in review: an experiment alone could not be backed up or deleted.
  it("backs up and deletes an experiment without any tags or nights", async () => {
    localStorage.setItem("phibo.experiments", JSON.stringify([experiment]))
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test")
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    const { host, button } = setup()

    expect(button("Delete local data").disabled).toBe(false)
    button("Export experiments").click()
    await vi.waitFor(() =>
      expect(host.textContent).toContain("Started a download of 0 tag entries and 1 experiment.")
    )
  })

  it("does not bring experiments back after a wipe during the restore", async () => {
    const { host } = setup()
    const transaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>

    // The wipe lands right after the tags of the backup are written.
    vi.spyOn(db, "transaction").mockImplementationOnce((async (...args: unknown[]) => {
      await transaction(...args)
      await db.importRuns.clear()
    }) as never)
    chooseFile(host, { text: async () => JSON.stringify(backup.buildTagBackup([], [], [experiment])) })
    await vi.waitFor(() =>
      expect(host.textContent).toContain("Restore stopped because local data was deleted.")
    )
    expect(localStorage.getItem("phibo.experiments")).toBeNull()
  })

  it("reports a saved restore when only the refresh failed (#91)", async () => {
    const { host } = setup({ reloadData: () => Promise.reject(new Error("synthetic failure")) })
    chooseFile(host, { text: async () => JSON.stringify(backup.buildTagBackup([entry("one")], [])) })
    await vi.waitFor(() => expect(host.textContent).toContain("Restored 1 tags"))
    expect(host.textContent).toContain("The data is saved, but this page could not refresh.")
    expect(await db.tagEntries.count()).toBe(1)

    chooseFile(host, { text: async () => "{}" })
    await vi.waitFor(() => expect(host.textContent).toContain("not a Phibo tag backup"))
    expect(host.textContent).not.toContain("The data is saved")
  })

  it("counts only removed duplicates and offers no Undo for none (#92)", async () => {
    const rows = [entry("one"), entry("two")]
    await db.tagEntries.bulkPut(rows)
    const { host, button } = setup({ tagEntries: rows })
    await db.tagEntries.delete("two")
    button("Remove 1 duplicates").click(); await Promise.resolve()
    button("Remove without a backup").click()
    await vi.waitFor(() => expect(host.textContent).toContain("No duplicates were left to remove."))
    expect(button("Undo")).toBeUndefined()
    expect(await db.tagEntries.count()).toBe(1)
    // The list was out of date, so it is read again.
    await vi.waitFor(() => expect(button("Remove 1 duplicates")).toBeUndefined())
  })

  it("keeps focus in the cleanup dialog while waiting, then moves it to Undo (#88, #89)", async () => {
    const rows = [entry("one"), entry("two")]
    await db.tagEntries.bulkPut(rows)
    const pending = deferred<[TagEntryRow[], []]>()
    vi.spyOn(db, "transaction").mockReturnValueOnce(pending.promise)
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test")
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    const { host, button } = setup({ tagEntries: rows })
    const trigger = button("Remove 1 duplicates")
    trigger.focus(); trigger.click(); await Promise.resolve()
    const confirm = button("Download backup, then remove")
    confirm.focus(); confirm.click(); await Promise.resolve()

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!
    expect(document.activeElement).toBe(dialog)
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })
    dialog.dispatchEvent(tab)
    expect(tab.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(dialog)

    pending.resolve([rows, []])
    await vi.waitFor(() => expect(document.activeElement).toBe(button("Undo")))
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
  // Read as text: happy-dom implements neither :focus-within nor an outline
  // whose color is a variable.
  expect(style.textContent).toMatch(
    /\.settings-tag-backup-button:focus-within \{\s*outline: 2px solid var\(--accent\);/
  )

  Object.defineProperty(input, "files", { value: [new File(["{}"], "backup.json")] })
  input.dispatchEvent(new Event("change", { bubbles: true }))
  await Promise.resolve()
  expect(input.disabled).toBe(true)
  pending.resolve({ added: 0, updated: 0, skipped: 0, deleted: 0, invalidRows: 0, addedExperiments: 0 })
  await vi.waitFor(() => expect(input.disabled).toBe(false))
})

describe("tags from the phone", () => {
  it("shows the whole code field, not a checkbox sized one", () => {
    const style = document.createElement("style")
    style.textContent = readFileSync("src/dashboard/settingsView.css", "utf8")
    document.body.append(style)
    const { host } = setup()
    const code = host.querySelector('[aria-label="Code from the phone app"]')!
    const checkbox = host.querySelector('input[type="checkbox"]')!

    expect(getComputedStyle(code).width).toBe("208px")
    expect(getComputedStyle(checkbox).width).toBe("20px")
    style.remove()
  })

  it("imports a phone file with its code and shows the new tags", async () => {
    const code = createTransferCode()
    const createdAt = "2026-01-02T08:00:00.000Z"
    const text = await encryptPhoneTags(
      { tags: [{ id: newPhoneTagId(), date: "2026-01-02", tag: "sauna", createdAt }], removed: [], notes: [] },
      code
    )
    const { host, button } = setup()
    const choose = async (value: string) => {
      const codeInput = host.querySelector<HTMLInputElement>('[aria-label="Code from the phone app"]')!
      codeInput.value = value
      codeInput.dispatchEvent(new Event("input", { bubbles: true }))
      await Promise.resolve()
      const input = host.querySelector<HTMLInputElement>('[aria-label="Phone file"]')!
      expect(input.disabled).toBe(false)
      Object.defineProperty(input, "files", { configurable: true, value: [{ text: async () => text }] })
      input.dispatchEvent(new Event("change", { bubbles: true }))
    }

    expect(host.querySelector<HTMLInputElement>('[aria-label="Phone file"]')!.disabled).toBe(true)
    await choose(createTransferCode())
    await vi.waitFor(() => expect(host.textContent).toContain("The code does not match"))
    await choose(code)
    await vi.waitFor(() => expect(host.textContent).toContain("Added 1 tags"))
    button("Rename tags").click()
    await vi.waitFor(() => expect(button("Sauna")).toBeDefined())
  })
})
