import {
  daytimeMetricKeys,
  type ExploreDay,
  type ExploreMetricDefinition
} from "../lib/analysis/correlations"
import type { AxisBounds, ZoomWindow } from "./chartScale"
import { formatMetricValue, metricAxisLabel } from "./exploreCharts"
import { shiftDate } from "./format"
import { formatTagLabel, sortTagsForDisplay } from "./tagLabels"

// Explore chart palette, shared by both charts so tagged and selected days
// read the same everywhere. The colors live in theme.css.
export const chartColors = {
  text: "var(--text-muted)",
  grid: "var(--chart-grid)",
  axis: "var(--chart-axis)",
  match: "var(--good)",
  matchText: "var(--good-text)",
  other: "var(--neutral)",
  trend: "var(--accent)",
  // Matches the yellow the Tag activity calendar uses for the selected day.
  selected: "var(--selected)",
  halo: "var(--surface)"
} as const

// A regression through a handful of points is noise, not signal.
const minTrendPoints = 10
const dayMs = 86_400_000

export type ChartSegment = Array<readonly [number, number]>

export interface ChartPoint {
  // The Explore day the point belongs to.
  date: string
  // The date to show for it. Activity happened on the day before the date of
  // its night.
  shownDate: string
  matches: boolean
  tags: string[]
  x: number
  y: number
}

export interface TimelineModel {
  metric: ExploreMetricDefinition
  axisLabel: string
  bounds: AxisBounds
  // Days with a value, oldest first; x is the day's timestamp.
  points: ChartPoint[]
  // The raw line, broken wherever the data has an unusually long hole.
  segments: ChartSegment[]
  averageSegments: ChartSegment[]
  domain: ZoomWindow
}

export interface TrendLine {
  label: string
  tone: "match" | "text"
  r: number
  count: number
  from: readonly [number, number]
  to: readonly [number, number]
}

export interface ScatterModel {
  xMetric: ExploreMetricDefinition
  yMetric: ExploreMetricDefinition
  xAxisLabel: string
  yAxisLabel: string
  xBounds: AxisBounds
  yBounds: AxisBounds
  // Other days first, then tagged days, so tagged days paint on top.
  points: ChartPoint[]
  trends: TrendLine[]
}

export function dateMs(date: string) {
  return new Date(`${date}T12:00:00`).getTime()
}

const chartDateFormat = new Intl.DateTimeFormat("en", {
  day: "numeric",
  month: "short",
  year: "numeric"
})

// Formats a local timestamp, such as a zoom window edge.
export function formatChartTime(time: number) {
  return chartDateFormat.format(new Date(time))
}

export function formatChartDate(date: string) {
  return formatChartTime(dateMs(date))
}

function metricValues(days: ExploreDay[], metric: ExploreMetricDefinition) {
  return days
    .map((day) => day.metric[metric.key])
    .filter((value): value is number => value != null)
}

// Zoom-to-data bounds rounded outward to a nice step, clamped so the axis
// never extends past the metric's hard bounds (scores stop at exactly 100,
// counts never dip below 0). The clamp points 0 and 100 are step multiples
// for every step this produces, so tick labels stay round after clamping.
export function niceAxisBounds(
  values: number[],
  metric: ExploreMetricDefinition,
  targetTicks = 5
): AxisBounds {
  // Hours-displayed durations need ticks that are round in hours, not in
  // stored minutes: compute in hours, then scale back to minute units.
  if (metric.displayAsHours) {
    const hourBounds = niceAxisBounds(
      values.map((value) => value / 60),
      { ...metric, displayAsHours: false },
      targetTicks
    )

    return {
      min: hourBounds.min * 60,
      max: hourBounds.max * 60,
      interval: hourBounds.interval * 60
    }
  }

  let min: number
  let max: number

  if (values.length === 0) {
    min = metric.domainMin ?? 0
    max = metric.domainMax ?? 1
  } else {
    min = Math.min(...values)
    max = Math.max(...values)
  }

  if (min === max) {
    const span = Math.max(Math.abs(min) * 0.1, 1)
    min -= span
    max += span
  }

  const pad = (max - min) * 0.05
  min = Math.max(min - pad, metric.domainMin ?? -Infinity)
  max = Math.min(max + pad, metric.domainMax ?? Infinity)

  const rawStep = (max - min) / (targetTicks - 1)
  const magnitude = 10 ** Math.floor(Math.log10(rawStep))
  const base = rawStep / magnitude
  const niceBase = base <= 1 ? 1 : base <= 2 ? 2 : base <= 2.5 ? 2.5 : base <= 5 ? 5 : 10
  const step = niceBase * magnitude

  const niceMin = Math.max(
    Math.floor(min / step) * step,
    metric.domainMin ?? -Infinity
  )
  const niceMax = Math.min(
    Math.ceil(max / step) * step,
    metric.domainMax ?? Infinity
  )

  return { min: niceMin, max: niceMax, interval: step }
}

