<script lang="ts">
  // Day details for the inspected chart point. Positioned next to the
  // anchor and kept inside the chart box, flipping sides near an edge.
  import { afterUpdate } from "svelte"
  import type { ChartTooltipContent } from "./exploreChartData"

  export let content: ChartTooltipContent
  export let anchor: { x: number; y: number }
  export let bounds: { width: number; height: number }
  export let borderColor = "#ffffff"

  const offset = 16
  let tooltip: HTMLDivElement
  let size = { width: 0, height: 0 }

  // Measure once the new content is in the DOM; reading it in a reactive
  // statement would get the previous day's size. Only a real change is
  // assigned, so this cannot keep re-rendering itself.
  afterUpdate(() => {
    if (!tooltip) return

    const width = tooltip.offsetWidth
    const height = tooltip.offsetHeight

    if (width !== size.width || height !== size.height) {
      size = { width, height }
    }
  })
  $: left =
    anchor.x + offset + size.width <= bounds.width
      ? anchor.x + offset
      : Math.max(0, anchor.x - offset - size.width)
  $: top = Math.min(
    Math.max(0, anchor.y + offset + size.height <= bounds.height
      ? anchor.y + offset
      : anchor.y - offset - size.height),
    Math.max(0, bounds.height - size.height)
  )
</script>

<div
  class="chart-tooltip"
  bind:this={tooltip}
  style={`transform: translate(${left}px, ${top}px); border-color: ${borderColor}`}
  aria-hidden="true"
>
  <strong>{content.date}</strong>
  {#each content.rows as row}
    <div>{row.label}: <strong>{row.value}</strong></div>
  {/each}
  <div class="tags">
    {#if content.tags.length > 0}
      {#each content.tags as tag, index}<span>{tag}</span>{index < content.tags.length - 1 ? ", " : ""}{/each}
    {:else}
      no tags
    {/if}
  </div>
</div>

<style>
  .chart-tooltip {
    background: #ffffff;
    border: 1px solid #ffffff;
    border-radius: 4px;
    box-shadow: 1px 2px 10px rgba(0, 0, 0, 0.2);
    box-sizing: border-box;
    color: #666666;
    font-size: 14px;
    left: 0;
    line-height: 1.5;
    max-width: min(300px, 100%);
    padding: 10px;
    pointer-events: none;
    position: absolute;
    top: 0;
    white-space: nowrap;
    z-index: 2;
  }

  .tags {
    line-height: 1.45;
    max-width: 260px;
    white-space: normal;
  }

  .tags span {
    white-space: nowrap;
  }
</style>
