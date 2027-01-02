// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { exploreMetricDefinitions } from "../../lib/analysis/correlations"
import { mountComponent } from "../../ui/component"
import type { ScatterModel } from "../exploreChartData"
import { createScatterChart, type ScatterChartProps } from "./scatterChart"

const model: ScatterModel = {
  xMetric: exploreMetricDefinitions[0],
  yMetric: exploreMetricDefinitions[1],
  xAxisLabel: "X",
  yAxisLabel: "Y",
  xBounds: { min: 0, max: 100 } as ScatterModel["xBounds"],
  yBounds: { min: 0, max: 100 } as ScatterModel["yBounds"],
  points: [{ date: "2025-01-01", shownDate: "2025-01-01", matches: true, tags: [], x: 50, y: 50 }],
  trends: []
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

function setup(data = model) {
  const host = document.createElement("div")
  Object.defineProperty(host, "clientWidth", { value: 640 })
  document.body.appendChild(host)
  const onSelectDay = vi.fn()
  const props: ScatterChartProps = {
    model: data,
    selectedDate: "",
    onSelectDay,
    onHover: vi.fn()
  }
  const chart = mountComponent(
    host,
    (initial: ScatterChartProps, invalidate) =>
      createScatterChart(initial, invalidate, host),
    props
  )
  const plot = host.querySelector("rect[role=slider]") as SVGRectElement
  const marker = host.querySelector("circle") as SVGCircleElement
  const at = {
    clientX: Number(marker.getAttribute("cx")),
    clientY: Number(marker.getAttribute("cy")),
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    bubbles: true
  }

  return { chart, plot, onSelectDay, at, props }
}

it("labels a trend in a shade for text and draws it in the one for marks", () => {
  const trend: ScatterModel["trends"][number] = {
    tone: "match", from: [0, 10], to: [100, 90], label: "Tagged", r: 0.5, count: 20
  }
  const { chart } = setup({ ...model, trends: [trend] })

  expect(document.querySelector(".chart-trend-label")!.getAttribute("fill")).toBe("var(--good-text)")
  expect(document.querySelector("line[stroke-dasharray='8 5']")!.getAttribute("stroke")).toBe("var(--good)")
  chart.destroy()
})

describe("scatter chart selection", () => {
  it("selects a day on a press and release over its marker", () => {
    const { chart, plot, onSelectDay, at } = setup()

    plot.dispatchEvent(new PointerEvent("pointerdown", at))
    plot.dispatchEvent(new PointerEvent("pointerup", at))

    expect(onSelectDay).toHaveBeenCalledWith("2025-01-01")
    chart.destroy()
  })

  it("ignores a release whose press started outside the plot", () => {
    const { chart, plot, onSelectDay, at } = setup()

    plot.dispatchEvent(new PointerEvent("pointerup", at))

    expect(onSelectDay).not.toHaveBeenCalled()
    chart.destroy()
  })

  it("forgets a press that was cancelled", () => {
    const { chart, plot, onSelectDay, at } = setup()

    plot.dispatchEvent(new PointerEvent("pointerdown", at))
    plot.dispatchEvent(new PointerEvent("pointercancel", at))
    plot.dispatchEvent(new PointerEvent("pointerup", at))

    expect(onSelectDay).not.toHaveBeenCalled()
    chart.destroy()
  })
})

it("reuses point placement on selection updates and recomputes for a changed model", async () => {
  const data: ScatterModel = {
    ...model,
    points: Array.from({ length: 1500 }, (_, index) => ({
      ...model.points[0], date: new Date(Date.UTC(2020, 0, 1 + index)).toISOString().slice(0, 10), x: index % 100, y: index % 90
    }))
  }
  const map = vi.spyOn(data.points, "map")
  const { chart, props } = setup(data)
  const initialCalls = map.mock.calls.length
  chart.update({ ...props, selectedDate: data.points[1].date })
  await Promise.resolve()
  expect(map).toHaveBeenCalledTimes(initialCalls)
  chart.update({ ...props, model: { ...data, xBounds: { ...data.xBounds, max: 200 } } })
  await Promise.resolve()
  expect(map.mock.calls.length).toBeGreaterThan(initialCalls)
  chart.destroy()
})
