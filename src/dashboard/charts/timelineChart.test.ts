// @vitest-environment happy-dom
import { readFileSync } from "node:fs"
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
    shownDate: new Date(start + index * dayMs).toISOString().slice(0, 10),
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
  it("inspects the nearest visible day at a zoom edge", async () => {
    const host = document.createElement("div")
    Object.defineProperty(host, "clientWidth", { value: 640 })
    document.body.appendChild(host)
    const full = model([60, 70, 80, 75, 65, 72, 81, 77, 69])
    const sparse = { ...full, points: [full.points[0], full.points[2], full.points[5], full.points[8]] }
    const onHover = vi.fn()
    const chart = mountComponent(host,
      (props: TimelineChartProps, invalidate) => createTimelineChart(props, invalidate, host),
      { model: sparse, selectedDate: "", onHover, onSelectDay: vi.fn() })
    const plot = host.querySelector("rect[role=slider]") as SVGRectElement
    plot.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }))
    await Promise.resolve()
    plot.dispatchEvent(new PointerEvent("pointermove", {
      clientX: 64, clientY: 100, pointerId: 1, pointerType: "mouse", bubbles: true
    }))
    expect(onHover).toHaveBeenLastCalledWith("2025-01-03")
    chart.destroy()
  })

})

function zoomSetup(count = 1500) {
  const host = document.createElement("div")
  Object.defineProperty(host, "clientWidth", { value: 640 })
  document.body.append(host)
  const data = model(Array.from({ length: count }, () => 70))
  const chart = mountComponent(host,
    (props: TimelineChartProps, invalidate) => createTimelineChart(props, invalidate, host),
    { model: data, selectedDate: "", onHover: vi.fn(), onSelectDay: vi.fn() })
  const plot = host.querySelector("rect[role=slider]")!
  const edge = (name: string) => host.querySelector<SVGElement>(`[aria-label="Zoom window ${name}"]`)!
  const values = () => ({
    start: Number(edge("start").getAttribute("aria-valuenow")),
    end: Number(edge("end").getAttribute("aria-valuenow"))
  })
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  return { host, chart, data, plot, edge, values, button }
}

it("offers separate 44px controls that adjust each edge and move a long window", async () => {
  const { host, chart, plot, values, button } = zoomSetup()
  const style = document.createElement("style")
  style.textContent = readFileSync("src/dashboard/charts/charts.css", "utf8")
  document.body.append(style)
  expect(host.querySelectorAll(".chart-window-control button")).toHaveLength(6)
  for (const control of host.querySelectorAll<HTMLButtonElement>(".chart-window-control button")) {
    expect(getComputedStyle(control).minHeight).toBe("44px")
    expect(getComputedStyle(control).minWidth).toBe("44px")
    expect(control.closest("svg")).toBeNull()
    expect(control.tabIndex).toBe(0)
  }
  expect(button("Move window earlier by one day").disabled).toBe(true)
  expect(button("Move window later by one day").disabled).toBe(true)
  plot.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }))
  await Promise.resolve()
  const initial = values()
  button("Zoom start later by one day").click(); await Promise.resolve()
  expect(values()).toEqual({ start: initial.start + dayMs, end: initial.end })
  button("Zoom end earlier by one day").click(); await Promise.resolve()
  expect(values()).toEqual({ start: initial.start + dayMs, end: initial.end - dayMs })
  const resized = values()
  button("Move window later by one day").click(); await Promise.resolve()
  expect(values()).toEqual({ start: resized.start + dayMs, end: resized.end + dayMs })
  button("Move window earlier by one day").click(); await Promise.resolve()
  expect(values()).toEqual(resized)
  chart.destroy()
})

it("disables controls at the seven-day minimum and clamps movement to the domain", async () => {
  const { chart, data, plot, values, button } = zoomSetup(9)
  plot.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }))
  await Promise.resolve()
  expect(values().end - values().start).toBe(7 * dayMs)
  expect(button("Zoom start later by one day").disabled).toBe(true)
  expect(button("Zoom end earlier by one day").disabled).toBe(true)
  button("Move window earlier by one day").click(); await Promise.resolve()
  expect(values().start).toBe(data.domain.start)
  expect(button("Move window earlier by one day").disabled).toBe(true)
  button("Move window later by one day").click(); await Promise.resolve()
  expect(values().end).toBe(data.domain.end)
  expect(button("Move window later by one day").disabled).toBe(true)
  chart.destroy()
})

it("preserves off-center slider grabs alongside the new controls", async () => {
  const { chart, data, plot, edge, values } = zoomSetup()
  plot.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }))
  await Promise.resolve()
  const initial = values()
  const handle = edge("start")
  Object.defineProperty(handle, "setPointerCapture", { value: () => {} })
  const span = data.domain.end - data.domain.start
  const px = 64 + (initial.start - data.domain.start) / span * 552 - 6
  const pointer = { clientY: 320, pointerId: 1, pointerType: "mouse", button: 0, bubbles: true }
  handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: px }))
  handle.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: px + 1 }))
  handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: px + 1 }))
  await Promise.resolve()
  expect(values().start - initial.start).toBeCloseTo(span / 552, 2)
  expect(values().end).toBe(initial.end)
  chart.destroy()
})
