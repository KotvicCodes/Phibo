import { describe, expect, it } from "vitest"
import { exploreMetricDefinitions } from "../lib/analysis/correlations"
import {
  formatExploreDelta,
  getVisibleExploreMetricKeys,
  normalizeHiddenExploreMetrics,
  pickVisibleExploreMetric
} from "./exploreCharts"

describe("Explore axis fallback (#23)", () => {
  it("falls back to a visible metric when the default itself is hidden", () => {
    const hidden = ["sleepScore", "readinessScore"] as const
    const x = pickVisibleExploreMetric({
      current: "sleepScore",
      preferred: "sleepScore",
      hidden: [...hidden],
      favorites: []
    })
    const y = pickVisibleExploreMetric({
      current: "readinessScore",
      preferred: "readinessScore",
      hidden: [...hidden],
      favorites: [],
      otherAxis: x
    })

    const visible = getVisibleExploreMetricKeys([...hidden], [])
    expect(visible).toContain(x)
    expect(visible).toContain(y)
    expect(x).not.toBe(y)
  })

  it("prefers a favorite as the fallback", () => {
    expect(
      pickVisibleExploreMetric({
        current: "sleepScore",
        preferred: "sleepScore",
        hidden: ["sleepScore"],
        favorites: ["steps"]
      })
    ).toBe("steps")
  })

  it("keeps a visible current metric and returns to the visible default", () => {
    expect(
      pickVisibleExploreMetric({
        current: "steps",
        preferred: "sleepScore",
        hidden: ["sleepScore"],
        favorites: []
      })
    ).toBe("steps")
    expect(
      pickVisibleExploreMetric({
        current: "steps",
        preferred: "sleepScore",
        hidden: ["steps"],
        favorites: []
      })
    ).toBe("sleepScore")
  })

  it("keeps the current choice when every metric is hidden", () => {
    const all = exploreMetricDefinitions.map((metric) => metric.key)

    expect(
      pickVisibleExploreMetric({
        current: "sleepScore",
        preferred: "sleepScore",
        hidden: all,
        favorites: []
      })
    ).toBe("sleepScore")
  })
})

describe("restoring hidden Explore metrics", () => {
  const all = exploreMetricDefinitions.map((metric) => metric.key)

  it("gives the default axis metrics back when every metric was hidden", () => {
    const hidden = normalizeHiddenExploreMetrics(all)

    expect(getVisibleExploreMetricKeys(hidden, [])).toEqual([
      "sleepScore",
      "readinessScore"
    ])
    expect(
      pickVisibleExploreMetric({
        current: "steps",
        preferred: "sleepScore",
        hidden,
        favorites: [],
        otherAxis: "readinessScore"
      })
    ).toBe("sleepScore")
  })

  it("keeps a saved list that leaves a metric visible", () => {
    const hidden = all.filter((key) => key !== "steps")

    expect(normalizeHiddenExploreMetrics(hidden)).toBe(hidden)
  })
})

describe("Explore delta precision", () => {
  const metric = (key: string) =>
    exploreMetricDefinitions.find((definition) => definition.key === key)!
  const row = (key: string, delta: number) => ({
    delta,
    effectSize: null,
    metric: metric(key),
    otherAverage: null,
    otherCount: 0,
    taggedAverage: null,
    taggedCount: 0,
    toneDelta: null
  })

  it("shows two decimals for metrics whose spread is below one unit", () => {
    expect(formatExploreDelta(row("averageMetMinutes", 0.04))).toBe("+0.04 MET")
  })

  it("keeps one decimal elsewhere", () => {
    expect(formatExploreDelta(row("averageHrv", 2.3))).toBe("+2.3 ms")
  })
})
