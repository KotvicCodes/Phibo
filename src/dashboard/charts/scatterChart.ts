import { listen, memo, type Component } from "../../ui/component"
import { h, type Child } from "../../ui/dom"
import { observeWidth } from "../chartResize"
import { linearScale, nearestPointIndex, valueTicks } from "../chartScale"
import {
  chartColors,
  describeChartDay,
  scatterSummary,
  tooltipContent,
  trendLabel,
  type ChartPoint,
  type ScatterModel
} from "../exploreChartData"
import { formatAxisValue } from "../exploreCharts"
import { chartFrame } from "./chartFrame"
import { createChartTooltip } from "./chartTooltip"
import { scatterTooltipAnchor } from "./inspection"
import "./charts.css"

// One metric against another per day, with tagged and other days fitted
// separately. Hover or tap a point for its day, click to select it, or step
// through points with the arrow keys.
export interface ScatterChartProps {
  model: ScatterModel
  selectedDate: string
  height?: number
  onSelectDay: (date: string) => void
  onHover: (date: string) => void
}

const trendLineHeight = 17
// Pointer slack around a marker; touch gets more because fingers are wide.
const hitRadius = { mouse: 10, touch: 18 }

const trendColor = (tone: "match" | "text") =>
  tone === "match" ? chartColors.match : chartColors.text

