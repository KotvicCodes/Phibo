import { describe, expect, it } from "vitest"
import { exploreMetricDefinitions } from "../lib/analysis/correlations"
import {
  getVisibleExploreMetricKeys,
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
