import type { DailyMetricRow } from "../lib/db/types"
import { average, formatDate, formatInputDate, shiftDate } from "./format"

export type SummaryScoreKey = keyof Pick<
  DailyMetricRow,
  "activityScore" | "readinessScore" | "sleepScore"
>

const windowDays = 7

export interface ScoreWeekSummary {
  // Last day of the current window: the latest day with data.
  anchor: string | null
  // Days in the current window that have this score.
  daysWithValue: number
  // True when the window ends today, so "last 7 days" is accurate.
  isCurrent: boolean
  value: number | null
  // Change against the 7 calendar days before the window, or null when
  // either window has no scores.
  trend: number | null
}

// Summarizes a score over calendar windows, not row counts: the current
// window is the 7 calendar days ending on the latest day with data, and the
// trend compares it with the 7 calendar days before. Missing days shrink a
// window's sample instead of stretching it across older weeks. Callers pass
// every imported day, not the analysis sample, so "scored" means scored.
export function summarizeScoreWeek(
  metrics: DailyMetricRow[],
  key: SummaryScoreKey,
  today = formatInputDate(new Date())
): ScoreWeekSummary {
  // Rows with a date but no values at all (an export line with only a day)
  // carry no data, so they must not move the window past the last real day.
  const anchor = metrics.reduce<string | null>(
    (latest, day) =>
      hasAnyMetricValue(day) && (latest === null || day.date > latest)
        ? day.date
        : latest,
    null
  )

  if (anchor === null) {
    return { anchor, daysWithValue: 0, isCurrent: false, value: null, trend: null }
  }

  const currentStart = shiftDate(anchor, -(windowDays - 1))
  const previousStart = shiftDate(anchor, -(windowDays * 2 - 1))
  const valuesBetween = (start: string, end: string) =>
    metrics
      .filter((day) => day.date >= start && day.date <= end)
      .map((day) => day[key])
      .filter((value): value is number => value != null)
  const currentValues = valuesBetween(currentStart, anchor)
  const previousValues = valuesBetween(previousStart, shiftDate(currentStart, -1))
  const value = average(currentValues)
  const previous = average(previousValues)

  return {
    anchor,
    daysWithValue: currentValues.length,
    isCurrent: anchor === today,
    value,
    trend:
      value === null || previous === null
        ? null
        : Math.round((value - previous) * 10) / 10
  }
}

export function formatScoreWeekDetail(summary: ScoreWeekSummary) {
  // With no data there is no window to name. An existing window with no
  // scored days still names it, so "n/a" reads as "0 of 7 scored".
  if (summary.anchor === null) {
    return "0-100 scale"
  }

  const window = summary.isCurrent
    ? "last 7 days"
    : `7 days to ${formatDate(summary.anchor)}`

  return summary.daysWithValue < windowDays
    ? `${window} · ${summary.daysWithValue} of 7 scored`
    : window
}

// Whether a stored day holds any measured value. Text fields such as
// bedtimes and sync timestamps do not count: only numbers come from a
// metric.
function hasAnyMetricValue(day: DailyMetricRow) {
  return Object.entries(day).some(
    ([key, value]) =>
      key !== "date" && typeof value === "number" && Number.isFinite(value)
  )
}