export function linearFit(points: Array<readonly [number, number]>) {
  const n = points.length
  const sumX = points.reduce((total, [x]) => total + x, 0)
  const sumY = points.reduce((total, [, y]) => total + y, 0)
  const meanX = sumX / n
  const meanY = sumY / n
  let covariance = 0
  let varianceX = 0
  let varianceY = 0

  for (const [x, y] of points) {
    covariance += (x - meanX) * (y - meanY)
    varianceX += (x - meanX) ** 2
    varianceY += (y - meanY) ** 2
  }

  if (varianceX === 0 || varianceY === 0) {
    return null
  }

  return {
    slope: covariance / varianceX,
    intercept: meanY - (covariance / varianceX) * meanX,
    r: covariance / Math.sqrt(varianceX * varianceY)
  }
}

// Splits [x, y | null] samples into drawable runs at every null.
function splitAtNulls(samples: Array<readonly [number, number | null]>) {
  const segments: ChartSegment[] = []
  let current: ChartSegment = []

  for (const [x, y] of samples) {
    if (y === null) {
      if (current.length > 0) segments.push(current)
      current = []
    } else {
      current.push([x, y])
    }
  }

  if (current.length > 0) segments.push(current)
  return segments
}

// Break the line where the calendar gap between points is unusually large:
// daily metrics split across multi-week holes, while sparse metrics (whose
// normal cadence is already weeks) stay connected. Returns the index of the
// first point of every segment after the first.
function gapBreaks(times: number[]) {
  const gaps = times.slice(1).map((time, index) => (time - times[index]) / dayMs)
  const sortedGaps = [...gaps].sort((a, b) => a - b)
  const medianGap = sortedGaps[Math.floor(sortedGaps.length / 2)] ?? 1
  const joinThreshold = Math.max(3, medianGap * 2)

  return gaps.flatMap((gap, index) => (gap > joinThreshold ? [index + 1] : []))
}

// Centered rolling mean over a calendar window, gap-aware: days with too
// little surrounding data yield no value, and the mean is computed per
// segment between the raw line's gap breaks, so the trend never averages
// across or bridges a long hole in the data, even when both sides have
// plenty of values.
function rollingAverageSegments(
  times: number[],
  values: number[],
  breaks: number[],
  windowDays = 30,
  minWindowValues = 3
) {
  const halfWindow = windowDays / 2
  const epochs = times.map((time) => time / dayMs)
  const samples: Array<readonly [number, number | null]> = []
  const segmentStarts = [0, ...breaks]

  segmentStarts.forEach((segmentStart, segmentIndex) => {
    const segmentEnd = segmentStarts[segmentIndex + 1] ?? times.length
    let start = segmentStart
    let end = segmentStart
    let sum = 0

    if (segmentIndex > 0) {
      samples.push([times[segmentStart], null])
    }

    for (let index = segmentStart; index < segmentEnd; index += 1) {
      while (end < segmentEnd && epochs[end] <= epochs[index] + halfWindow) {
        sum += values[end]
        end += 1
      }

      while (epochs[start] < epochs[index] - halfWindow) {
        sum -= values[start]
        start += 1
      }

      const count = end - start
      samples.push([times[index], count >= minWindowValues ? sum / count : null])
    }
  })

  return splitAtNulls(samples)
}

function getShownDate(day: ExploreDay, metrics: ExploreMetricDefinition[]) {
  return metrics.every((metric) => daytimeMetricKeys.includes(metric.key))
    ? shiftDate(day.date, -1)
    : day.date
}

export function buildTimelineModel(
  days: ExploreDay[],
  metric: ExploreMetricDefinition
): TimelineModel {
  const points: ChartPoint[] = days
    .filter((day) => day.metric[metric.key] != null)
    .map((day) => ({
      date: day.date,
      shownDate: getShownDate(day, [metric]),
      matches: day.matches,
      tags: day.tags,
      x: dateMs(getShownDate(day, [metric])),
      y: day.metric[metric.key] as number
    }))
    .sort((a, b) => a.x - b.x)
  const times = points.map((point) => point.x)
  const values = points.map((point) => point.y)
  const breaks = gapBreaks(times)
  const segmentStarts = [0, ...breaks, points.length]
  const segments = segmentStarts
    .slice(0, -1)
    .map((start, index) =>
      points
        .slice(start, segmentStarts[index + 1])
        .map((point) => [point.x, point.y] as const)
    )
    .filter((segment) => segment.length > 0)

  return {
    metric,
    axisLabel: metricAxisLabel(metric),
    bounds: niceAxisBounds(metricValues(days, metric), metric),
    points,
    segments,
    averageSegments: rollingAverageSegments(times, values, breaks),
    domain: {
      start: times[0] ?? 0,
      end: times[times.length - 1] ?? 0
    }
  }
}

