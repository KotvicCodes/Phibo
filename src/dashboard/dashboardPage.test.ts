// @vitest-environment happy-dom
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../lib/db"
import * as changeFeed from "../lib/db/changeFeed"
import * as loaders from "../lib/db/loaders"
import type { TagEntryRow } from "../lib/db/types"
import { mountComponent, type Mounted } from "../ui/component"
import { createDashboardPage, type DashboardPageProps } from "./dashboardPage"

const loadTags = loaders.loadStoredTagEntries
let mounted: Mounted<DashboardPageProps> | undefined
let changeInOtherTab: (change: changeFeed.ExternalDataChange) => void

function entry(id: string, tag = "Coffee", date = "2025-01-01"): TagEntryRow {
  return { id, tag, date, comment: null, source: "user", sourceUpdatedAt: null, syncedAt: date }
}

function setup(view = "tags") {
  localStorage.setItem("phibo.activeView", view)
  const host = document.createElement("div")

  document.body.append(host)
  mounted = mountComponent(host, createDashboardPage, { supportsApiSync: false })

  const button = (text: string) =>
    Array.from(host.querySelectorAll("button")).find((node) => node.textContent?.trim() === text)!
  const message = () => host.querySelector(".import-modal")?.textContent ?? ""
  const importCsv = async (name: string, text: string) => {
    button("Import data").click()
    await vi.waitFor(() => expect(host.querySelector(".import-modal")).not.toBeNull())
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!

    Object.defineProperty(input, "files", { value: [new File([text], name)], configurable: true })
    input.dispatchEvent(new Event("change", { bubbles: true }))
  }

  return { host, button, importCsv, message }
}

// Lets the next reload read the stored tags, then holds the result back.
function holdNextReload() {
  let release!: () => void
  const gate = new Promise<void>((done) => (release = done))
  const read = vi.fn()

  vi.spyOn(loaders, "loadStoredTagEntries").mockImplementationOnce(async () => {
    const rows = await loadTags()

    read()
    await gate
    return rows
  })

  return { read, release }
}

const activeChips = (host: HTMLElement) =>
  Array.from(host.querySelectorAll(".tags-strip-day-panel .tags-chip:not(.tags-add):not(.tags-crossed)"))
    .map((chip) => chip.textContent?.trim())

beforeEach(async () => {
  vi.spyOn(changeFeed, "onExternalDataChange").mockImplementation((onChange) => {
    changeInOtherTab = onChange
    return () => {}
  })
  await Promise.all([
    db.authTokens.clear(), db.dailyMetrics.clear(), db.tagEntries.clear(),
    db.deletedTagIds.clear(), db.importRuns.clear()
  ])
})

afterEach(() => {
  mounted?.destroy()
  mounted = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.clear()
  document.body.replaceChildren()
})

