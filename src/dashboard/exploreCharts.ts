import {
  exploreMetricDefinitions,
  type ExploreMetricCategory,
  type ExploreMetricDefinition,
  type ExploreMetricImpact,
  type ExploreMetricKey
} from "../lib/analysis/correlations"
import { formatDelta } from "./format"

// Metric definitions grouped by category, used by the Explore metric
// selectors and the Settings metric preference chips.
export const exploreMetricCategories = (
  ["Sleep", "Readiness", "Activity", "Health"] as ExploreMetricCategory[]
)
  .map((category) => ({
    category,
    metrics: exploreMetricDefinitions.filter(
      (metric) => metric.category === category
    )
  }))
  .filter((group) => group.metrics.length > 0)

// The metrics the Explore selectors offer, in their display order:
// favorites first, then each category's remaining visible metrics.
export function getVisibleExploreMetricKeys(
  hidden: ExploreMetricKey[],
  favorites: ExploreMetricKey[]
) {
  const visible = favorites.filter((key) => !hidden.includes(key))

  for (const group of exploreMetricCategories) {
    for (const metric of group.metrics) {
      if (!hidden.includes(metric.key) && !visible.includes(metric.key)) {
        visible.push(metric.key)
      }
    }
  }

  return visible
}

// The metrics Explore opens on, one per axis.
export const defaultExploreMetricKeys: ExploreMetricKey[] = [
  "sleepScore",
  "readinessScore"
]

// Explore needs a visible metric for its axes. Older versions could save a
// hidden list covering every metric, so a restored list that leaves none
// visible gives the default axis metrics back.
export function normalizeHiddenExploreMetrics(hidden: ExploreMetricKey[]) {
  if (getVisibleExploreMetricKeys(hidden, []).length > 0) {
    return hidden
  }

  return hidden.filter((key) => !defaultExploreMetricKeys.includes(key))
}

// Keeps an axis on a metric its selector actually offers. A hidden current
// metric falls back to the preferred default when that is visible, else to
// the first visible metric that is not the other axis. With every metric
// hidden there is nothing to offer, so the current choice stays.
export function pickVisibleExploreMetric(input: {
  current: ExploreMetricKey
  preferred: ExploreMetricKey
  hidden: ExploreMetricKey[]
  favorites: ExploreMetricKey[]
  otherAxis?: ExploreMetricKey
}) {
  const visible = getVisibleExploreMetricKeys(input.hidden, input.favorites)

  if (visible.includes(input.current)) {
    return input.current
  }

  if (visible.includes(input.preferred) && input.preferred !== input.otherAxis) {
    return input.preferred
  }

  return (
    visible.find((key) => key !== input.otherAxis) ?? visible[0] ?? input.current
  )
}

export function metricAxisLabel(metric: ExploreMetricDefinition) {
  // Scores have no meaningful unit and bedtime hours render as clock times,
  // so neither gets a unit suffix.
  if (metric.unit === "pts" || metric.unit === "h") {
    return metric.label
  }

  if (metric.displayAsHours) {
    return `${metric.label} (h)`
  }

  return `${metric.label} (${metric.unit})`
}

// Bedtime metrics store hours on a past-noon clock (00:30 is 24.5, 06:00 is
// 30) so averages around midnight do not wrap. Display them as wall-clock
// time instead of the raw shifted number.
function formatClockHour(value: number) {
  const normalized = ((value % 24) + 24) % 24
  const totalMinutes = Math.round(normalized * 60)
  const hours = Math.floor(totalMinutes / 60) % 24
  const minutes = totalMinutes % 60

  return `${`${hours}`.padStart(2, "0")}:${`${minutes}`.padStart(2, "0")}`
}

// Turns stored minutes into a readable duration: 444 becomes "7h 24m",
// 45 stays "45m", 420 becomes "7h".
function formatHoursMinutes(minutes: number) {
  const sign = minutes < 0 ? "-" : ""
  const totalMinutes = Math.round(Math.abs(minutes))
  const hours = Math.floor(totalMinutes / 60)
  const remainder = totalMinutes % 60

  if (hours === 0) {
    return `${sign}${remainder}m`
  }

  if (remainder === 0) {
    return `${sign}${hours}h`
  }

  return `${sign}${hours}h ${remainder}m`
}

export function formatAxisValue(value: number, metric: ExploreMetricDefinition) {
  if (metric.unit === "h") {
    return formatClockHour(value)
  }

  if (metric.displayAsHours) {
    return `${Math.round((value / 60) * 10) / 10}h`
  }

  if (Math.abs(value) >= 1000) {
    return `${Math.round(value / 100) / 10}k`
  }

  if (metric.unit === "MET" || metric.unit === "br/min") {
    return value.toFixed(1)
  }

  return `${Math.round(value)}`
}

export function formatMetricValue(
  value: number | null,
  metric: ExploreMetricDefinition
) {
  if (value === null) {
    return "n/a"
  }

  if (metric.unit === "h") {
    return formatClockHour(value)
  }

  if (metric.displayAsHours) {
    return formatHoursMinutes(value)
  }

  const rounded =
    Number.isInteger(value) || Math.abs(value) >= 10
      ? `${Math.round(value)}`
      : value.toFixed(1)

  return metric.unit === "pts" ? rounded : `${rounded} ${metric.unit}`
}

export function formatAverage(
  value: number | null,
  metric: ExploreMetricDefinition
) {
  return value === null ? "n/a" : formatMetricValue(value, metric)
}

export function formatExploreDelta(row: ExploreMetricImpact) {
  if (row.delta === null) {
    return "n/a"
  }

  if (row.metric.displayAsHours) {
    return `${row.delta >= 0 ? "+" : "-"}${formatHoursMinutes(Math.abs(row.delta))}`
  }

  return `${formatDelta(row.delta, row.metric.deltaDecimals ?? 1)} ${row.metric.unit}`
}