export function createScatterChart(
  initialProps: ScatterChartProps,
  invalidate: () => void,
  host: HTMLElement
): Component<ScatterChartProps> {
  let props = initialProps
  let width = 0
  let svg: SVGSVGElement | null = null
  let inspected = -1
  let keyboardInspect = false
  // The pointer that pressed on the plot. A release only selects a day when
  // the same pointer started its press there, not after a drag that began
  // elsewhere on the page.
  let pressedPointer: number | null = null
  let plotFocused = false
  const clipId = `scatter-clip-${Math.round(Math.random() * 1e9)}`
  const tooltipView = createChartTooltip(invalidate)

  // Derived values the handlers read, refreshed on every render.
  let placed: Array<{ point: ChartPoint; px: number; py: number }> = []
  let keyboardOrder: number[] = []
  let selectedIndex = -1

  const widthObserver = observeWidth(host, (next) => {
    if (next !== width) {
      width = next
      invalidate()
    }
  })
  // A tapped tooltip stays up until the next tap lands somewhere else.
  const stopPointerDown = listen(window, "pointerdown", (event) => {
    if (event.pointerType === "touch" && !svg?.contains(event.target as Node)) {
      clearInspection()
      invalidate()
    }
  })

  const getPlot = memo((model: ScatterModel, chartWidth: number, height: number) => ({
    left: 64,
    // Leave headroom above the plot for the stacked trend labels so they
    // never overlap data points.
    top:
      model.trends.length > 0
        ? 12 + model.trends.length * trendLineHeight + 10
        : 20,
    right: Math.max(65, chartWidth - 24),
    bottom: height - 52
  }))
  const getScales = memo((model: ScatterModel, plot: ReturnType<typeof getPlot>) => ({
    xScale: linearScale([model.xBounds.min, model.xBounds.max], [plot.left, plot.right]),
    yScale: linearScale([model.yBounds.min, model.yBounds.max], [plot.bottom, plot.top])
  }))
  const getPlaced = memo((model: ScatterModel, scales: ReturnType<typeof getScales>) =>
    model.points.map((point) => ({
      point,
      px: scales.xScale(point.x),
      py: scales.yScale(point.y)
    }))
  )
  // Keyboard order runs left to right, then bottom to top.
  const getKeyboardOrder = memo((points: typeof placed) =>
    points
      .map((_, index) => index)
      .sort((a, b) => points[a].px - points[b].px || points[b].py - points[a].py)
  )
  const getSummary = memo(scatterSummary)
  // Points belong to the model, so an inspected index from an older model
  // would point at the wrong day. This runs at the start of each render,
  // before anything derived from the inspection.
  const clearOnModelChange = memo((_model: ScatterModel) => clearInspection())

  function clearInspection() {
    if (inspected !== -1) {
      inspected = -1
      props.onHover("")
    }
  }

  function inspect(index: number) {
    const target = placed[index]

    if (!target) {
      clearInspection()
      return
    }

    if (index !== inspected) {
      inspected = index
      props.onHover(target.point.date)
    }
  }

  function localPoint(event: PointerEvent) {
    const rect = (svg as SVGSVGElement).getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  function pointAt(event: PointerEvent) {
    const { x, y } = localPoint(event)
    const radius =
      event.pointerType === "touch" ? hitRadius.touch : hitRadius.mouse
    return { x, y, index: nearestPointIndex(placed, x, y, radius) }
  }

  function handlePointerMove(event: PointerEvent) {
    if (event.pointerType === "touch") return

    const { index } = pointAt(event)
    keyboardInspect = false

    if (index >= 0) {
      inspect(index)
    } else {
      clearInspection()
    }
  }

  function handlePointerDown(event: PointerEvent) {
    if (event.pointerType === "mouse" && event.button !== 0) return

    pressedPointer = event.pointerId
  }

  function handlePointerUp(event: PointerEvent) {
    if (event.pointerType === "mouse" && event.button !== 0) return

    const pressedHere = pressedPointer === event.pointerId
    pressedPointer = null

    if (!pressedHere) return

    const { index } = pointAt(event)
    keyboardInspect = false

    if (index >= 0) {
      inspect(index)
      props.onSelectDay(placed[index].point.date)
    } else if (event.pointerType === "touch") {
      clearInspection()
    }
  }

  function handlePointerLeave(event: PointerEvent) {
    // A press that leaves the plot no longer counts as a tap on it.
    pressedPointer = null
    if (event.pointerType !== "touch") clearInspection()
  }

  function moveInspection(step: number | "first" | "last") {
    const count = keyboardOrder.length

    if (count === 0) return

    const position = keyboardOrder.indexOf(
      inspected >= 0 ? inspected : selectedIndex
    )
    let next: number

    if (step === "first") {
      next = 0
    } else if (step === "last") {
      next = count - 1
    } else if (position < 0) {
      next = step > 0 ? 0 : count - 1
    } else {
      next = Math.min(Math.max(position + step, 0), count - 1)
    }

    keyboardInspect = true
    inspect(keyboardOrder[next])
  }

  function inspectedPlaced() {
    return inspected >= 0 ? (placed[inspected] ?? null) : null
  }

  function selectInspected() {
    const target = inspectedPlaced()

    if (target) {
      props.onSelectDay(target.point.date)
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    const handlers: Record<string, () => void> = {
      ArrowLeft: () => moveInspection(event.shiftKey ? -10 : -1),
      ArrowDown: () => moveInspection(event.shiftKey ? -10 : -1),
      ArrowRight: () => moveInspection(event.shiftKey ? 10 : 1),
      ArrowUp: () => moveInspection(event.shiftKey ? 10 : 1),
      Home: () => moveInspection("first"),
      End: () => moveInspection("last"),
      Enter: selectInspected,
      " ": selectInspected,
      Escape: () => clearInspection()
    }
    const handler = handlers[event.key]

    if (handler && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault()
      handler()
    }
  }

  function describe(point: ChartPoint) {
    return describeChartDay(point, [
      { metric: props.model.xMetric, value: point.x },
      { metric: props.model.yMetric, value: point.y }
    ])
  }

  function render(): Child {
    const { model, selectedDate } = props
    const height = props.height ?? 340

    clearOnModelChange(model)

    const plot = getPlot(model, width, height)
    const scales = getScales(model, plot)
    const { xScale, yScale } = scales

    placed = getPlaced(model, scales)
    keyboardOrder = getKeyboardOrder(placed)
    selectedIndex = model.points.findIndex(
      (point) => point.date === selectedDate
    )

    const current = inspectedPlaced()
    const anchor = scatterTooltipAnchor(current)
    const selectedPlaced = selectedIndex >= 0 ? placed[selectedIndex] : null
    const xTicks = valueTicks(model.xBounds).map((value) => ({
      px: xScale(value),
      label: formatAxisValue(value, model.xMetric)
    }))
    const yTicks = valueTicks(model.yBounds).map((value) => ({
      py: yScale(value),
      label: formatAxisValue(value, model.yMetric)
    }))
    const tooltip = current
      ? tooltipContent(current.point, [
          { metric: model.xMetric, value: current.point.x },
          { metric: model.yMetric, value: current.point.y }
        ])
      : null

    if (!(tooltip && anchor && current)) {
      tooltipView.reset()
    }

    return [
      width > 0 &&
        h(
          "svg",
          {
            class: "chart-svg",
            width,
            height,
            role: "group",
            "aria-label": getSummary(model),
            ref: (node) => (svg = node as unknown as SVGSVGElement | null)
          },
          h(
            "defs",
            null,
            h(
              "clipPath",
              { id: clipId },
              h("rect", {
                x: plot.left,
                y: plot.top,
                width: plot.right - plot.left,
                height: plot.bottom - plot.top
              })
            )
          ),
          chartFrame({
            plot,
            xTicks,
            yTicks,
            xGrid: true,
            xName: model.xAxisLabel,
            yName: model.yAxisLabel
          }),
          model.trends.map((trend, index) =>
            h(
              "text",
              {
                class: "chart-trend-label",
                x: width - 30,
                y: 6 + index * trendLineHeight,
                "text-anchor": "end",
                "dominant-baseline": "hanging",
                fill: trend.tone === "match" ? chartColors.matchText : chartColors.text
              },
              trendLabel(trend)
            )
          ),
          h(
            "g",
            { "clip-path": `url(#${clipId})` },
            model.trends.map((trend) =>
              h("line", {
                x1: xScale(trend.from[0]),
                y1: yScale(trend.from[1]),
                x2: xScale(trend.to[0]),
                y2: yScale(trend.to[1]),
                stroke: trendColor(trend.tone),
                "stroke-width": "2",
                "stroke-dasharray": "8 5",
                "stroke-opacity": "0.8"
              })
            )
          ),
          h(
            "g",
            { "aria-hidden": "true" },
            placed.map(({ point, px, py }) =>
              point.matches
                ? h("circle", {
                    cx: px,
                    cy: py,
                    r: "6.5",
                    fill: chartColors.match,
                    stroke: chartColors.halo,
                    "stroke-width": "2"
                  })
                : h("circle", {
                    cx: px,
                    cy: py,
                    r: "4.5",
                    fill: chartColors.other,
                    "fill-opacity": "0.82",
                    stroke: chartColors.halo,
                    "stroke-width": "1.5"
                  })
            ),
            selectedPlaced &&
              h("circle", {
                cx: selectedPlaced.px,
                cy: selectedPlaced.py,
                r: "8.5",
                fill: chartColors.selected,
                stroke: chartColors.halo,
                "stroke-width": "2"
              }),
            current &&
              current !== selectedPlaced &&
              h("circle", {
                cx: current.px,
                cy: current.py,
                r: current.point.matches ? 9 : 6.5,
                fill: current.point.matches
                  ? chartColors.match
                  : chartColors.other,
                stroke: chartColors.halo,
                "stroke-width": "2"
              })
          ),
          h("rect", {
            class: [
              "chart-scatter-hit",
              { "chart-pointing": inspected >= 0 && !keyboardInspect }
            ],
            x: plot.left,
            y: plot.top,
            width: plot.right - plot.left,
            height: plot.bottom - plot.top,
            role: "slider",
            tabindex: "0",
            "aria-label": `Inspect days from lowest to highest ${model.xMetric.label}. Enter selects.`,
            "aria-valuemin": 0,
            "aria-valuemax": Math.max(keyboardOrder.length - 1, 0),
            "aria-valuenow": Math.max(keyboardOrder.indexOf(inspected), 0),
            "aria-valuetext": current
              ? describe(current.point)
              : "No day inspected",
            on: {
              pointermove: handlePointerMove,
              pointerdown: handlePointerDown,
              pointerup: handlePointerUp,
              pointercancel: () => (pressedPointer = null),
              pointerleave: handlePointerLeave,
              keydown: handleKeydown,
              focus: (event) =>
                (plotFocused = (event.currentTarget as Element).matches(
                  ":focus-visible"
                )),
              blur: () => {
                plotFocused = false
                if (keyboardInspect) clearInspection()
              }
            }
          }),
          plotFocused &&
            h("rect", {
              class: "chart-focus-ring",
              x: plot.left - 3,
              y: plot.top - 3,
              width: plot.right - plot.left + 6,
              height: plot.bottom - plot.top + 6,
              rx: "4"
            })
        ),
      tooltip &&
        anchor &&
        current &&
        tooltipView.render({
          content: tooltip,
          anchor,
          bounds: { width, height },
          borderColor: current.point.matches
            ? chartColors.match
            : chartColors.other
        })
    ]
  }

  return {
    update(next) {
      props = next
    },
    render,
    destroy() {
      widthObserver.destroy()
      stopPointerDown()
    }
  }
}