export function buildScatterModel(
  days: ExploreDay[],
  xMetric: ExploreMetricDefinition,
  yMetric: ExploreMetricDefinition
): ScatterModel {
  const usable = days.filter(
    (day) => day.metric[xMetric.key] != null && day.metric[yMetric.key] != null
  )
  const toPoint = (day: ExploreDay): ChartPoint => ({
    date: day.date,
    shownDate: getShownDate(day, [xMetric, yMetric]),
    matches: day.matches,
    tags: day.tags,
    x: day.metric[xMetric.key] as number,
    y: day.metric[yMetric.key] as number
  })
  const others = usable.filter((day) => !day.matches).map(toPoint)
  const tagged = usable.filter((day) => day.matches).map(toPoint)
  // With tags selected, fit tagged and other days separately: diverging
  // slopes show the tag changing the relationship itself, not just the
  // averages. Without a selection there is one overall trend.
  const groups: Array<{ label: string; tone: TrendLine["tone"]; points: ChartPoint[] }> =
    tagged.length > 0
      ? [
          { label: "tagged", tone: "match", points: tagged },
          { label: "other", tone: "text", points: others }
        ]
      : [{ label: "", tone: "text", points: others }]
  const trends = groups.flatMap((group): TrendLine[] => {
    const pairs = group.points.map((point) => [point.x, point.y] as const)
    const fit = pairs.length >= minTrendPoints ? linearFit(pairs) : null

    if (!fit) {
      return []
    }

    const xs = pairs.map(([x]) => x)
    const [from, to] = [Math.min(...xs), Math.max(...xs)].map(
      (x) => [x, fit.intercept + fit.slope * x] as const
    )

    return [
      {
        label: group.label,
        tone: group.tone,
        r: fit.r,
        count: pairs.length,
        from,
        to
      }
    ]
  })
  const points = [...others, ...tagged]

  return {
    xMetric,
    yMetric,
    xAxisLabel: metricAxisLabel(xMetric),
    yAxisLabel: metricAxisLabel(yMetric),
    xBounds: niceAxisBounds(metricValues(usable, xMetric), xMetric),
    yBounds: niceAxisBounds(metricValues(usable, yMetric), yMetric),
    points,
    trends
  }
}

export function trendLabel(trend: TrendLine) {
  return `${trend.label ? `${trend.label}: ` : ""}r = ${trend.r.toFixed(2)} · n = ${trend.count}`
}

export interface ChartTooltipContent {
  date: string
  rows: Array<{ label: string; value: string }>
  tags: string[]
}

// Tooltip text for one day. The chart renders it as text, so tag names from
// import files never become markup.
export function tooltipContent(
  point: ChartPoint,
  metrics: Array<{ metric: ExploreMetricDefinition; value: number }>
): ChartTooltipContent {
  return {
    date: formatChartDate(point.shownDate),
    rows: metrics.map(({ metric, value }) => ({
      label: metric.label,
      value: formatMetricValue(value, metric)
    })),
    tags: sortTagsForDisplay(point.tags).map(formatTagLabel)
  }
}

// One-line spoken description of an inspected day for screen readers.
export function describeChartDay(
  point: ChartPoint,
  metrics: Array<{ metric: ExploreMetricDefinition; value: number }>
) {
  const content = tooltipContent(point, metrics)
  const tags =
    point.tags.length === 0
      ? "no tags"
      : `${point.tags.length} ${point.tags.length === 1 ? "tag" : "tags"}`

  return [
    content.date,
    ...content.rows.map((row) => `${row.label} ${row.value}`),
    tags,
    ...(point.matches ? ["tagged day"] : [])
  ].join(", ")
}

export function timelineSummary(model: TimelineModel) {
  if (model.points.length === 0) {
    return `${model.metric.label} timeline: no days with data.`
  }

  const first = model.points[0]
  const last = model.points[model.points.length - 1]
  const tagged = model.points.filter((point) => point.matches).length
  const values = model.points.map((point) => point.y)

  return [
    `${model.metric.label} timeline, ${model.points.length} days from ${formatChartDate(first.shownDate)} to ${formatChartDate(last.shownDate)}`,
    `${tagged} tagged`,
    `values from ${formatMetricValue(Math.min(...values), model.metric)} to ${formatMetricValue(Math.max(...values), model.metric)}`
  ].join(", ") + "."
}

export function scatterSummary(model: ScatterModel) {
  if (model.points.length === 0) {
    return `${model.yMetric.label} against ${model.xMetric.label}: no days with both values.`
  }

  const tagged = model.points.filter((point) => point.matches).length
  const trends = model.trends.map(trendLabel).join("; ")

  return (
    `${model.yMetric.label} against ${model.xMetric.label}, ${model.points.length} days, ${tagged} tagged` +
    (trends ? `. Trend ${trends}.` : ".")
  )
}
