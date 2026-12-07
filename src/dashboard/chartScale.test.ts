import { describe, expect, it } from "vitest"
import {
  clampWindow,
  linearScale,
  nearestPointIndex,
  nearestSortedIndex,
  panWindow,
  dragWindowEdge,
  resizeWindowEdge,
  segmentsAreaPath,
  segmentsPath,
  sliderHitRegions,
  sortedRange,
  timeTicks,
  valueTicks,
  zoomWindow
} from "./chartScale"

const dayMs = 86_400_000
const noon = (date: string) => new Date(`${date}T12:00:00`).getTime()

describe("linearScale", () => {
  it("maps a domain onto a range and back", () => {
    const scale = linearScale([0, 100], [300, 20])

    expect(scale(0)).toBe(300)
    expect(scale(100)).toBe(20)
    expect(scale(50)).toBe(160)
    expect(scale.invert(160)).toBe(50)
  })

  it("does not divide by zero on an empty domain", () => {
    const scale = linearScale([5, 5], [0, 100])

    expect(Number.isFinite(scale(5))).toBe(true)
    expect(Number.isFinite(scale.invert(50))).toBe(true)
  })
})

describe("valueTicks", () => {
  it("steps from min to max at the interval", () => {
    expect(valueTicks({ min: 50, max: 100, interval: 10 })).toEqual([
      50, 60, 70, 80, 90, 100
    ])
  })

  it("keeps fractional steps free of float drift", () => {
    expect(valueTicks({ min: 0.1, max: 0.5, interval: 0.1 })).toEqual([
      0.1, 0.2, 0.3, 0.4, 0.5
    ])
  })

  it("ends on max when the bounds were clamped off the step grid", () => {
    expect(valueTicks({ min: 0, max: 95, interval: 20 })).toEqual([
      0, 20, 40, 60, 80, 95
    ])
  })
})

describe("timeTicks", () => {
  it("labels months by name for a half-year range", () => {
    const ticks = timeTicks(noon("2025-01-01"), noon("2025-06-30"), 8)

    expect(ticks.map((tick) => tick.label)).toEqual([
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun"
    ])
  })

  it("uses fixed weekly days with month and day labels when zoomed in", () => {
    const ticks = timeTicks(noon("2025-03-03"), noon("2025-03-27"), 5)

    expect(ticks.map((tick) => tick.label)).toEqual(["Mar 8", "Mar 15", "Mar 22"])
  })

  it("marks year boundaries as major on multi-year ranges", () => {
    const ticks = timeTicks(noon("2021-01-01"), noon("2025-12-31"), 6)

    expect(ticks.map((tick) => tick.label)).toEqual(["2022", "2023", "2024", "2025"])
    expect(ticks.every((tick) => tick.major)).toBe(true)
  })

  it("never returns more ticks than requested", () => {
    for (const maxTicks of [2, 3, 5, 8, 13, 20]) {
      const ticks = timeTicks(noon("2023-02-14"), noon("2025-08-02"), maxTicks)
      expect(ticks.length).toBeLessThanOrEqual(maxTicks)
      expect(ticks.length).toBeGreaterThan(0)
    }
  })

  it("returns no ticks for an empty range", () => {
    expect(timeTicks(noon("2025-01-01"), noon("2025-01-01"), 5)).toEqual([])
  })
})

describe("zoom windows", () => {
  const domain = { start: 0, end: 1000 }

  it("slides a window that drifts past an edge back inside without shrinking", () => {
    expect(clampWindow({ start: -50, end: 150 }, domain, 10)).toEqual({ start: 0, end: 200 })
    expect(clampWindow({ start: 900, end: 1100 }, domain, 10)).toEqual({ start: 800, end: 1000 })
  })

  it("widens a window narrower than the minimum span around its center", () => {
    expect(clampWindow({ start: 500, end: 502 }, domain, 100)).toEqual({ start: 451, end: 551 })
  })

  it("collapses a window wider than the data to the full domain", () => {
    expect(clampWindow({ start: -500, end: 2000 }, domain, 10)).toEqual(domain)
  })

  it("keeps the anchor in place while zooming", () => {
    const zoomed = zoomWindow(domain, domain, 250, 0.5, 10)

    expect(zoomed).toEqual({ start: 125, end: 625 })
    expect((250 - zoomed.start) / (zoomed.end - zoomed.start)).toBeCloseTo(0.25)
  })

  it("stops zooming in at the minimum span and out at the domain", () => {
    const tight = zoomWindow({ start: 400, end: 600 }, domain, 500, 0.01, 50)
    expect(tight.end - tight.start).toBe(50)

    expect(zoomWindow({ start: 400, end: 600 }, domain, 500, 100, 50)).toEqual(domain)
  })

  it("leaves the window alone when zooming in further at the minimum span", () => {
    const window = { start: 10 * dayMs, end: 17 * dayMs }
    const wide = { start: 0, end: 100 * dayMs }

    expect(zoomWindow(window, wide, 11 * dayMs, Math.exp(-0.1), 7 * dayMs)).toEqual(window)
  })

  it("keeps an off-center anchor in place when the zoom stops at the minimum span", () => {
    const zoomed = zoomWindow({ start: 0, end: 20 }, { start: 0, end: 100 }, 5, 0.1, 10)

    expect(zoomed.end - zoomed.start).toBe(10)
    expect((5 - zoomed.start) / (zoomed.end - zoomed.start)).toBeCloseTo(0.25)
  })

  it("pans up to an edge and no further", () => {
    expect(panWindow({ start: 100, end: 300 }, domain, -500, 10)).toEqual({ start: 0, end: 200 })
    expect(panWindow({ start: 100, end: 300 }, domain, 50, 10)).toEqual({ start: 150, end: 350 })
  })

  it("moves one slider edge while the other stays put", () => {
    const window = { start: 200, end: 600 }

    expect(resizeWindowEdge(window, domain, "start", 100, 50)).toEqual({ start: 100, end: 600 })
    expect(resizeWindowEdge(window, domain, "start", 590, 50)).toEqual({ start: 550, end: 600 })
    expect(resizeWindowEdge(window, domain, "start", -100, 50)).toEqual({ start: 0, end: 600 })
    expect(resizeWindowEdge(window, domain, "end", 210, 50)).toEqual({ start: 200, end: 250 })
    expect(resizeWindowEdge(window, domain, "end", 5000, 50)).toEqual({ start: 200, end: 1000 })
  })

  it("handles a domain shorter than the minimum span", () => {
    const short = { start: 0, end: 3 * dayMs }

    expect(zoomWindow(short, short, dayMs, 0.5, 7 * dayMs)).toEqual(short)
    expect(resizeWindowEdge(short, short, "start", 2 * dayMs, 7 * dayMs)).toEqual(short)
  })
})