describe("edits during a reload (#130)", () => {
  it("keeps an added and a deleted tag as the user left them", async () => {
    await db.tagEntries.bulkPut([entry("coffee"), entry("tea", "Tea", "2025-01-02")])
    const { host } = setup()
    await vi.waitFor(() => expect(host.querySelector('[data-date="2025-01-01"]')).not.toBeNull())
    host.querySelector<HTMLElement>('[data-date="2025-01-01"]')!.click()
    await vi.waitFor(() => expect(activeChips(host)).toEqual(["Coffee"]))

    const reload = holdNextReload()
    changeInOtherTab({ wiped: false })
    await vi.waitFor(() => expect(reload.read).toHaveBeenCalled())
    host.querySelector<HTMLElement>(".tags-strip-day-panel .tags-chip")!.click()
    await vi.waitFor(() => expect(activeChips(host)).toEqual([]))
    host.querySelector<HTMLElement>(".tags-strip-day-panel .tags-add")!.click()
    await vi.waitFor(() => expect(host.querySelector(".tags-picker-modal")).not.toBeNull())
    Array.from(host.querySelectorAll<HTMLElement>(".tags-picker-modal .tag-picker button"))
      .find((node) => node.textContent?.trim() === "Tea")!.click()
    await vi.waitFor(() => expect(activeChips(host)).toEqual(["Tea"]))

    const tagReads = vi.mocked(loaders.loadStoredTagEntries)
    reload.release()
    await vi.waitFor(() => expect(tagReads).toHaveBeenCalledTimes(2))
    await new Promise((done) => setTimeout(done, 30))
    expect(activeChips(host)).toEqual(["Tea"])
  })

  it("keeps a renamed tag", async () => {
    await db.tagEntries.put(entry("coffee"))
    const { host, button } = setup("settings")
    await vi.waitFor(() => expect(button("Rename tags")?.disabled).toBe(false))
    button("Rename tags").click()
    await vi.waitFor(() => expect(button("Coffee")).toBeDefined())
    button("Coffee").click()
    await vi.waitFor(() => expect(host.querySelector('[aria-label="New tag name"]')).not.toBeNull())
    const input = host.querySelector<HTMLInputElement>('[aria-label="New tag name"]')!
    input.value = "Espresso"
    input.dispatchEvent(new Event("input", { bubbles: true }))

    const reload = holdNextReload()
    changeInOtherTab({ wiped: false })
    await vi.waitFor(() => expect(reload.read).toHaveBeenCalled())
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    await vi.waitFor(async () => expect((await db.tagEntries.get("coffee"))?.tag).not.toBe("Coffee"))
    await new Promise((done) => setTimeout(done, 30))
    reload.release()
    await new Promise((done) => setTimeout(done, 30))
    button("Tags").click()
    await vi.waitFor(() => expect(host.querySelector('.tags-log-table [data-date="2025-01-01"]')?.textContent).toContain("Espresso"))
  })

  it("drops a reload that finishes after a newer one", async () => {
    await db.tagEntries.put(entry("coffee"))
    const { host } = setup()
    await vi.waitFor(() => expect(host.querySelector('[data-date="2025-01-01"]')).not.toBeNull())
    const older = holdNextReload()
    changeInOtherTab({ wiped: false })
    await vi.waitFor(() => expect(older.read).toHaveBeenCalled())
    await db.tagEntries.put(entry("tea", "Tea", "2025-01-02"))
    changeInOtherTab({ wiped: false })
    const row = () => host.querySelector('.tags-log-table [data-date="2025-01-02"]')?.textContent
    await vi.waitFor(() => expect(row()).toContain("Tea"))
    older.release()
    await new Promise((done) => setTimeout(done, 30))
    expect(row()).toContain("Tea")
  })
})

describe("storage that cannot be read (#109)", () => {
  it("says the data is not deleted, and shows it after a retry", async () => {
    await db.dailyMetrics.put({ date: "2025-01-01", sleepScore: 80, syncedAt: "2025-01-01" } as never)
    vi.spyOn(loaders, "loadStoredDailyMetrics").mockRejectedValueOnce(new Error("synthetic-secret"))
    const { host, button } = setup("insights")

    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).not.toBeNull())
    expect(host.textContent).toContain("could not read your saved data. It has not been deleted.")
    expect(host.textContent).not.toContain("synthetic-secret")
    expect(host.textContent).not.toMatch(/n\/a|to begin/)
    expect(host.querySelector(".metric-grid")).toBeNull()
    expect(button("Import data").disabled).toBe(true)

    button("Retry").click()
    await vi.waitFor(() => expect(host.querySelector(".metric-grid")?.textContent).toContain("80"))
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(button("Import data").disabled).toBe(false)
  })

  it("reports a database that does not open", async () => {
    vi.resetModules()
    const open = vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new DOMException("synthetic", "UnknownError")
    })
    const page = await import("./dashboardPage")
    const host = document.createElement("div")

    mounted = mountComponent(host, page.createDashboardPage, { supportsApiSync: false })
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).not.toBeNull())
    open.mockRestore()
    Array.from(host.querySelectorAll("button")).find((node) => node.textContent === "Retry")!.click()
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeNull())
  })

  it("keeps the last data when a refresh fails", async () => {
    await db.tagEntries.put(entry("coffee"))
    const { host, button } = setup()
    const row = () => host.querySelector('.tags-log-table [data-date="2025-01-01"]')?.textContent
    await vi.waitFor(() => expect(row()).toContain("Coffee"))
    vi.spyOn(loaders, "loadStoredTagEntries").mockRejectedValueOnce(new Error("synthetic"))
    changeInOtherTab({ wiped: false })
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not refresh"))
    expect(row()).toContain("Coffee")
    button("Retry").click()
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeNull())
    expect(row()).toContain("Coffee")
  })

  it("keeps the notice when an older load succeeds after a newer one failed", async () => {
    await db.tagEntries.put(entry("coffee"))
    const { host } = setup()
    await vi.waitFor(() => expect(host.querySelector('[data-date="2025-01-01"]')).not.toBeNull())
    const older = holdNextReload()
    changeInOtherTab({ wiped: false })
    await vi.waitFor(() => expect(older.read).toHaveBeenCalled())
    vi.spyOn(loaders, "loadStoredDailyMetrics").mockRejectedValueOnce(new Error("synthetic"))
    changeInOtherTab({ wiped: false })
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).not.toBeNull())
    older.release()
    await new Promise((done) => setTimeout(done, 30))
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
  })

  it("removes data deleted in another tab even when the refresh fails", async () => {
    await db.tagEntries.put(entry("coffee"))
    const { host } = setup()
    await vi.waitFor(() => expect(host.textContent).toContain("Coffee"))
    vi.spyOn(loaders, "loadStoredTagEntries").mockRejectedValueOnce(new Error("synthetic"))
    changeInOtherTab({ wiped: true })
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).not.toBeNull())
    expect(host.textContent).not.toContain("Coffee")
  })
})

