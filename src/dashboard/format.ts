import type { PrimaryInsightMetric } from "../lib/analysis/correlations"
import type { ConfidenceLevel } from "../lib/analysis/stats"

// Local calendar date, not UTC: toISOString would report yesterday
// between local midnight and the UTC offset.
export function formatInputDate(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")

  return `${date.getFullYear()}-${month}-${day}`
}

// The evening a night belongs to: until 4 in the morning it is still the one
// before.
export function getEveningDate(now: Date) {
  const today = formatInputDate(now)

  return now.getHours() < 4 ? shiftDate(today, -1) : today
}

export function daysAgo(days: number) {
  const date = new Date()
  date.setDate(date.getDate() - days)

  return date
}

export function shiftDate(date: string, days: number) {
  const shiftedDate = new Date(`${date}T12:00:00`)
  shiftedDate.setDate(shiftedDate.getDate() + days)

  return formatInputDate(shiftedDate)
}

export function calendarDateAtNoon(date: string) {
  return new Date(`${date}T12:00:00`)
}

export function formatMonth(date: string) {
  return new Intl.DateTimeFormat("en", {
    month: "short"
  }).format(new Date(`${date}T12:00:00`))
}

export function formatConnectionDate(value: string | null | undefined) {
  if (!value) {
    return "Not yet"
  }

  return new Intl.DateTimeFormat("en", {
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    month: "short"
  }).format(new Date(value))
}

// Built once: constructing an Intl formatter per call was the main cost of
// rendering long day lists.
const dayMonthFormatter = new Intl.DateTimeFormat("en", {
  day: "numeric",
  month: "short"
})

export function formatDate(date: string) {
  return dayMonthFormatter.format(new Date(`${date}T12:00:00`))
}

export function formatSleepNightDate(metricDate: string) {
  return formatDate(shiftDate(metricDate, -1))
}

export { average } from "../lib/analysis/shared"

export function confidenceBadgeLabel(level: ConfidenceLevel) {
  return level === "high" ? "High" : level === "medium" ? "Medium" : "Low"
}

export function formatDelta(value: number, decimals = 1) {
  return `${value > 0 ? "+" : ""}${value.toFixed(decimals)}`
}

export function formatNullableDelta(value: number | null, suffix = "") {
  return value === null ? "n/a" : `${formatDelta(value)}${suffix}`
}

export function formatComparisonAverage(value: number | null) {
  return value === null ? "n/a" : `${Math.round(value)}`
}

export function formatMetricDelta(value: number | null) {
  return value === null ? "n/a" : formatDelta(value)
}

// Compares two adjacent 7-calendar-day windows, which need not be the
// current calendar week for a historical import.
export function formatScoreTrend(value: number | null) {
  if (value === null) {
    return "needs the 7 days before"
  }

  if (Math.abs(value) < 0.1) {
    return "same as the 7 days before"
  }

  return `${Math.abs(value).toFixed(1)} ${value > 0 ? "higher" : "lower"} than the 7 days before`
}

export function comparisonWidth(value: number | null) {
  return `${Math.max(0, Math.min(value ?? 0, 100))}%`
}

export function metricLabel(metric: PrimaryInsightMetric) {
  return metric === "sleepScore" ? "Sleep" : "Readiness"
}

export function metricPlainLabel(metric: PrimaryInsightMetric) {
  return metric === "sleepScore" ? "sleep score" : "readiness"
}
