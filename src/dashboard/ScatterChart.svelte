<script lang="ts">
  // One metric against another per day, with tagged and other days fitted
  // separately. Hover or tap a point for its day, click to select it, or
  // step through points with the arrow keys.
  import { createEventDispatcher } from "svelte"
  import ChartFrame from "./ChartFrame.svelte"
  import ChartTooltip from "./ChartTooltip.svelte"
  import { observeWidth } from "./chartResize"
  import { linearScale, nearestPointIndex, valueTicks } from "./chartScale"
  import {
    chartColors,
    describeChartDay,
    scatterSummary,
    tooltipContent,
    trendLabel,
    type ChartPoint,
    type ScatterModel
  } from "./exploreChartData"
  import { formatAxisValue } from "./exploreCharts"

  export let model: ScatterModel
  export let selectedDate = ""
  export let height = 340

  const dispatch = createEventDispatcher<{ selectDay: string; hover: string }>()
  const trendLineHeight = 17
  // Pointer slack around a marker; touch gets more because fingers are wide.
  const hitRadius = { mouse: 10, touch: 18 }

  let width = 0
  let svg: SVGSVGElement
  let inspected = -1
  let keyboardInspect = false
  let plotFocused = false

  // Leave headroom above the plot for the stacked trend labels so they
  // never overlap data points.
  $: plot = {
    left: 64,
    top: model.trends.length > 0 ? 12 + model.trends.length * trendLineHeight + 10 : 20,
    right: Math.max(65, width - 24),
    bottom: height - 52
  }
  $: xScale = linearScale([model.xBounds.min, model.xBounds.max], [plot.left, plot.right])
  $: yScale = linearScale([model.yBounds.min, model.yBounds.max], [plot.bottom, plot.top])
  $: placed = model.points.map((point) => ({
    point,
    px: xScale(point.x),
    py: yScale(point.y)
  }))
  // Keyboard order runs left to right, then bottom to top.
  $: keyboardOrder = placed
    .map((_, index) => index)
    .sort((a, b) => placed[a].px - placed[b].px || placed[b].py - placed[a].py)
  $: selectedIndex = model.points.findIndex((point) => point.date === selectedDate)
  // Points belong to the model, so an inspected index from an older model
  // would point at the wrong day. Assigning inspected here (not inside a
  // helper) lets Svelte order this before everything derived from it.
  $: inspected = inspectionAfterModelChange(model)
  $: inspectedPlaced = inspected >= 0 ? placed[inspected] ?? null : null
  // The tooltip sits at the inspected point's current position, so it
  // follows the point through a resize.
  $: anchor = inspectedPlaced ? { x: inspectedPlaced.px, y: inspectedPlaced.py } : null

  $: xTicks = valueTicks(model.xBounds).map((value) => ({
    px: xScale(value),
    label: formatAxisValue(value, model.xMetric)
  }))
  $: yTicks = valueTicks(model.yBounds).map((value) => ({
    py: yScale(value),
    label: formatAxisValue(value, model.yMetric)
  }))
  $: summary = scatterSummary(model)
  $: clipId = `scatter-clip-${Math.round(Math.random() * 1e9)}`

  function inspectionAfterModelChange(_next: ScatterModel) {
    if (inspected !== -1) {
      dispatch("hover", "")
    }

    return -1
  }

  function clearInspection() {
    if (inspected !== -1) {
      inspected = -1
      dispatch("hover", "")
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
      dispatch("hover", target.point.date)
    }
  }

  function localPoint(event: PointerEvent) {
    const rect = svg.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  function pointAt(event: PointerEvent) {
    const { x, y } = localPoint(event)
    const radius = event.pointerType === "touch" ? hitRadius.touch : hitRadius.mouse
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

  function handlePointerUp(event: PointerEvent) {
    if (event.pointerType === "mouse" && event.button !== 0) return

    const { index } = pointAt(event)
    keyboardInspect = false

    if (index >= 0) {
      inspect(index)
      dispatch("selectDay", placed[index].point.date)
    } else if (event.pointerType === "touch") {
      clearInspection()
    }
  }

  // A tapped tooltip stays up until the next tap lands somewhere else.
  function handleWindowPointerDown(event: PointerEvent) {
    if (event.pointerType === "touch" && !svg?.contains(event.target as Node)) {
      clearInspection()
    }
  }

  function handlePointerLeave(event: PointerEvent) {
    if (event.pointerType !== "touch") clearInspection()
  }

  function moveInspection(step: number | "first" | "last") {
    const count = keyboardOrder.length

    if (count === 0) return

    const position = keyboardOrder.indexOf(inspected >= 0 ? inspected : selectedIndex)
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

  function handleKeydown(event: KeyboardEvent) {
    const handlers: Record<string, () => void> = {
      ArrowLeft: () => moveInspection(event.shiftKey ? -10 : -1),
      ArrowDown: () => moveInspection(event.shiftKey ? -10 : -1),
      ArrowRight: () => moveInspection(event.shiftKey ? 10 : 1),
      ArrowUp: () => moveInspection(event.shiftKey ? 10 : 1),
      Home: () => moveInspection("first"),
      End: () => moveInspection("last"),
      Enter: () => inspectedPlaced && dispatch("selectDay", inspectedPlaced.point.date),
      " ": () => inspectedPlaced && dispatch("selectDay", inspectedPlaced.point.date),
      Escape: () => clearInspection()
    }
    const handler = handlers[event.key]

    if (handler && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault()
      handler()
    }
  }

  function isFocusVisible(event: FocusEvent) {
    return (event.currentTarget as Element).matches(":focus-visible")
  }

  function describe(point: ChartPoint) {
    return describeChartDay(point, [
      { metric: model.xMetric, value: point.x },
      { metric: model.yMetric, value: point.y }
    ])
  }

  const trendColor = (tone: "match" | "text") =>
    tone === "match" ? chartColors.match : chartColors.text

  $: tooltip = inspectedPlaced
    ? tooltipContent(inspectedPlaced.point, [
        { metric: model.xMetric, value: inspectedPlaced.point.x },
        { metric: model.yMetric, value: inspectedPlaced.point.y }
      ])
    : null
  $: selectedPlaced = selectedIndex >= 0 ? placed[selectedIndex] : null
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
    >
      <defs>
        <clipPath id={clipId}>
          <rect
            x={plot.left}
            y={plot.top}
            width={plot.right - plot.left}
            height={plot.bottom - plot.top}
          />
        </clipPath>
      </defs>

      <ChartFrame
        {plot}
        {xTicks}
        {yTicks}
        xGrid
        xName={model.xAxisLabel}
        yName={model.yAxisLabel}
      />

      {#each model.trends as trend, index}
        <text
          class="trend-label"
          x={width - 30}
          y={6 + index * trendLineHeight}
          text-anchor="end"
          dominant-baseline="hanging"
          fill={trendColor(trend.tone)}>{trendLabel(trend)}</text
        >
      {/each}

      <g clip-path={`url(#${clipId})`}>
        {#each model.trends as trend}
          <line
            x1={xScale(trend.from[0])}
            y1={yScale(trend.from[1])}
            x2={xScale(trend.to[0])}
            y2={yScale(trend.to[1])}
            stroke={trendColor(trend.tone)}
            stroke-width="2"
            stroke-dasharray="8 5"
            stroke-opacity="0.8"
          />
        {/each}
      </g>

      <g aria-hidden="true">
        {#each placed as { point, px, py }}
          {#if point.matches}
            <circle
              cx={px}
              cy={py}
              r="6.5"
              fill={chartColors.match}
              stroke={chartColors.halo}
              stroke-width="2"
            />
          {:else}
            <circle
              cx={px}
              cy={py}
              r="4.5"
              fill={chartColors.other}
              fill-opacity="0.82"
              stroke={chartColors.halo}
              stroke-width="1.5"
            />
          {/if}
        {/each}
        {#if selectedPlaced}
          <circle
            cx={selectedPlaced.px}
            cy={selectedPlaced.py}
            r="8.5"
            fill={chartColors.selected}
            stroke={chartColors.halo}
            stroke-width="2"
          />
        {/if}
        {#if inspectedPlaced && inspectedPlaced !== selectedPlaced}
          <circle
            cx={inspectedPlaced.px}
            cy={inspectedPlaced.py}
            r={inspectedPlaced.point.matches ? 9 : 6.5}
            fill={inspectedPlaced.point.matches ? chartColors.match : chartColors.other}
            stroke={chartColors.halo}
            stroke-width="2"
          />
        {/if}
      </g>
      <rect
        class="plot-hit"
        class:pointing={inspected >= 0 && !keyboardInspect}
        x={plot.left}
        y={plot.top}
        width={plot.right - plot.left}
        height={plot.bottom - plot.top}
        role="slider"
        tabindex="0"
        aria-label={`Inspect days from lowest to highest ${model.xMetric.label}. Enter selects.`}
        aria-valuemin={0}
        aria-valuemax={Math.max(keyboardOrder.length - 1, 0)}
        aria-valuenow={Math.max(keyboardOrder.indexOf(inspected), 0)}
        aria-valuetext={inspectedPlaced ? describe(inspectedPlaced.point) : "No day inspected"}
        on:pointermove={handlePointerMove}
        on:pointerup={handlePointerUp}
        on:pointerleave={handlePointerLeave}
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
          width={plot.right - plot.left + 6}
          height={plot.bottom - plot.top + 6}
          rx="4"
        />
      {/if}
    </svg>
  {/if}

  {#if tooltip && anchor && inspectedPlaced}
    <ChartTooltip
      content={tooltip}
      {anchor}
      bounds={{ width, height }}
      borderColor={inspectedPlaced.point.matches ? chartColors.match : chartColors.other}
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
    user-select: none;
    -webkit-user-select: none;
  }

  .plot-hit {
    fill: transparent;
    outline: none;
  }

  .plot-hit.pointing {
    cursor: pointer;
  }

  .focus-ring {
    fill: none;
    pointer-events: none;
    stroke: #9ca69a;
    stroke-width: 2;
  }

  .trend-label {
    font-size: 12px;
    font-weight: 700;
  }
</style>
