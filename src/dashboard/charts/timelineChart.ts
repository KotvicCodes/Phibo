import { listen, memo, type Component } from "../../ui/component"
import { h, type Child } from "../../ui/dom"
import { observeWidth } from "../chartResize"
import {
  clampWindow,
  dragWindowEdge,
  isFullWindow,
  linearScale,
  panWindow,
  resizeWindowEdge,
  segmentsAreaPath,
  segmentsPath,
  sliderHitRegions,
  sortedRange,
  timeTicks,
  valueTicks,
  zoomWindow,
  type ZoomWindow
} from "../chartScale"
import {
  chartColors,
  describeChartDay,
  formatChartTime,
  timelineSummary,
  tooltipContent,
  type ChartPoint,
  type TimelineModel
} from "../exploreChartData"
import { formatAxisValue } from "../exploreCharts"
import { createTouchZoom } from "../touchZoom"
import { chartFrame } from "./chartFrame"
import { createChartTooltip } from "./chartTooltip"
import { nearestVisibleIndex, timelineTooltipAnchor } from "./inspection"
import "./charts.css"

// Metric over time with the 30-day average, tagged and selected days, an
// axis tooltip, and a zoom window driven by the wheel, drag, pinch, the
// slider below the plot, or the keyboard.
export interface TimelineChartProps {
  model: TimelineModel
  selectedDate: string
  height?: number
  onSelectDay: (date: string) => void
  onHover: (date: string) => void
}

const grid = { left: 64, right: 24, top: 20, bottom: 64 }
const sliderHeight = 18
const sliderBottom = 10
const dayMs = 86_400_000
// A week is the closest zoom: fewer days leave nothing to compare.
const minSpan = 7 * dayMs
// Raw day markers stop drawing once they would sit closer than this many
// pixels apart; the line alone reads better at that density.
const minMarkerSpacing = 1.5
const dragThreshold = 4

type Plot = { left: number; top: number; right: number; bottom: number }

type Drag =
  | {
      kind: "pan"
      pointerId: number
      originX: number
      origin: ZoomWindow
      moved: boolean
    }
  | {
      kind: "start" | "end" | "move"
      pointerId: number
      originX: number
      origin: ZoomWindow
    }

// Rough 12px label width; exact text metrics would need a DOM read per
// frame and a few pixels of slack is all the layout needs.
function textWidth(label: string) {
  return label.length * 7.2
}

