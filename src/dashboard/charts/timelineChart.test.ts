// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { exploreMetricDefinitions } from "../../lib/analysis/correlations"
import { mountComponent } from "../../ui/component"
import type { TimelineModel } from "../exploreChartData"
import { createTimelineChart, type TimelineChartProps } from "./timelineChart"

const dayMs = 86_400_000

function model(values: number[]): TimelineModel {
  const start = Date.UTC(2025, 0, 1)
  const points = values.map((y, index) => ({
    date: new Date(start + index * dayMs).toISOString().slice(0, 10),
    matches: index % 2 === 0,
    tags: [],
    x: start + index * dayMs,
    y
  }))

  return {
    metric: exploreMetricDefinitions[0],
    axisLabel: "Score",
    bounds: { min: 0, max: 100 } as TimelineModel["bounds"],
    points,
    segments: [points.map((point) => [point.x, point.y] as const)],
    averageSegments: [],
    domain: { start: points[0].x, end: points[points.length - 1].x }
  }
}

afterEach(() => {
  document.body.replaceChildren()
})

describe("timeline chart", () => {
  it("drops the inspected day and its tooltip when the data changes", async () => {
    const host = document.createElement("div")
    Object.defineProperty(host, "clientWidth", { value: 640 })
    document.body.appendChild(host)
    const onHover = vi.fn()
    const props: TimelineChartProps = {
      model: model([60, 70, 80, 75, 65, 72, 81, 77, 69, 74]),
      selectedDate: "",
      onHover,
      onSelectDay: vi.fn()
    }
    const chart = mountComponent(
      host,
      (initial: TimelineChartProps, invalidate) =>
        createTimelineChart(initial, invalidate, host),
      props
    )
    const plot = host.querySelector("rect[role=slider]") as SVGRectElement

    plot.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }))
    await Promise.resolve()

    expect(onHover).toHaveBeenLastCalledWith("2025-01-01")
    expect(host.querySelector(".chart-tooltip")?.textContent).toContain("2025")

    chart.update({ ...props, model: model([50, 55, 60, 65, 70, 75, 80, 85, 90, 95]) })
    await Promise.resolve()

    expect(onHover).toHaveBeenLastCalledWith("")
    expect(host.querySelector(".chart-tooltip")).toBeNull()
    expect(plot.getAttribute("aria-valuetext")).toBe("No day inspected")

    chart.destroy()
  })
})
