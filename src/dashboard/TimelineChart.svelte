<script lang="ts">
  // Metric over time with the 30-day average, tagged and selected days,
  // an axis tooltip, and a zoom window driven by the wheel, drag, pinch,
  // the slider below the plot, or the keyboard.
  import { createEventDispatcher } from "svelte"
  import ChartFrame from "./ChartFrame.svelte"
  import ChartTooltip from "./ChartTooltip.svelte"
  import { observeWidth } from "./chartResize"
  import {
    clampWindow,
    isFullWindow,
    linearScale,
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
    zoomWindow,
    type ZoomWindow
  } from "./chartScale"
  import {
    chartColors,
    describeChartDay,
    formatChartTime,
    timelineSummary,
    tooltipContent,
    type ChartPoint,
    type TimelineModel
  } from "./exploreChartData"
  import { formatAxisValue } from "./exploreCharts"
  import { createTouchZoom } from "./touchZoom"

  export let model: TimelineModel
  export let selectedDate = ""
  export let height = 340

  const dispatch = createEventDispatcher<{ selectDay: string; hover: string }>()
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

  let width = 0
  let svg: SVGSVGElement
  let view: ZoomWindow = { start: 0, end: 0 }
  let domainKey = ""
  let inspected = -1
  // Pointer inspections remember only the pointer's height; the tooltip's
  // horizontal position always follows the inspected day, so it stays
  // right after a pan, zoom, or resize.
  let pointerY: number | null = null
  let keyboardInspect = false
  let sliderActive = false
  let plotFocused = false

  type Drag =
    | { kind: "pan"; pointerId: number; originX: number; origin: ZoomWindow; moved: boolean }
    | { kind: "start" | "end" | "move"; pointerId: number; originX: number; origin: ZoomWindow }
  let drag: Drag | null = null
  const touchZoom = createTouchZoom()

  // A single day (or none) still needs a visible span to draw into.
  $: domain =
    model.domain.end - model.domain.start >= 2 * dayMs
      ? model.domain
      : {
          start: model.domain.start - dayMs,
          end: model.domain.end + dayMs
        }
  // Keep the zoom while only tags or the selection change; a new metric
  // with a different date span starts fully zoomed out.
  $: syncDomain(domain)
  // Points belong to the model, so an inspected index from an older model
  // would point at the wrong day. Assigning inspected here (not inside a
  // helper) lets Svelte order this before everything derived from it.
  $: inspected = inspectionAfterModelChange(model)

  function inspectionAfterModelChange(_next: TimelineModel) {
    if (inspected !== -1) {
      pointerY = null
      dispatch("hover", "")
    }

    return -1
  }

  function syncDomain(next: ZoomWindow) {
    const key = `${next.start}:${next.end}`

    if (key !== domainKey) {
      domainKey = key
      view = { ...next }
      // A gesture still in progress holds the old window; letting its next
      // move apply would undo this reset.
      drag = null
      touchZoom.cancel()
    }
  }

  $: plot = {
    left: grid.left,
    top: grid.top,
    right: Math.max(grid.left + 1, width - grid.right),
    bottom: height - grid.bottom
  }
  $: plotWidth = plot.right - plot.left
  $: xScale = linearScale([view.start, view.end], [plot.left, plot.right])
  $: yScale = linearScale([model.bounds.min, model.bounds.max], [plot.bottom, plot.top])
  $: sliderTop = height - sliderBottom - sliderHeight
  $: sliderScale = linearScale([domain.start, domain.end], [plot.left, plot.right])
  $: sliderY = linearScale(
    [model.bounds.min, model.bounds.max],
    [sliderTop + sliderHeight - 1, sliderTop + 1]
  )

  $: xs = model.points.map((point) => point.x)
  // Markers draw unclipped so days on the window edge stay whole, so only
  // days inside the window get one.
  $: visible = sortedRange(xs, view.start, view.end)
  $: visiblePoints = model.points.slice(visible.from, visible.to)
  $: showMarkers = visiblePoints.length * minMarkerSpacing <= plotWidth
  $: taggedPoints = visiblePoints.filter((point) => point.matches)
  $: selectedPoint = model.points.find((point) => point.date === selectedDate) ?? null
  $: selectedInView =
    selectedPoint !== null && selectedPoint.x >= view.start && selectedPoint.x <= view.end
  $: inspectedPoint = inspected >= 0 ? model.points[inspected] ?? null : null

  $: rawPath = segmentsPath(model.segments, xScale, yScale)
  $: averagePath = segmentsPath(model.averageSegments, xScale, yScale)
  $: shadowPath = segmentsPath(model.segments, sliderScale, sliderY)
  $: shadowArea = segmentsAreaPath(
    model.segments,
    sliderScale,
    sliderY,
    sliderTop + sliderHeight
  )
  $: xTicks = timeTicks(view.start, view.end, plotWidth / 64)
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
  $: yTicks = valueTicks(model.bounds).map((value) => ({
    py: yScale(value),
    label: formatAxisValue(value, model.metric)
  }))
  $: summary = timelineSummary(model)
  $: zoomed = !isFullWindow(view, domain)
  $: clipId = `timeline-clip-${Math.round(Math.random() * 1e9)}`

  function clearInspection() {
    if (inspected !== -1) {
      inspected = -1
      pointerY = null
      dispatch("hover", "")
    }
  }

  function inspect(index: number, atY: number | null) {
    const point = model.points[index]

    if (!point) {
      clearInspection()
      return
    }

    pointerY = atY

    if (index !== inspected) {
      inspected = index
      dispatch("hover", point.date)
    }
  }

  function localPoint(event: PointerEvent | WheelEvent) {
    const rect = svg.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  // Pixel to time against the current window. Handlers call this right
  // after changing the window, before the reactive xScale catches up.
  function timeAt(x: number) {
    return linearScale([view.start, view.end], [plot.left, plot.right]).invert(x)
  }

  function inspectAt(x: number, y: number) {
    const index = nearestSortedIndex(xs, timeAt(x))
    const point = model.points[index]

    if (point && point.x >= view.start && point.x <= view.end) {
      inspect(index, y)
    } else {
      clearInspection()
    }
  }

  function inPlot(x: number, y: number) {
    return x >= plot.left && x <= plot.right && y >= plot.top && y <= plot.bottom
  }

  function setView(next: ZoomWindow) {
    view = next

    if (inspectedPoint && (inspectedPoint.x < view.start || inspectedPoint.x > view.end)) {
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

    if (event.pointerType === "touch" && touchZoom.down(event.pointerId, x, view, timeAt)) {
      drag = null
      return
    }

    drag = { kind: "pan", pointerId: event.pointerId, originX: x, origin: view, moved: false }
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
        setView(panWindow(drag.origin, domain, (-dx * span) / plotWidth, minSpan))
      }
    }

    if (inPlot(x, y) || drag) {
      inspectAt(Math.min(Math.max(x, plot.left), plot.right), y)
    } else {
      clearInspection()
    }
  }

  function endPlotPointer(event: PointerEvent, cancelled: boolean) {
    if (event.pointerType === "touch" && touchZoom.up(event.pointerId, view, timeAt)) {
      drag = null
      return
    }

    if (drag?.kind === "pan" && drag.pointerId === event.pointerId) {
      if (!cancelled && !drag.moved && inspectedPoint) {
        dispatch("selectDay", inspectedPoint.date)
      }

      drag = null
    }
  }

  // A tapped tooltip stays up until the next tap lands somewhere else.
  function handleWindowPointerDown(event: PointerEvent) {
    if (event.pointerType === "touch" && !svg?.contains(event.target as Node)) {
      clearInspection()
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
      // One mouse wheel notch zooms about 10%, the same step as before;
      // trackpads send many small deltas and zoom smoothly.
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
    const count = model.points.length

    if (count === 0) return

    let index: number

    if (step === "first") {
      index = 0
    } else if (step === "last") {
      index = count - 1
    } else if (inspected < 0) {
      const selectedIndex = selectedPoint ? model.points.indexOf(selectedPoint) : -1
      const visibleLast = Math.min(visible.to, count) - 1
      index = selectedIndex >= 0 ? selectedIndex : Math.max(visibleLast, 0)
    } else {
      index = Math.min(Math.max(inspected + step, 0), count - 1)
    }

    const point = model.points[index]

    if (point.x < view.start || point.x > view.end) {
      const span = view.end - view.start
      setView(clampWindow({ start: point.x - span / 2, end: point.x + span / 2 }, domain, minSpan))
    }

    keyboardInspect = true
    inspect(index, null)
  }

  function zoomBy(factor: number) {
    const center = inspectedPoint?.x ?? (view.start + view.end) / 2
    setView(zoomWindow(view, domain, center, factor, minSpan))
  }

  function handleKeydown(event: KeyboardEvent) {
    const handlers: Record<string, () => void> = {
      ArrowLeft: () => moveInspection(event.shiftKey ? -7 : -1),
      ArrowRight: () => moveInspection(event.shiftKey ? 7 : 1),
      Home: () => moveInspection("first"),
      End: () => moveInspection("last"),
      Enter: () => inspectedPoint && dispatch("selectDay", inspectedPoint.date),
      " ": () => inspectedPoint && dispatch("selectDay", inspectedPoint.date),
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

  // The tooltip sits at the inspected day's current position: beside the
  // pointer's height for mouse and touch, at the point itself for keys.
  $: anchor = inspectedPoint
    ? {
        x: xScale(inspectedPoint.x),
        y: keyboardInspect || pointerY === null ? yScale(inspectedPoint.y) : pointerY
      }
    : null

  function handleSliderPointerDown(event: PointerEvent, kind: "start" | "end" | "move") {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return
    }

    event.stopPropagation()
    ;(event.currentTarget as Element).setPointerCapture(event.pointerId)
    drag = { kind, pointerId: event.pointerId, originX: localPoint(event).x, origin: view }
    sliderActive = true
  }

  function handleSliderPointerMove(event: PointerEvent) {
    if (!drag || drag.kind === "pan" || drag.pointerId !== event.pointerId) {
      return
    }

    const { x } = localPoint(event)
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

  function isFocusVisible(event: FocusEvent) {
    return (event.currentTarget as Element).matches(":focus-visible")
  }

  // Rough 12px label width; exact text metrics would need a DOM read per
  // frame and a few pixels of slack is all the layout needs.
  function textWidth(label: string) {
    return label.length * 7.2
  }

  function describe(point: ChartPoint) {
    return describeChartDay(point, [{ metric: model.metric, value: point.y }])
  }

  $: tooltip = inspectedPoint
    ? tooltipContent(inspectedPoint, [{ metric: model.metric, value: inspectedPoint.y }])
    : null
  $: handleStart = sliderScale(view.start)
  $: handleEnd = sliderScale(view.end)
  $: sliderRegions = sliderHitRegions(handleStart, handleEnd, 8, 10)
  $: startLabel = formatChartTime(view.start)
  $: endLabel = formatChartTime(view.end)
  // Handle labels sit outside the window when they fit in the chart, and
  // flip inside near an edge instead of running off it.
  $: startLabelOutside = handleStart - 7 - textWidth(startLabel) >= 0
  $: endLabelOutside = handleEnd + 7 + textWidth(endLabel) <= width
</script>

<svelte:window on:pointerdown={handleWindowPointerDown} />

<div
  class="chart-box"
  style={`height: ${height}px`}
  use:observeWidth={(next) => (width = next)}
>
  {#if width > 0}
    <svg
      bind:this={svg}
      {width}
      {height}
      role="group"
      aria-label={summary}
      on:wheel|nonpassive={handleWheel}
    >
      <defs>
        <clipPath id={clipId}>
          <rect
            x={plot.left}
            y={plot.top - 10}
            width={plotWidth}
            height={plot.bottom - plot.top + 20}
          />
        </clipPath>
      </defs>

      <ChartFrame
        {plot}
        {xTicks}
        {yTicks}
        yName={model.axisLabel}
      />

      <g clip-path={`url(#${clipId})`}>
        {#if inspectedPoint}
          <line
            x1={xScale(inspectedPoint.x)}
            x2={xScale(inspectedPoint.x)}
            y1={plot.top}
            y2={plot.bottom}
            stroke="#b9bec9"
            stroke-dasharray="4 4"
          />
        {/if}
        <path
          d={rawPath}
          fill="none"
          stroke={chartColors.text}
          stroke-width="2"
          stroke-opacity="0.55"
          stroke-linejoin="round"
        />
        <path
          d={averagePath}
          fill="none"
          stroke={chartColors.trend}
          stroke-width="2.5"
          stroke-linejoin="round"
          stroke-linecap="round"
        />
      </g>

      <g aria-hidden="true">
        {#if showMarkers}
          {#each visiblePoints as point}
            <circle
              cx={xScale(point.x)}
              cy={yScale(point.y)}
              r="3"
              fill="#ffffff"
              stroke={chartColors.other}
              stroke-width="2"
            />
          {/each}
        {/if}
        {#each taggedPoints as point}
          <circle
            cx={xScale(point.x)}
            cy={yScale(point.y)}
            r="5.5"
            fill={chartColors.match}
            stroke={chartColors.halo}
            stroke-width="2"
          />
        {/each}
        {#if inspectedPoint && !inspectedPoint.matches}
          <circle
            cx={xScale(inspectedPoint.x)}
            cy={yScale(inspectedPoint.y)}
            r="4.8"
            fill="#ffffff"
            stroke={chartColors.other}
            stroke-width="2"
          />
        {/if}
        {#if selectedPoint && selectedInView}
          <circle
            cx={xScale(selectedPoint.x)}
            cy={yScale(selectedPoint.y)}
            r="7.5"
            fill={chartColors.selected}
            stroke={chartColors.halo}
            stroke-width="2"
          />
        {/if}
        {#if inspectedPoint?.matches && inspectedPoint !== selectedPoint}
          <circle
            cx={xScale(inspectedPoint.x)}
            cy={yScale(inspectedPoint.y)}
            r="8"
            fill={chartColors.match}
            stroke={chartColors.halo}
            stroke-width="2"
          />
        {/if}
      </g>

      <rect
        class="plot-hit"
        class:panning={drag?.kind === "pan" && drag.moved}
        class:zoomed
        x={plot.left}
        y={plot.top}
        width={plotWidth}
        height={plot.bottom - plot.top}
        role="slider"
        tabindex="0"
        aria-label={`Inspect ${model.metric.label} by day. Enter selects, plus and minus zoom, 0 resets the zoom.`}
        aria-valuemin={0}
        aria-valuemax={Math.max(model.points.length - 1, 0)}
        aria-valuenow={Math.max(inspected, 0)}
        aria-valuetext={inspectedPoint ? describe(inspectedPoint) : "No day inspected"}
        on:pointerdown={handlePlotPointerDown}
        on:pointermove={handlePlotPointerMove}
        on:pointerup={(event) => endPlotPointer(event, false)}
        on:pointercancel={(event) => endPlotPointer(event, true)}
        on:pointerleave={handlePlotPointerLeave}
        on:keydown={handleKeydown}
        on:focus={(event) => (plotFocused = isFocusVisible(event))}
        on:blur={() => {
          plotFocused = false
          if (keyboardInspect) clearInspection()
        }}
      />
      {#if plotFocused}
        <rect
          class="focus-ring"
          x={plot.left - 3}
          y={plot.top - 3}
          width={plotWidth + 6}
          height={plot.bottom - plot.top + 6}
          rx="4"
        />
      {/if}

      <g
        class="slider"
        role="group"
        aria-label="Zoom window"
        on:pointerenter={() => (sliderActive = true)}
        on:pointerleave={() => (sliderActive = drag !== null && drag.kind !== "pan")}
        on:pointermove={handleSliderPointerMove}
        on:pointerup={handleSliderPointerUp}
        on:pointercancel={handleSliderPointerUp}
      >
        <rect
          x={plot.left}
          y={sliderTop}
          width={plotWidth}
          height={sliderHeight}
          rx="3"
          fill="none"
          stroke={chartColors.axis}
        />
        <path d={shadowArea} fill={chartColors.axis} fill-opacity="0.45" />
        <path d={shadowPath} fill="none" stroke={chartColors.other} stroke-width="1" stroke-opacity="0.7" />
        <rect
          class="slider-filler"
          x={handleStart}
          y={sliderTop}
          width={Math.max(handleEnd - handleStart, 1)}
          height={sliderHeight}
          fill="rgba(156, 166, 154, 0.2)"
        />
        <rect
          class="slider-move"
          x={sliderRegions.move[0]}
          y={sliderTop}
          width={sliderRegions.move[1] - sliderRegions.move[0]}
          height={sliderHeight}
          fill="transparent"
          on:pointerdown={(event) => handleSliderPointerDown(event, "move")}
        />
        {#each [{ edge: "start", px: handleStart }, { edge: "end", px: handleEnd }] as handle (handle.edge)}
          <g
            class="slider-handle"
            role="slider"
            tabindex="0"
            aria-label={handle.edge === "start" ? "Zoom window start" : "Zoom window end"}
            aria-valuemin={domain.start}
            aria-valuemax={domain.end}
            aria-valuenow={handle.edge === "start" ? view.start : view.end}
            aria-valuetext={formatChartTime(handle.edge === "start" ? view.start : view.end)}
            on:pointerdown={(event) =>
              handleSliderPointerDown(event, handle.edge === "start" ? "start" : "end")}
            on:keydown={(event) =>
              handleHandleKeydown(event, handle.edge === "start" ? "start" : "end")}
            on:focus={() => (sliderActive = true)}
            on:blur={() => (sliderActive = false)}
          >
            <rect
              x={sliderRegions[handle.edge === "start" ? "start" : "end"][0]}
              y={sliderTop - 4}
              width="16"
              height={sliderHeight + 8}
              fill="transparent"
            />
            <rect
              class="handle-bar"
              x={handle.px - 2.5}
              y={sliderTop - 1}
              width="5"
              height={sliderHeight + 2}
              rx="2"
              fill={chartColors.other}
            />
          </g>
        {/each}
        {#if sliderActive || drag?.kind === "start" || drag?.kind === "end" || drag?.kind === "move"}
          <text
            class="slider-label"
            x={startLabelOutside ? handleStart - 7 : handleStart + 7}
            y={sliderTop + sliderHeight / 2}
            text-anchor={startLabelOutside ? "end" : "start"}
            dominant-baseline="central">{startLabel}</text
          >
          <text
            class="slider-label"
            x={endLabelOutside ? handleEnd + 7 : handleEnd - 7}
            y={sliderTop + sliderHeight / 2}
            text-anchor={endLabelOutside ? "start" : "end"}
            dominant-baseline="central">{endLabel}</text
          >
        {/if}
      </g>
    </svg>
  {/if}

  {#if tooltip && anchor}
    <ChartTooltip
      content={tooltip}
      {anchor}
      bounds={{ width, height }}
      borderColor="#cccccc"
    />
  {/if}
</div>

<style>
  .chart-box {
    border-top: 1px solid #d8d8cc;
    padding-block: 0.65rem;
    position: relative;
    width: 100%;
  }

  svg {
    display: block;
    font-family: inherit;
    overflow: visible;
    /* Vertical swipes still scroll the page; horizontal drags and pinches
       reach the chart. Set on the svg itself because browsers do not apply
       touch-action to shapes inside it. */
    touch-action: pan-y;
    user-select: none;
    -webkit-user-select: none;
  }

  .focus-ring {
    fill: none;
    pointer-events: none;
    stroke: #9ca69a;
    stroke-width: 2;
  }

  .plot-hit {
    cursor: crosshair;
    outline: none;
    fill: transparent;
  }

  .plot-hit.zoomed {
    cursor: grab;
  }

  .plot-hit.panning {
    cursor: grabbing;
  }

  .slider-filler {
    pointer-events: none;
  }

  .slider-move {
    cursor: move;
  }

  .slider-handle {
    cursor: ew-resize;
    outline: none;
  }

  /* The bars only show where the edges are; the hit rects beside them
     take the pointer, so a narrow window's move target stays reachable. */
  .handle-bar {
    pointer-events: none;
  }

  .slider-handle:focus-visible .handle-bar {
    stroke: #17201b;
    stroke-width: 1.5;
  }

  .slider-label {
    fill: #6f786f;
    font-size: 12px;
    paint-order: stroke;
    pointer-events: none;
    stroke: #fbf7ef;
    stroke-linejoin: round;
    stroke-width: 4px;
  }
</style>