it("counts the days the analysis reads in Settings", async () => {
  // Same-day tagging: the tag of the 2nd belongs to the night of the 3rd,
  // which has a row of its own because the 2nd has an activity score.
  localStorage.setItem("phibo.tagTimingMode", "sameDay")
  await db.dailyMetrics.bulkPut(
    ["2025-01-01", "2025-01-02"].map(
      (date) => ({ date, sleepScore: 80, activityScore: 70, syncedAt: date }) as never
    )
  )
  await db.tagEntries.put(entry("coffee", "Coffee", "2025-01-02"))
  const { host } = setup("settings")
  await vi.waitFor(() => expect(host.textContent).toContain("1 of 3 days"))
  expect(host.textContent).toContain("2 untagged days excluded.")
})

describe("import messages (#129)", () => {
  it("keeps the success message when only the refresh failed", async () => {
    const { importCsv, message, host } = setup()
    await vi.waitFor(() => expect(host.querySelector(".tags-empty")).not.toBeNull())
    vi.spyOn(loaders, "loadStoredDailyMetrics").mockRejectedValueOnce(new Error("synthetic"))
    await importCsv("dailysleep.csv", "day,score\n2025-01-01,80\n")
    await vi.waitFor(() => expect(message()).toContain("Imported 1 days"))
    expect(message()).toContain("could not refresh")
    expect(message()).not.toContain("Could not import")
    expect(await db.dailyMetrics.get("2025-01-01")).toBeDefined()
  })

  it("still reports an import that failed", async () => {
    const { importCsv, message } = setup()
    await importCsv("notes.txt", "synthetic")
    await vi.waitFor(() => expect(message()).not.toMatch(/to begin|Reading/))
    expect(message()).not.toContain("Imported")
    expect(await db.dailyMetrics.toArray()).toEqual([])
  })
})

