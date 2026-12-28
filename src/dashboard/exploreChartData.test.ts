import { describe, expect, it } from "vitest"
import {
  getExploreMetric,
  type ExploreDay
} from "../lib/analysis/correlations"
import type { DailyMetricRow } from "../lib/db/types"
import {
  buildScatterModel,
  buildTimelineModel,
  describeChartDay,
  niceAxisBounds,
  scatterSummary,
  timelineSummary,
  tooltipContent,
  trendLabel
} from "./exploreChartData"

const sleepScore = getExploreMetric("sleepScore")
const readinessScore = getExploreMetric("readinessScore")

function day(
  date: string,
  sleep: number | null,
  options: { readiness?: number | null; matches?: boolean; tags?: string[] } = {}
): ExploreDay {
  return {
    date,
    matches: options.matches ?? false,
    metric: {
      date,
      sleepScore: sleep,
      readinessScore: options.readiness ?? null
    } as DailyMetricRow,
    tags: options.tags ?? []
  }
}

const segmentValues = (segments: Array<Array<readonly [number, number]>>) =>
  segments.map((segment) => segment.map(([, value]) => value))

describe("timeline line breaks", () => {
  it("breaks daily data across a long hole", () => {
    const model = buildTimelineModel(
      [
        day("2026-01-01", 70),
        day("2026-01-02", 71),
        day("2026-01-03", 72),
        day("2026-03-01", 80),
        day("2026-03-02", 81)
      ],
      sleepScore
    )

    expect(segmentValues(model.segments)).toEqual([
      [70, 71, 72],
      [80, 81]
    ])
  })

  it("keeps sparse data connected at its normal cadence", () => {
    const weekly = ["01", "08", "15", "22", "29"].map((d, index) =>
      day(`2026-01-${d}`, 70 + index)
    )

    expect(buildTimelineModel(weekly, sleepScore).segments).toHaveLength(1)
  })

  it("skips days without a value and sorts by date", () => {
    const model = buildTimelineModel(
      [day("2026-01-03", 72), day("2026-01-02", null), day("2026-01-01", 70)],
      sleepScore
    )

    expect(model.points.map((point) => point.date)).toEqual(["2026-01-01", "2026-01-03"])
    expect(model.domain.start).toBeLessThan(model.domain.end)
  })
})

describe("timeline rolling average (#24)", () => {
  it("breaks the average across a long gap like the raw line", () => {
    const model = buildTimelineModel(
      [
        day("2026-01-01", 70),
        day("2026-01-02", 70),
        day("2026-01-03", 70),
        day("2026-03-01", 80),
        day("2026-03-02", 80),
        day("2026-03-03", 80)
      ],
      sleepScore
    )

    expect(segmentValues(model.averageSegments)).toEqual([
      [70, 70, 70],
      [80, 80, 80]
    ])
  })

  it("does not average values from the other side of a short break", () => {
    // Daily data with a 6-day hole: the raw line breaks (threshold 3 days),
    // and the averages on each side only use their own segment.
    const days = [
      ...["01", "02", "03", "04"].map((d) => day(`2026-01-${d}`, 60)),
      ...["11", "12", "13", "14"].map((d) => day(`2026-01-${d}`, 90))
    ]

    expect(segmentValues(buildTimelineModel(days, sleepScore).averageSegments)).toEqual([
      [60, 60, 60, 60],
      [90, 90, 90, 90]
    ])
  })

  it("keeps one continuous average without gaps", () => {
    const days = ["01", "02", "03", "04", "05"].map((d, index) =>
      day(`2026-01-${d}`, 70 + index)
    )

    expect(segmentValues(buildTimelineModel(days, sleepScore).averageSegments)).toEqual([
      [72, 72, 72, 72, 72]
    ])
  })

  it("leaves out days with too few neighbours in the window", () => {
    const days = [day("2026-01-01", 60), day("2026-01-02", 62)]

    expect(buildTimelineModel(days, sleepScore).averageSegments).toEqual([])
  })
})

describe("axis bounds", () => {
  it("rounds outward to a nice step and stops at a score's hard maximum", () => {
    expect(niceAxisBounds([61, 98], sleepScore)).toEqual({ min: 40, max: 100, interval: 20 })
    expect(niceAxisBounds([72, 88], sleepScore)).toEqual({ min: 70, max: 90, interval: 5 })
  })

  it("steps whole hours for durations shown in hours", () => {
    const bounds = niceAxisBounds([300, 520], getExploreMetric("sedentaryMinutes"))

    expect(bounds.interval % 60).toBe(0)
    expect(bounds.min).toBeLessThanOrEqual(300)
    expect(bounds.max).toBeGreaterThanOrEqual(520)
  })
})

