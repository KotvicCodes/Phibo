<script lang="ts">
  // Grid lines, axis lines, tick marks, and labels shared by the Explore
  // charts. Ticks arrive already positioned in pixels, so this component
  // has no scale logic of its own.
  import { chartColors } from "./exploreChartData"

  export let plot: { left: number; top: number; right: number; bottom: number }
  export let xTicks: Array<{ px: number; label: string; major?: boolean }>
  export let yTicks: Array<{ py: number; label: string }>
  export let xName = ""
  export let xNameGap = 30
  export let yName = ""
  export let yNameGap = 38
  export let xGrid = false

  const tickLength = 5
  const labelGap = 8

  // Snap 1px lines to the pixel grid so they render crisp, not blurred.
  const crisp = (value: number) => Math.round(value) + 0.5
</script>

<g class="chart-frame" aria-hidden="true">
  {#each yTicks as tick}
    <line
      x1={plot.left}
      x2={plot.right}
      y1={crisp(tick.py)}
      y2={crisp(tick.py)}
      stroke={chartColors.grid}
    />
  {/each}
  {#if xGrid}
    {#each xTicks as tick}
      <line
        x1={crisp(tick.px)}
        x2={crisp(tick.px)}
        y1={plot.top}
        y2={plot.bottom}
        stroke={chartColors.grid}
      />
    {/each}
  {/if}

  <line
    x1={plot.left}
    x2={plot.left}
    y1={plot.top}
    y2={plot.bottom}
    stroke={chartColors.axis}
    stroke-width="2"
  />
  <line
    x1={plot.left}
    x2={plot.right}
    y1={plot.bottom}
    y2={plot.bottom}
    stroke={chartColors.axis}
    stroke-width="2"
  />

  {#each yTicks as tick}
    <line
      x1={plot.left - tickLength}
      x2={plot.left}
      y1={crisp(tick.py)}
      y2={crisp(tick.py)}
      stroke={chartColors.axis}
    />
    <text
      x={plot.left - labelGap}
      y={tick.py}
      text-anchor="end"
      dominant-baseline="central">{tick.label}</text
    >
  {/each}
  {#each xTicks as tick}
    <line
      x1={crisp(tick.px)}
      x2={crisp(tick.px)}
      y1={plot.bottom}
      y2={plot.bottom + tickLength}
      stroke={chartColors.axis}
    />
    <text
      x={tick.px}
      y={plot.bottom + labelGap}
      text-anchor="middle"
      dominant-baseline="hanging"
      font-weight={tick.major ? 700 : 400}>{tick.label}</text
    >
  {/each}

  {#if yName}
    <text
      class="axis-name"
      transform={`translate(${plot.left - yNameGap} ${(plot.top + plot.bottom) / 2}) rotate(-90)`}
      text-anchor="middle"
      dominant-baseline="text-after-edge">{yName}</text
    >
  {/if}
  {#if xName}
    <text
      class="axis-name"
      x={(plot.left + plot.right) / 2}
      y={plot.bottom + xNameGap}
      text-anchor="middle"
      dominant-baseline="hanging">{xName}</text
    >
  {/if}
</g>

<style>
  text {
    fill: #6f786f;
    font-size: 12px;
  }

  .axis-name {
    font-weight: 700;
  }
</style>