describe("midnight (#125, #86)", () => {
  const beforeMidnight = new Date(2025, 0, 10, 23, 59, 30)

  async function openAtNight(view = "tags") {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: beforeMidnight })
    await db.tagEntries.put(entry("coffee", "Coffee", "2025-01-08"))
    await db.dailyMetrics.put({ date: "2025-01-10", sleepScore: 80, syncedAt: "2025-01-10" } as never)
    const page = setup(view)
    await vi.waitFor(() => expect(page.host.textContent).toMatch(/Coffee|80/))
    return page
  }

  const selected = (host: HTMLElement) =>
    host.querySelector(".tags-log-row.selected")?.getAttribute("data-date")

  it("lists the new day, selects it, and stores a new tag on it", async () => {
    const { host } = await openAtNight()
    expect(selected(host)).toBe("2025-01-10")
    vi.advanceTimersByTime(60_000)
    await vi.waitFor(() => expect(selected(host)).toBe("2025-01-11"))
    host.querySelector<HTMLElement>(".tags-strip-day-panel .tags-add")!.click()
    await vi.waitFor(() => expect(host.querySelector(".tags-picker-modal")).not.toBeNull())
    host.querySelector<HTMLElement>(".tags-picker-modal .tag-picker button")!.click()
    await vi.waitFor(async () => expect((await db.tagEntries.toArray()).map((row) => row.date).sort()).toEqual(["2025-01-08", "2025-01-11"]))
  })

  it("leaves a day the user picked alone but still lists the new one", async () => {
    const { host } = await openAtNight()
    host.querySelector<HTMLElement>('.tags-log-table [data-date="2025-01-08"]')!.click()
    await vi.waitFor(() => expect(selected(host)).toBe("2025-01-08"))
    vi.advanceTimersByTime(60_000)
    await vi.waitFor(() => expect(host.querySelector('[data-date="2025-01-11"]')).not.toBeNull())
    expect(selected(host)).toBe("2025-01-08")
  })

  it("waits until the tag picker of the old day is closed", async () => {
    const { host, button } = await openAtNight()
    host.querySelector<HTMLElement>(".tags-strip-day-panel .tags-add")!.click()
    await vi.waitFor(() => expect(host.querySelector(".tags-picker-modal")).not.toBeNull())
    vi.advanceTimersByTime(60_000)
    await vi.waitFor(() => expect(host.querySelector('[data-date="2025-01-11"]')).not.toBeNull())
    expect(selected(host)).toBe("2025-01-10")
    button("Close").click()
    await vi.waitFor(() => expect(host.querySelector(".tags-picker-modal")).toBeNull())
    window.dispatchEvent(new Event("focus"))
    await vi.waitFor(() => expect(selected(host)).toBe("2025-01-11"))
  })

  it("stops calling yesterday's window the last 7 days in Insights", async () => {
    const { host } = await openAtNight("insights")
    expect(host.querySelector(".metric-grid")!.textContent).toContain("last 7 days")
    vi.advanceTimersByTime(60_000)
    await vi.waitFor(() => expect(host.querySelector(".metric-grid")!.textContent).toContain("7 days to"))
  })

  it("stops its timer and listeners when it closes", async () => {
    await openAtNight()
    expect(vi.getTimerCount()).toBe(1)
    mounted!.destroy()
    mounted = undefined
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("import dialog (#113)", () => {
  it("closes on Escape, returns the focus, and keeps the search behind it", async () => {
    await db.tagEntries.put(entry("coffee"))
    const { host, button } = setup()
    await vi.waitFor(() => expect(host.querySelector(".tag-search")).not.toBeNull())
    const search = () => host.querySelector<HTMLInputElement>(".tags-filter-control .tag-search")!
    search().value = "cof"
    search().dispatchEvent(new Event("input", { bubbles: true }))
    button("Import data").focus()
    button("Import data").click()
    await vi.waitFor(() => expect(host.querySelector(".import-modal")).not.toBeNull())
    const escape = () => new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })

    button("Close").focus()
    button("Close").dispatchEvent(escape())
    await vi.waitFor(() => expect(host.querySelector(".import-modal")).toBeNull())
    expect(document.activeElement).toBe(button("Import data"))
    expect(search().value).toBe("cof")
    // The dialog's listener is gone, so Escape reaches the view again.
    document.body.dispatchEvent(escape())
    await vi.waitFor(() => expect(search().value).toBe(""))
  })
})

describe("tags left out of the Summary page", () => {
  it("follow a rename and go when local data is deleted", async () => {
    await db.tagEntries.put(entry("coffee"))
    localStorage.setItem("phibo.summaryHidden", JSON.stringify(["Coffee"]))
    localStorage.setItem("phibo.experiments", "[]")
    const { host, button } = setup("settings")
    await vi.waitFor(() => expect(button("Rename tags")?.disabled).toBe(false))
    button("Rename tags").click()
    await vi.waitFor(() => expect(button("Coffee")).toBeDefined())
    button("Coffee").click()
    await vi.waitFor(() => expect(host.querySelector('[aria-label="New tag name"]')).not.toBeNull())
    const input = host.querySelector<HTMLInputElement>('[aria-label="New tag name"]')!
    input.value = "Espresso"
    input.dispatchEvent(new Event("input", { bubbles: true }))
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(localStorage.getItem("phibo.summaryHidden")).toMatch(/^\["espresso"\]$/i))

    await vi.waitFor(() => expect(button("Delete local data")?.disabled).toBe(false))
    button("Delete local data").click()
    await vi.waitFor(() => expect(button("Confirm delete")).toBeDefined())
    button("Confirm delete").click()
    await vi.waitFor(() => expect(localStorage.getItem("phibo.summaryHidden")).toBeNull())
    expect(localStorage.getItem("phibo.experiments")).toBeNull()
  })
})
