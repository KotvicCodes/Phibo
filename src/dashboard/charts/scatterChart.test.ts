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
  points: [{ date: "2025-01-01", matches: true, tags: [], x: 50, y: 50 }],
  trends: []
}

afterEach(() => {
  document.body.replaceChildren()
})

function setup() {
  const host = document.createElement("div")
  Object.defineProperty(host, "clientWidth", { value: 640 })
  document.body.appendChild(host)
  const onSelectDay = vi.fn()
  const props: ScatterChartProps = {
    model,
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

  return { chart, plot, onSelectDay, at }
}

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