describe("scatter model", () => {
  const spread = (count: number, matches: boolean, start: number) =>
    Array.from({ length: count }, (_, index) =>
      day(`2026-02-${String(index + start).padStart(2, "0")}`, 60 + index * 2, {
        readiness: 55 + index * 3 + (index % 3),
        matches
      })
    )

  it("fits tagged and other days separately once each has enough days", () => {
    const model = buildScatterModel(
      [...spread(12, true, 1), ...spread(12, false, 13)],
      sleepScore,
      readinessScore
    )

    expect(model.trends.map((trend) => [trend.label, trend.count])).toEqual([
      ["tagged", 12],
      ["other", 12]
    ])
    expect(model.points.at(-1)?.matches).toBe(true)
  })

  it("draws no trend through fewer than ten days", () => {
    const model = buildScatterModel(spread(9, false, 1), sleepScore, readinessScore)

    expect(model.trends).toEqual([])
  })

  it("leaves out days missing either metric", () => {
    const model = buildScatterModel(
      [day("2026-02-01", 70, { readiness: 75 }), day("2026-02-02", 72)],
      sleepScore,
      readinessScore
    )

    expect(model.points.map((point) => point.date)).toEqual(["2026-02-01"])
  })

  it("labels a trend with its group, correlation, and size", () => {
    expect(
      trendLabel({ label: "tagged", tone: "match", r: 0.456, count: 81, from: [0, 0], to: [1, 1] })
    ).toBe("tagged: r = 0.46 · n = 81")
    expect(
      trendLabel({ label: "", tone: "text", r: -0.2, count: 30, from: [0, 0], to: [1, 1] })
    ).toBe("r = -0.20 · n = 30")
  })
})

describe("day descriptions", () => {
  const point = {
    date: "2026-03-05",
    shownDate: "2026-03-05",
    matches: true,
    tags: ["zeta", "Alpha"],
    x: 0,
    y: 82
  }

  it("lists the day's values and its tags in display order", () => {
    expect(tooltipContent(point, [{ metric: sleepScore, value: 82 }])).toEqual({
      date: "Mar 5, 2026",
      rows: [{ label: "Sleep score", value: "82" }],
      tags: ["Alpha", "Zeta"]
    })
  })

  it("dates activity on the day it happened, not on its night (#48)", () => {
    const steps = getExploreMetric("steps")
    const night = day("2026-03-05", 80)
    night.metric.steps = 9000
    const [activity] = buildTimelineModel([night], steps).points
    const [sleep] = buildTimelineModel([night], sleepScore).points

    expect(activity.date).toBe("2026-03-05")
    expect(activity.x).toBe(new Date("2026-03-04T12:00:00").getTime())
    expect(tooltipContent(activity, []).date).toBe("Mar 4, 2026")
    expect(tooltipContent(sleep, []).date).toBe("Mar 5, 2026")
    expect(buildScatterModel([night], steps, sleepScore).points[0].shownDate).toBe("2026-03-05")
    expect(buildScatterModel([night], steps, steps).points[0].shownDate).toBe("2026-03-04")
  })

  it("speaks a day with tag counts in words", () => {
    expect(describeChartDay(point, [{ metric: sleepScore, value: 82 }])).toBe(
      "Mar 5, 2026, Sleep score 82, 2 tags, tagged day"
    )
    expect(
      describeChartDay({ ...point, matches: false, tags: ["one"] }, [
        { metric: sleepScore, value: 82 }
      ])
    ).toBe("Mar 5, 2026, Sleep score 82, 1 tag")
  })

  it("summarizes each chart for its accessible name", () => {
    const days = [
      day("2026-01-01", 70, { readiness: 71, matches: true }),
      day("2026-01-02", 80, { readiness: 79 })
    ]

    expect(timelineSummary(buildTimelineModel(days, sleepScore))).toBe(
      "Sleep score timeline, 2 days from Jan 1, 2026 to Jan 2, 2026, 1 tagged, values from 70 to 80."
    )
    expect(scatterSummary(buildScatterModel(days, sleepScore, readinessScore))).toBe(
      "Readiness against Sleep score, 2 days, 1 tagged."
    )
    expect(timelineSummary(buildTimelineModel([], sleepScore))).toBe(
      "Sleep score timeline: no days with data."
    )
  })
})