export function createTimelineChart(
  initialProps: TimelineChartProps,
  invalidate: () => void,
  host: HTMLElement
): Component<TimelineChartProps> {
  let props = initialProps
  let width = 0
  let svg: SVGSVGElement | null = null
  let view: ZoomWindow = { start: 0, end: 0 }
  let domainKey = ""
  let inspected = -1
  // Pointer inspections remember only the pointer's height; the tooltip's
  // horizontal position always follows the inspected day, so it stays right
  // after a pan, zoom, or resize.
  let pointerY: number | null = null
  let keyboardInspect = false
  let sliderActive = false
  let plotFocused = false
  let drag: Drag | null = null
  const touchZoom = createTouchZoom()
  const clipId = `timeline-clip-${Math.round(Math.random() * 1e9)}`
  const tooltipView = createChartTooltip(invalidate)

  // Derived values the handlers read, refreshed on every render.
  let domain: ZoomWindow = { start: 0, end: 0 }
  let plot: Plot = { left: 0, top: 0, right: 0, bottom: 0 }
  let plotWidth = 0
  let xScale = linearScale([0, 1], [0, 1])
  let yScale = linearScale([0, 1], [0, 1])
  let sliderScale = linearScale([0, 1], [0, 1])
  let xs: number[] = []
  let visible = { from: 0, to: 0 }
  let selectedPoint: ChartPoint | null = null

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

  // A single day (or none) still needs a visible span to draw into.
  const getDomain = memo((model: TimelineModel) =>
    model.domain.end - model.domain.start >= 2 * dayMs
      ? model.domain
      : { start: model.domain.start - dayMs, end: model.domain.end + dayMs }
  )
  const getPlot = memo((chartWidth: number, height: number) => ({
    left: grid.left,
    top: grid.top,
    right: Math.max(grid.left + 1, chartWidth - grid.right),
    bottom: height - grid.bottom
  }))
  const getXScale = memo((window: ZoomWindow, area: Plot) =>
    linearScale([window.start, window.end], [area.left, area.right])
  )
  const getYScale = memo((model: TimelineModel, area: Plot) =>
    linearScale([model.bounds.min, model.bounds.max], [area.bottom, area.top])
  )
  const getSliderScale = memo((full: ZoomWindow, area: Plot) =>
    linearScale([full.start, full.end], [area.left, area.right])
  )
  const getSliderY = memo((model: TimelineModel, sliderTop: number) =>
    linearScale(
      [model.bounds.min, model.bounds.max],
      [sliderTop + sliderHeight - 1, sliderTop + 1]
    )
  )
  const getXs = memo((model: TimelineModel) =>
    model.points.map((point) => point.x)
  )
  const getPaths = memo(
    (
      model: TimelineModel,
      x: typeof xScale,
      y: typeof yScale
    ) => ({
      raw: segmentsPath(model.segments, x, y),
      average: segmentsPath(model.averageSegments, x, y)
    })
  )
  const getShadow = memo(
    (
      model: TimelineModel,
      x: typeof sliderScale,
      y: ReturnType<typeof getSliderY>,
      sliderTop: number
    ) => ({
      path: segmentsPath(model.segments, x, y),
      area: segmentsAreaPath(model.segments, x, y, sliderTop + sliderHeight)
    })
  )
  const getSummary = memo(timelineSummary)
  // Keep the zoom while only tags or the selection change; a new metric
  // with a different date span starts fully zoomed out.
  const syncDomain = memo((next: ZoomWindow) => {
    const key = `${next.start}:${next.end}`

    if (key !== domainKey) {
      domainKey = key
      view = { ...next }
      // A gesture still in progress holds the old window; letting its next
      // move apply would undo this reset.
      drag = null
      touchZoom.cancel()
    }
  })
  // Points belong to the model, so an inspected index from an older model
  // would point at the wrong day. This runs at the start of each render,
  // before anything derived from the inspection.
  const clearOnModelChange = memo((_model: TimelineModel) => clearInspection())

  function inspectedPoint() {
    return inspected >= 0 ? (props.model.points[inspected] ?? null) : null
  }

  function clearInspection() {
    if (inspected !== -1) {
      inspected = -1
      pointerY = null
      props.onHover("")
    }
  }

  function inspect(index: number, atY: number | null) {
    const point = props.model.points[index]

    if (!point) {
      clearInspection()
      return
    }

    pointerY = atY

    if (index !== inspected) {
      inspected = index
      props.onHover(point.date)
    }
  }

  function localPoint(event: PointerEvent | WheelEvent) {
    const rect = (svg as SVGSVGElement).getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  // Pixel to time against the current window. Handlers call this right
  // after changing the window, before the next render updates xScale.
  function timeAt(x: number) {
    return linearScale([view.start, view.end], [plot.left, plot.right]).invert(
      x
    )
  }

  function inspectAt(x: number, y: number) {
    const index = nearestVisibleIndex(xs, view, timeAt(x))

    if (index >= 0) {
      inspect(index, y)
    } else {
      clearInspection()
    }
  }

  function inPlot(x: number, y: number) {
    return (
      x >= plot.left && x <= plot.right && y >= plot.top && y <= plot.bottom
    )
  }

  // The scales catch up with the new view on the next render; handlers that
  // inspect right after a view change convert through timeAt instead.
  function setView(next: ZoomWindow) {
    view = next

    const point = inspectedPoint()

    if (point && (point.x < view.start || point.x > view.end)) {
      clearInspection()
    }
  }

  function handlePlotPointerDown(event: PointerEvent) {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return
    }

    const { x, y } = localPoint(event)
    ;(event.currentTarget as Element).setPointerCapture(event.pointerId)
    keyboardInspect = false

    if (
      event.pointerType === "touch" &&
      touchZoom.down(event.pointerId, x, view, timeAt)
    ) {
      drag = null
      return
    }

    drag = {
      kind: "pan",
      pointerId: event.pointerId,
      originX: x,
      origin: view,
      moved: false
    }
    inspectAt(x, y)
  }

  function handlePlotPointerMove(event: PointerEvent) {
    const { x, y } = localPoint(event)

    if (event.pointerType === "touch") {
      const pinched = touchZoom.move(event.pointerId, x, domain, minSpan)

      if (pinched) {
        setView(pinched)
        return
      }

      if (touchZoom.pinching) {
        return
      }
    }

    if (drag?.kind === "pan" && drag.pointerId === event.pointerId) {
      const dx = x - drag.originX

      if (Math.abs(dx) > dragThreshold) {
        drag.moved = true
      }

      if (drag.moved) {
        const span = drag.origin.end - drag.origin.start
        setView(
          panWindow(drag.origin, domain, (-dx * span) / plotWidth, minSpan)
        )
      }
    }

    if (inPlot(x, y) || drag) {
      inspectAt(Math.min(Math.max(x, plot.left), plot.right), y)
    } else {
      clearInspection()
    }
  }

  function endPlotPointer(event: PointerEvent, cancelled: boolean) {
    if (
      event.pointerType === "touch" &&
      touchZoom.up(event.pointerId, view, timeAt)
    ) {
      drag = null
      return
    }

    if (drag?.kind === "pan" && drag.pointerId === event.pointerId) {
      const point = inspectedPoint()

      if (!cancelled && !drag.moved && point) {
        props.onSelectDay(point.date)
      }

      drag = null
    }
  }

  function handlePlotPointerLeave(event: PointerEvent) {
    // A tap leaves its tooltip up, like a hover that stays put.
    if (event.pointerType !== "touch" && !drag) {
      clearInspection()
    }
  }

  function handleWheel(event: WheelEvent) {
    const { x, y } = localPoint(event)

    if (!inPlot(x, y) || event.deltaY === 0) {
      return
    }

    const pixels = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY
    const next = zoomWindow(
      view,
      domain,
      xScale.invert(x),
      // One mouse wheel notch zooms about 10%; trackpads send many small
      // deltas and zoom smoothly.
      Math.exp(Math.max(-0.1, Math.min(0.1, pixels * 0.001))),
      minSpan
    )

    // Fully zoomed out, scrolling further lets the page scroll instead.
    if (next.start !== view.start || next.end !== view.end) {
      event.preventDefault()
      setView(next)
      inspectAt(x, y)
    }
  }

  function moveInspection(step: number | "first" | "last") {
    const points = props.model.points
    const count = points.length

    if (count === 0) return

    let index: number

    if (step === "first") {
      index = 0
    } else if (step === "last") {
      index = count - 1
    } else if (inspected < 0) {
      const selectedIndex = selectedPoint ? points.indexOf(selectedPoint) : -1
      const visibleLast = Math.min(visible.to, count) - 1
      index = selectedIndex >= 0 ? selectedIndex : Math.max(visibleLast, 0)
    } else {
      index = Math.min(Math.max(inspected + step, 0), count - 1)
    }

    const point = points[index]

    if (point.x < view.start || point.x > view.end) {
      const span = view.end - view.start
      setView(
        clampWindow(
          { start: point.x - span / 2, end: point.x + span / 2 },
          domain,
          minSpan
        )
      )
    }

    keyboardInspect = true
    inspect(index, null)
  }

  function zoomBy(factor: number) {
    const point = inspectedPoint()
    const center = point?.x ?? (view.start + view.end) / 2
    setView(zoomWindow(view, domain, center, factor, minSpan))
  }

  function selectInspected() {
    const point = inspectedPoint()

    if (point) {
      props.onSelectDay(point.date)
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    const handlers: Record<string, () => void> = {
      ArrowLeft: () => moveInspection(event.shiftKey ? -7 : -1),
      ArrowRight: () => moveInspection(event.shiftKey ? 7 : 1),
      Home: () => moveInspection("first"),
      End: () => moveInspection("last"),
      Enter: selectInspected,
      " ": selectInspected,
      "+": () => zoomBy(0.7),
      "=": () => zoomBy(0.7),
      "-": () => zoomBy(1 / 0.7),
      _: () => zoomBy(1 / 0.7),
      "0": () => setView({ ...domain }),
      Escape: () => clearInspection()
    }
    const handler = handlers[event.key]

    if (handler && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault()
      handler()
    }
  }

  function handleSliderPointerDown(
    event: PointerEvent,
    kind: "start" | "end" | "move"
  ) {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return
    }

    event.stopPropagation()
    ;(event.currentTarget as Element).setPointerCapture(event.pointerId)
    drag = {
      kind,
      pointerId: event.pointerId,
      originX: localPoint(event).x,
      origin: view
    }
    sliderActive = true
  }

  function handleSliderPointerMove(event: PointerEvent) {
    if (!drag || drag.kind === "pan" || drag.pointerId !== event.pointerId) {
      return
    }

    const { x } = localPoint(event)

    // Both drags apply the pointer's travel to the window as it was when the
    // drag started, so a handle grabbed off-center keeps its offset.
    const delta = sliderScale.invert(x) - sliderScale.invert(drag.originX)

    if (drag.kind === "move") {
      setView(panWindow(drag.origin, domain, delta, minSpan))
    } else {
      setView(dragWindowEdge(drag.origin, domain, drag.kind, delta, minSpan))
    }
  }

  function handleSliderPointerUp(event: PointerEvent) {
    if (drag && drag.kind !== "pan" && drag.pointerId === event.pointerId) {
      drag = null
    }
  }

  function handleHandleKeydown(event: KeyboardEvent, edge: "start" | "end") {
    const steps: Record<string, number> = {
      ArrowLeft: -dayMs,
      ArrowDown: -dayMs,
      ArrowRight: dayMs,
      ArrowUp: dayMs,
      PageDown: -30 * dayMs,
      PageUp: 30 * dayMs
    }
    const current = edge === "start" ? view.start : view.end
    let target: number | null = null

    if (event.key in steps) {
      target = current + steps[event.key] * (event.shiftKey ? 7 : 1)
    } else if (event.key === "Home") {
      target = domain.start
    } else if (event.key === "End") {
      target = domain.end
    }

    if (target !== null) {
      event.preventDefault()
      setView(resizeWindowEdge(view, domain, edge, target, minSpan))
    }
  }

  function describe(point: ChartPoint) {
    return describeChartDay(point, [
      { metric: props.model.metric, value: point.y }
    ])
  }

  function sliderHandle(
    edge: "start" | "end",
    px: number,
    hitStart: number,
    sliderTop: number
  ) {
    const value = edge === "start" ? view.start : view.end

    return h(
      "g",
      {
        key: edge,
        class: "chart-slider-handle",
        role: "slider",
        tabindex: "0",
        "aria-label":
          edge === "start" ? "Zoom window start" : "Zoom window end",
        "aria-valuemin": domain.start,
        "aria-valuemax": domain.end,
        "aria-valuenow": value,
        "aria-valuetext": formatChartTime(value),
        on: {
          pointerdown: (event) => handleSliderPointerDown(event, edge),
          keydown: (event) => handleHandleKeydown(event, edge),
          focus: () => (sliderActive = true),
          blur: () => (sliderActive = false)
        }
      },
      h("rect", {
        x: hitStart,
        y: sliderTop - 4,
        width: "16",
        height: sliderHeight + 8,
        fill: "transparent"
      }),
      h("rect", {
        class: "chart-handle-bar",
        x: px - 2.5,
        y: sliderTop - 1,
        width: "5",
        height: sliderHeight + 2,
        rx: "2",
        fill: chartColors.other
      })
    )
  }

  // Equivalent large targets stay separate even when the overview window
  // is only a few pixels wide. The original drag targets keep their offset.
  function windowControls() {
    return h("div", { class: "chart-window-controls", role: "group", "aria-label": "Adjust zoom window" },
      (["start", "move", "end"] as const).map((kind) => {
        const label = kind === "move" ? "Move window" : `Zoom ${kind}`
        const value = kind === "start" ? view.start : view.end
        return h("div", { class: "chart-window-control", role: "group", "aria-label": label },
          h("span", null, kind === "move" ? label : `${label}: ${formatChartTime(value)}`),
          ([-1, 1] as const).map((direction) => {
            const next = kind === "move"
              ? panWindow(view, domain, direction * dayMs, minSpan)
              : resizeWindowEdge(view, domain, kind, value + direction * dayMs, minSpan)
            const directionLabel = direction === -1 ? "Earlier" : "Later"
            return h("button", {
              type: "button",
              disabled: next.start === view.start && next.end === view.end,
              "aria-label": `${label} ${directionLabel.toLowerCase()} by one day`,
              on: { click: () => setView(next) }
            }, directionLabel)
          })
        )
      })
    )
  }

  function render(): Child {
    const { model, selectedDate } = props
    const height = props.height ?? 340

    domain = getDomain(model)
    syncDomain(domain)
    clearOnModelChange(model)

    plot = getPlot(width, height)
    plotWidth = plot.right - plot.left
    xScale = getXScale(view, plot)
    yScale = getYScale(model, plot)

    const sliderTop = height - sliderBottom - sliderHeight

    sliderScale = getSliderScale(domain, plot)

    const sliderY = getSliderY(model, sliderTop)

    xs = getXs(model)
    // Markers draw unclipped so days on the window edge stay whole, so
    // only days inside the window get one.
    visible = sortedRange(xs, view.start, view.end)

    const visiblePoints = model.points.slice(visible.from, visible.to)
    const showMarkers = visiblePoints.length * minMarkerSpacing <= plotWidth
    const taggedPoints = visiblePoints.filter((point) => point.matches)

    selectedPoint =
      model.points.find((point) => point.date === selectedDate) ?? null

    const selectedInView =
      selectedPoint !== null &&
      selectedPoint.x >= view.start &&
      selectedPoint.x <= view.end
    const current = inspectedPoint()

    // The tooltip sits at the inspected day's current position: beside the
    // pointer's height for mouse and touch, at the point itself for keys.
    const anchor = timelineTooltipAnchor(
      current,
      xScale,
      yScale,
      keyboardInspect,
      pointerY
    )

    const paths = getPaths(model, xScale, yScale)
    const shadow = getShadow(model, sliderScale, sliderY, sliderTop)
    const xTicks = timeTicks(view.start, view.end, plotWidth / 64)
      .map((tick) => ({
        px: xScale(tick.value),
        label: tick.label,
        major: tick.major
      }))
      // A label centered on a tick at the very edge would be cut off.
      .filter((tick) => {
        const half = textWidth(tick.label) / 2
        return tick.px - half >= 0 && tick.px + half <= width
      })
    const yTicks = valueTicks(model.bounds).map((value) => ({
      py: yScale(value),
      label: formatAxisValue(value, model.metric)
    }))
    const zoomed = !isFullWindow(view, domain)
    const tooltip = current
      ? tooltipContent(current, [{ metric: model.metric, value: current.y }])
      : null
    const handleStart = sliderScale(view.start)
    const handleEnd = sliderScale(view.end)
    const sliderRegions = sliderHitRegions(handleStart, handleEnd, 8, 10)
    const startLabel = formatChartTime(view.start)
    const endLabel = formatChartTime(view.end)
    // Handle labels sit outside the window when they fit in the chart, and
    // flip inside near an edge instead of running off it.
    const startLabelOutside = handleStart - 7 - textWidth(startLabel) >= 0
    const endLabelOutside = handleEnd + 7 + textWidth(endLabel) <= width
    const marker = (point: ChartPoint, attributes: Record<string, unknown>) =>
      h("circle", {
        cx: xScale(point.x),
        cy: yScale(point.y),
        stroke: chartColors.halo,
        "stroke-width": "2",
        ...attributes
      })

    if (!(tooltip && anchor)) {
      tooltipView.reset()
    }

    return [
      width > 0 &&
        h(
          "svg",
          {
            class: "chart-svg chart-timeline-svg",
            width,
            height,
            role: "group",
            "aria-label": getSummary(model),
            ref: (node) => (svg = node as unknown as SVGSVGElement | null),
            on: { wheel: handleWheel }
          },
          h(
            "defs",
            null,
            h(
              "clipPath",
              { id: clipId },
              h("rect", {
                x: plot.left,
                y: plot.top - 10,
                width: plotWidth,
                height: plot.bottom - plot.top + 20
              })
            )
          ),
          chartFrame({ plot, xTicks, yTicks, yName: model.axisLabel }),
          h(
            "g",
            { "clip-path": `url(#${clipId})` },
            current &&
              h("line", {
                x1: xScale(current.x),
                x2: xScale(current.x),
                y1: plot.top,
                y2: plot.bottom,
                stroke: chartColors.other,
                "stroke-dasharray": "4 4"
              }),
            h("path", {
              d: paths.raw,
              fill: "none",
              stroke: chartColors.text,
              "stroke-width": "2",
              "stroke-opacity": "0.55",
              "stroke-linejoin": "round"
            }),
            h("path", {
              d: paths.average,
              fill: "none",
              stroke: chartColors.trend,
              "stroke-width": "2.5",
              "stroke-linejoin": "round",
              "stroke-linecap": "round"
            })
          ),
          h(
            "g",
            { "aria-hidden": "true" },
            showMarkers &&
              visiblePoints.map((point) =>
                marker(point, {
                  r: "3",
                  fill: "var(--raised)",
                  stroke: chartColors.other
                })
              ),
            taggedPoints.map((point) =>
              marker(point, { r: "5.5", fill: chartColors.match })
            ),
            current &&
              !current.matches &&
              marker(current, {
                r: "4.8",
                fill: "var(--raised)",
                stroke: chartColors.other
              }),
            selectedPoint &&
              selectedInView &&
              marker(selectedPoint, { r: "7.5", fill: chartColors.selected }),
            current?.matches &&
              current !== selectedPoint &&
              marker(current, { r: "8", fill: chartColors.match })
          ),
          h("rect", {
            class: [
              "chart-timeline-hit",
              {
                "chart-panning": drag?.kind === "pan" && drag.moved,
                "chart-zoomed": zoomed
              }
            ],
            x: plot.left,
            y: plot.top,
            width: plotWidth,
            height: plot.bottom - plot.top,
            role: "slider",
            tabindex: "0",
            "aria-label": `Inspect ${model.metric.label} by day. Enter selects, plus and minus zoom, 0 resets the zoom.`,
            "aria-valuemin": 0,
            "aria-valuemax": Math.max(model.points.length - 1, 0),
            "aria-valuenow": Math.max(inspected, 0),
            "aria-valuetext": current ? describe(current) : "No day inspected",
            on: {
              pointerdown: handlePlotPointerDown,
              pointermove: handlePlotPointerMove,
              pointerup: (event) => endPlotPointer(event, false),
              pointercancel: (event) => endPlotPointer(event, true),
              pointerleave: handlePlotPointerLeave,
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
              width: plotWidth + 6,
              height: plot.bottom - plot.top + 6,
              rx: "4"
            }),
          h(
            "g",
            {
              class: "chart-slider",
              role: "group",
              "aria-label": "Zoom window",
              on: {
                pointerenter: () => (sliderActive = true),
                pointerleave: () =>
                  (sliderActive = drag !== null && drag.kind !== "pan"),
                pointermove: handleSliderPointerMove,
                pointerup: handleSliderPointerUp,
                pointercancel: handleSliderPointerUp
              }
            },
            h("rect", {
              x: plot.left,
              y: sliderTop,
              width: plotWidth,
              height: sliderHeight,
              rx: "3",
              fill: "none",
              stroke: chartColors.axis
            }),
            h("path", {
              d: shadow.area,
              fill: chartColors.axis,
              "fill-opacity": "0.45"
            }),
            h("path", {
              d: shadow.path,
              fill: "none",
              stroke: chartColors.other,
              "stroke-width": "1",
              "stroke-opacity": "0.7"
            }),
            h("rect", {
              class: "chart-slider-filler",
              x: handleStart,
              y: sliderTop,
              width: Math.max(handleEnd - handleStart, 1),
              height: sliderHeight,
              fill: chartColors.other,
              "fill-opacity": "0.2"
            }),
            h("rect", {
              class: "chart-slider-move",
              x: sliderRegions.move[0],
              y: sliderTop,
              width: sliderRegions.move[1] - sliderRegions.move[0],
              height: sliderHeight,
              fill: "transparent",
              on: {
                pointerdown: (event) => handleSliderPointerDown(event, "move")
              }
            }),
            [
              sliderHandle(
                "start",
                handleStart,
                sliderRegions.start[0],
                sliderTop
              ),
              sliderHandle("end", handleEnd, sliderRegions.end[0], sliderTop)
            ],
            (sliderActive || (drag !== null && drag.kind !== "pan")) && [
              h(
                "text",
                {
                  class: "chart-slider-label",
                  x: startLabelOutside ? handleStart - 7 : handleStart + 7,
                  y: sliderTop + sliderHeight / 2,
                  "text-anchor": startLabelOutside ? "end" : "start",
                  "dominant-baseline": "central"
                },
                startLabel
              ),
              h(
                "text",
                {
                  class: "chart-slider-label",
                  x: endLabelOutside ? handleEnd + 7 : handleEnd - 7,
                  y: sliderTop + sliderHeight / 2,
                  "text-anchor": endLabelOutside ? "start" : "end",
                  "dominant-baseline": "central"
                },
                endLabel
              )
            ]
          )
        ),
      width > 0 && windowControls(),
      tooltip &&
        anchor &&
        tooltipView.render({
          content: tooltip,
          anchor,
          bounds: { width, height },
          borderColor: "var(--line-strong)"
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
