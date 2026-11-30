import { describe, expect, it } from "vitest"
import {
  getExploreMetric,
  type ExploreDay
} from "../lib/analysis/correlations"
import type { DailyMetricRow } from "../lib/db/types"
import { buildTimelineOption } from "./exploreChartOptions"

function day(date: string, sleepScore: number): ExploreDay {
  return {
    date,
    matches: false,
    metric: { date, sleepScore } as DailyMetricRow,
    tags: []
  }
}

function seriesValues(option: ReturnType<typeof buildTimelineOption>, name: string) {
  const series = (option.series as Array<{ name: string; data: Array<{ value: [number, number | null] }> }>)
    .find((item) => item.name === name)

  return series?.data.map((point) => point.value[1]) ?? []
}

describe("timeline rolling average (#24)", () => {
  it("breaks the average across a long gap like the raw line", () => {
    const days = [
      day("2026-01-01", 70),
      day("2026-01-02", 70),
      day("2026-01-03", 70),
      day("2026-03-01", 80),
      day("2026-03-02", 80),
      day("2026-03-03", 80)
    ]
    const option = buildTimelineOption(days, getExploreMetric("sleepScore"), "")

    expect(seriesValues(option, getExploreMetric("sleepScore").label)).toEqual([
      70, 70, 70, null, 80, 80, 80
    ])
    expect(seriesValues(option, "30-day average")).toEqual([
      70, 70, 70, null, 80, 80, 80
    ])
  })

  it("does not average values from the other side of a short break", () => {
    // Daily data with a 6-day hole: the raw line breaks (threshold 3 days),
    // and the averages on each side only use their own segment.
    const days = [
      ...["01", "02", "03", "04"].map((d) => day(`2026-01-${d}`, 60)),
      ...["11", "12", "13", "14"].map((d) => day(`2026-01-${d}`, 90))
    ]
    const averages = seriesValues(
      buildTimelineOption(days, getExploreMetric("sleepScore"), ""),
      "30-day average"
    )

    expect(averages).toEqual([60, 60, 60, 60, null, 90, 90, 90, 90])
  })

  it("keeps one continuous average without gaps", () => {
    const days = ["01", "02", "03", "04", "05"].map((d, index) =>
      day(`2026-01-${d}`, 70 + index)
    )
    const averages = seriesValues(
      buildTimelineOption(days, getExploreMetric("sleepScore"), ""),
      "30-day average"
    )

    expect(averages).toHaveLength(5)
    expect(averages.every((value) => value === 72)).toBe(true)
  })
})
