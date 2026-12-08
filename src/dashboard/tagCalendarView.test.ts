// @vitest-environment happy-dom
import { readFileSync } from "node:fs"
import { afterEach, expect, it, vi } from "vitest"
import type { ExploreDay } from "../lib/analysis/correlations"
import { createRoot } from "../ui/component"
import { buildExploreTagCalendar } from "./tagCalendar"
import { tagCalendarView, type TagCalendarViewProps } from "./tagCalendarView"

function setup(dates: string[], selectedDate = "", range = "year:2024") {
  const days: ExploreDay[] = dates.map((date, index) => ({
    date, matches: index === 0, tags: [], metric: {
      date, sleepScore: null, readinessScore: null, activityScore: null,
      hrvBalance: null, averageHrv: null, restingHeartRate: null,
      sleepEfficiency: null, sleepLatencyMinutes: null, deepSleepMinutes: null,
      remSleepMinutes: null, totalSleepMinutes: null, bedtimeStart: null,
      bedtimeEnd: null, sourceUpdatedAt: null, syncedAt: date
    }
  }))
  let props: TagCalendarViewProps = {
    selectedTags: ["Coffee"], selectedDate, selectedRange: range,
    calendar: buildExploreTagCalendar(days, ["Coffee"], range), options: [],
    onHover: vi.fn(), onSelectDay: vi.fn(), onSelectRange: vi.fn()
  }
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host, () => tagCalendarView(props))
  root.flush(true)
  return { host, root, onSelectDay: props.onSelectDay, update(patch: Partial<TagCalendarViewProps>) {
    props = { ...props, ...patch }; root.flush(true)
  } }
}
afterEach(() => document.body.replaceChildren())

it("selects unmatched nights by their metric date and labels their evening date", () => {
  const { host, onSelectDay, root } = setup(["2024-12-30", "2025-01-01"])
  const select = host.querySelector("select")!
  expect(Array.from(select.options).map((option) => option.value)).toEqual(["", "2024-12-30", "2025-01-01"])
  expect(select.options[2].textContent).toBe("Night of Dec 31, 2024")
  select.value = "2025-01-01"
  select.dispatchEvent(new Event("change", { bubbles: true }))
  expect(onSelectDay).toHaveBeenCalledWith("2025-01-01")
  select.value = ""
  select.dispatchEvent(new Event("change", { bubbles: true }))
  expect(onSelectDay).toHaveBeenCalledTimes(1)
  root.destroy()
})

it("tracks chart selection, clears an out-of-range selection, and disables an empty picker", () => {
  const { host, update, root } = setup(["2025-01-01"], "2025-01-01")
  const select = host.querySelector("select")!
  expect(select.value).toBe("2025-01-01")
  update({ selectedDate: "2026-01-01" })
  expect(select.value).toBe("")
  update({ calendar: buildExploreTagCalendar([], ["Coffee"], "year:2024") })
  expect(select.disabled).toBe(true)
  expect(select.options).toHaveLength(1)
  root.destroy()
})

it("keeps the overview dense with a separate 44px native control for a full year", () => {
  const dates = Array.from({ length: 367 }, (_, index) =>
    new Date(Date.UTC(2024, 0, 1 + index)).toISOString().slice(0, 10))
  const { host, root } = setup(dates)
  const style = document.createElement("style")
  style.textContent = readFileSync("src/dashboard/tagCalendarView.css", "utf8")
  document.body.append(style)
  expect(host.querySelectorAll(".tag-calendar-day").length).toBeGreaterThanOrEqual(366)
  const select = host.querySelector("select")!
  expect(select.options).toHaveLength(367)
  expect(getComputedStyle(select).minHeight).toBe("44px")
  expect(getComputedStyle(select).minWidth).toBe("44px")
  expect(select.closest(".tag-calendar")).toBeNull()
  root.destroy()
})
