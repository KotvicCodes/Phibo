// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest"
import type { WeekStory, WeekValue } from "../lib/analysis/weekStory"
import { isoDate } from "../lib/analysis/testHelpers"
import type { DailyMetricRow } from "../lib/db/types"
import { mountComponent } from "../ui/component"
import { createWeekPanel } from "./weekPanel"
import { describeWeek, describeWeekTag, describeWeekValue } from "./weekText"

const value = (patch: Partial<WeekValue>): WeekValue => ({
  key: "sleepScore", value: 72, usual: 80, low: 74, high: 86, verdict: "changed", ...patch
})
const story = (...values: WeekValue[]): WeekStory => ({
  start: "2026-01-01", end: "2026-01-07", weeksBefore: 12, tagWeeksBefore: 12, values, tags: []
})
const rows = (averages: number[]) =>
  averages.flatMap((average, index) =>
    Array.from({ length: 7 }, (_, night) => ({
      date: isoDate(index * 7 + night), sleepScore: average + night - 3
    }) as DailyMetricRow)
  )

afterEach(() => document.body.replaceChildren())

describe("week in words", () => {
  it("separates clear changes from maybes", () => {
    const usual = value({ key: "averageHrv", value: 50, usual: 50, verdict: "usual" })

    expect(
      describeWeek(story(
        value({}),
        value({ key: "restingHeartRate", value: 60, usual: 55 }),
        value({ key: "bedtimeStartHour", value: 24.5, usual: 23.5, verdict: "maybe" }),
        usual
      ))
    ).toBe(
      "Clearly different: a lower sleep score and a higher resting heart rate. Maybe different, or just chance: later bedtimes. The rest was as usual."
    )
    expect(describeWeek(story(usual))).toMatch(/^An ordinary week\./)
  })

  it("colors only a clear change that is good or bad", () => {
    expect(describeWeekValue(value({}))).toEqual({
      name: "Sleep score", value: "72", usual: "usually 74 to 86", verdict: "Clearly lower", tone: "bad"
    })
    expect(describeWeekValue(value({ verdict: "maybe" }))).toMatchObject({
      verdict: "Maybe lower", tone: "plain"
    })
    expect(
      describeWeekValue(value({ key: "restingHeartRate", value: 48.04, usual: 52, low: 50, high: 54.26 }))
    ).toMatchObject({ value: "48.0 bpm", usual: "usually 50.0 to 54.3 bpm", tone: "good" })
    expect(
      describeWeekValue(value({ key: "bedtimeStartHour", value: 25, usual: 23.5, low: 23, high: 24.25 }))
    ).toMatchObject({ value: "01:00", usual: "usually 23:00 to 00:15", verdict: "Clearly later", tone: "plain" })
    expect(describeWeekValue(value({ high: 104 })).usual).toBe("usually 74 to 100")
  })

  it("says what is known about a tag and no more", () => {
    expect(describeWeekTag({ tag: "late meal", nights: 5, fewest: 0, most: 3 }, 12)).toEqual({
      name: "More Late meal", detail: "5 nights. In the 12 weeks before, at most 3 a week."
    })
    expect(describeWeekTag({ tag: "sauna", nights: 0, fewest: 2, most: 3 }, 8)).toEqual({
      name: "Less Sauna", detail: "Not once. In the 8 weeks before, at least 2 a week."
    })
  })
})

describe("week panel", () => {
  it("shows the newest week and goes back", async () => {
    const host = document.createElement("div")

    document.body.append(host)
    const view = mountComponent(host, createWeekPanel, {
      storedMetrics: rows([78, 82, 80, 79, 81, 83, 77, 55]), tagEntries: []
    })
    const button = (name: string) =>
      host.querySelector<HTMLButtonElement>(`button[aria-label="${name} week"]`)!

    expect(host.querySelector("h2")!.textContent).toBe("Feb 19 to Feb 25")
    expect(host.querySelector(".week-headline")!.textContent).toBe(
      "Clearly different: a lower sleep score."
    )
    expect(button("Later").disabled).toBe(true)
    button("Earlier").click()
    await Promise.resolve()
    expect(host.querySelector("h2")!.textContent).toBe("Feb 12 to Feb 18")
    expect(host.querySelector(".week-headline")!.textContent).toContain("An ordinary week.")
    expect(button("Earlier").disabled).toBe(true)
    view.destroy()
  })

  it("says how much data it needs", () => {
    const host = document.createElement("div")
    const view = mountComponent(host, createWeekPanel, { storedMetrics: rows([80, 81]), tagEntries: [] })

    expect(host.textContent).toContain("needs 7 weeks of nights")
    view.destroy()
  })
})
