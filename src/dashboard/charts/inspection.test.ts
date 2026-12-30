import { describe, expect, it } from "vitest"
import { linearScale } from "../chartScale"
import type { ChartPoint } from "../exploreChartData"
import {
  nearestVisibleIndex,
  scatterTooltipAnchor,
  timelineTooltipAnchor
} from "./inspection"

const point: ChartPoint = { date: "2025-01-02", shownDate: "2025-01-02", x: 10, y: 50, matches: true, tags: [] }

describe("timelineTooltipAnchor", () => {
  const yScale = linearScale([0, 100], [300, 0])

  it("follows the inspected day when the view moves under it", () => {
    const before = timelineTooltipAnchor(point, linearScale([0, 20], [0, 200]), yScale, false, 42)
    const panned = timelineTooltipAnchor(point, linearScale([5, 25], [0, 200]), yScale, false, 42)

    expect(before).toEqual({ x: 100, y: 42 })
    expect(panned).toEqual({ x: 50, y: 42 })
  })

  it("sits on the point itself for keyboard inspection or without a pointer", () => {
    const xScale = linearScale([0, 20], [0, 200])

    expect(timelineTooltipAnchor(point, xScale, yScale, true, 42)).toEqual({ x: 100, y: 150 })
    expect(timelineTooltipAnchor(point, xScale, yScale, false, null)).toEqual({ x: 100, y: 150 })
    expect(timelineTooltipAnchor(null, xScale, yScale, false, 42)).toBeNull()
  })
})

describe("scatterTooltipAnchor", () => {
  it("uses the point's current pixel position", () => {
    expect(scatterTooltipAnchor({ px: 12, py: 34 })).toEqual({ x: 12, y: 34 })
    expect(scatterTooltipAnchor(null)).toBeNull()
  })
})

describe("nearestVisibleIndex", () => {
  const days = [10, 12, 15]

  it("picks the nearest day inside the window, not a hidden closer one", () => {
    expect(nearestVisibleIndex(days, { start: 10.8, end: 17.8 }, 10.8)).toBe(1)
  })

  it("finds the nearest day as before when it is visible", () => {
    expect(nearestVisibleIndex(days, { start: 9, end: 16 }, 14)).toBe(2)
    expect(nearestVisibleIndex(days, { start: 9, end: 16 }, 9)).toBe(0)
  })

  it("returns -1 when the window holds no day", () => {
    expect(nearestVisibleIndex(days, { start: 12.5, end: 14.5 }, 13)).toBe(-1)
  })
})