describe("slider hit regions", () => {
  const width = ([from, to]: readonly [number, number]) => to - from

  it("centers the handles on the edges of a wide window", () => {
    expect(sliderHitRegions(100, 300, 8, 8)).toEqual({
      start: [92, 108],
      move: [108, 292],
      end: [292, 308]
    })
  })

  it("keeps a move target between the handles of a very narrow window", () => {
    const regions = sliderHitRegions(200, 202, 8, 8)

    expect(width(regions.move)).toBe(8)
    expect(regions.move[0]).toBeLessThanOrEqual(200)
    expect(regions.move[1]).toBeGreaterThanOrEqual(202)
    expect(regions.start[1]).toBe(regions.move[0])
    expect(regions.end[0]).toBe(regions.move[1])
    expect(width(regions.start)).toBe(16)
    expect(width(regions.end)).toBe(16)
  })

  it("never lets the regions overlap as the window narrows", () => {
    for (const span of [0, 1, 5, 12, 23, 24, 25, 60]) {
      const regions = sliderHitRegions(100, 100 + span, 8, 8)

      expect(regions.start[1]).toBeLessThanOrEqual(regions.move[0])
      expect(regions.move[1]).toBeLessThanOrEqual(regions.end[0])
      expect(width(regions.move)).toBeGreaterThanOrEqual(8)
    }
  })
})

describe("point lookup", () => {
  it("finds the nearest sorted value, preferring the earlier one on a tie", () => {
    const values = [10, 20, 30]

    expect(nearestSortedIndex(values, 0)).toBe(0)
    expect(nearestSortedIndex(values, 24)).toBe(1)
    expect(nearestSortedIndex(values, 25)).toBe(1)
    expect(nearestSortedIndex(values, 26)).toBe(2)
    expect(nearestSortedIndex(values, 99)).toBe(2)
    expect(nearestSortedIndex([], 5)).toBe(-1)
  })

  it("returns the index range inside a window", () => {
    const values = [1, 2, 2, 3, 5, 8]

    expect(sortedRange(values, 2, 5)).toEqual({ from: 1, to: 5 })
    expect(sortedRange(values, 6, 7)).toEqual({ from: 5, to: 5 })
    expect(sortedRange(values, 0, 100)).toEqual({ from: 0, to: 6 })
  })

  it("picks the closest point within the radius, later points winning ties", () => {
    const points = [
      { px: 10, py: 10 },
      { px: 14, py: 10 },
      { px: 14, py: 10 }
    ]

    expect(nearestPointIndex(points, 11, 10, 5)).toBe(0)
    expect(nearestPointIndex(points, 14, 10, 5)).toBe(2)
    expect(nearestPointIndex(points, 40, 40, 5)).toBe(-1)
  })
})

describe("segment paths", () => {
  const identity = (value: number) => value

  it("starts a new subpath for every segment so gaps stay open", () => {
    const path = segmentsPath(
      [
        [
          [0, 1],
          [1, 2]
        ],
        [],
        [[5, 6]]
      ],
      identity,
      identity
    )

    expect(path).toBe("M0.0,1.0L1.0,2.0M5.0,6.0")
  })

  it("closes each area down to the baseline", () => {
    const path = segmentsAreaPath(
      [
        [
          [0, 1],
          [2, 3]
        ]
      ],
      identity,
      identity,
      10
    )

    expect(path).toBe("M0.0,10L0.0,1.0L2.0,3.0L2.0,10Z")
  })
})

describe("dragWindowEdge", () => {
  const domain = { start: 0, end: 1925 * dayMs }
  const narrow = { start: 700 * dayMs, end: 707 * dayMs }

  it("moves the grabbed edge by the pointer delta, not to the pointer", () => {
    // A press beside a narrow window's start handle, then a one-day move left.
    expect(dragWindowEdge(narrow, domain, "start", -dayMs, 7 * dayMs)).toEqual({
      start: 699 * dayMs,
      end: 707 * dayMs
    })
    expect(dragWindowEdge(narrow, domain, "end", 3 * dayMs, 7 * dayMs)).toEqual({
      start: 700 * dayMs,
      end: 710 * dayMs
    })
  })

  it("leaves a window at the minimum span unchanged on an inward drag", () => {
    expect(dragWindowEdge(narrow, domain, "start", dayMs, 7 * dayMs)).toEqual(narrow)
    expect(dragWindowEdge(narrow, domain, "end", -dayMs, 7 * dayMs)).toEqual(narrow)
  })

  it("keeps a zero delta from moving the edge", () => {
    expect(dragWindowEdge(narrow, domain, "start", 0, 7 * dayMs)).toEqual(narrow)
  })
})
