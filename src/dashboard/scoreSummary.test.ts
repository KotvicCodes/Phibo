import { describe, expect, it } from "vitest"
import type { DailyMetricRow } from "../lib/db/types"
import { shiftDate } from "./format"
import { formatScoreWeekDetail, summarizeScoreWeek } from "./scoreSummary"

function day(date: string, sleepScore: number | null) {
  return { date, sleepScore } as DailyMetricRow
}

describe("weekly score summary (#22)", () => {
  it("uses calendar windows rather than the last seven rows", () => {
    // One tagged day per week: rows a week apart, like a weekly tagger with
    // untagged days excluded.
    const metrics = Array.from({ length: 14 }, (_, index) =>
      day(shiftDate("2026-01-01", index * 7), index < 7 ? 70 : 80)
    )
    const summary = summarizeScoreWeek(metrics, "sleepScore", "2026-04-02")

    expect(summary.anchor).toBe("2026-04-02")
    expect(summary.daysWithValue).toBe(1)
    expect(summary.value).toBe(80)
    // Each window holds one weekly row, both from the 80-point half, so the
    // old 70-vs-80 "10 higher than last week" comparison is gone.
    expect(summary.trend).toBe(0)
    expect(formatScoreWeekDetail(summary)).toBe("last 7 days · 1 of 7 scored")
  })

  it("anchors on the latest day with data, not a dated empty row", () => {
    // An export line with only a date is stored as an all-null row; it must
    // not push the window past the last scored night.
    const metrics = [
      day("2026-01-01", 80),
      { date: "2026-01-10", sleepScore: null, readinessScore: null } as DailyMetricRow
    ]
    const summary = summarizeScoreWeek(metrics, "sleepScore", "2026-01-10")

    expect(summary.anchor).toBe("2026-01-01")
    expect(summary.value).toBe(80)
  })

  it("compares two adjacent 7-day windows", () => {
    const metrics = Array.from({ length: 14 }, (_, index) =>
      day(shiftDate("2026-03-01", index), index < 7 ? 70 : 80)
    )
    const summary = summarizeScoreWeek(metrics, "sleepScore", "2026-03-14")

    expect(summary.value).toBe(80)
    expect(summary.trend).toBe(10)
    expect(formatScoreWeekDetail(summary)).toBe("last 7 days")
  })

  it("uses the dated label unless the window ends today", () => {
    const metrics = Array.from({ length: 7 }, (_, index) =>
      day(shiftDate("2026-11-16", index), 75)
    )
    const summary = summarizeScoreWeek(metrics, "sleepScore", "2026-11-28")

    expect(formatScoreWeekDetail(summary)).toBe("7 days to Nov 22")
  })

  it("labels an old import by its end date instead of as the current week", () => {
    const metrics = Array.from({ length: 7 }, (_, index) =>
      day(shiftDate("2025-06-24", index), 75)
    )
    const summary = summarizeScoreWeek(metrics, "sleepScore", "2026-11-28")

    expect(summary.isCurrent).toBe(false)
    expect(formatScoreWeekDetail(summary)).toBe("7 days to Jun 30")
  })

  it("names the window when none of its days have this score", () => {
    // Days with other data (readiness) but no sleep score.
    const metrics = Array.from({ length: 7 }, (_, index) => ({
      ...day(shiftDate("2026-11-22", index), null),
      readinessScore: 70
    }))
    const summary = summarizeScoreWeek(metrics, "sleepScore", "2026-11-28")

    expect(summary.value).toBeNull()
    expect(formatScoreWeekDetail(summary)).toBe("last 7 days · 0 of 7 scored")
  })

  it("keeps the scale label when there is no data at all", () => {
    expect(formatScoreWeekDetail(summarizeScoreWeek([], "sleepScore", "2026-01-10"))).toBe(
      "0-100 scale"
    )
  })
})
