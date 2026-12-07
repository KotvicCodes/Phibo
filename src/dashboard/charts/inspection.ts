import {
  nearestSortedIndex,
  sortedRange,
  type LinearScale
} from "../chartScale"
import type { ChartPoint } from "../exploreChartData"

export interface TooltipAnchor {
  x: number
  y: number
}

// Where the timeline tooltip points. It always follows the inspected day's
// current position, so it stays right after a pan, zoom, or resize: beside
// the pointer's height for mouse and touch, at the point itself for keys.
export function timelineTooltipAnchor(
  point: ChartPoint | null,
  xScale: LinearScale,
  yScale: LinearScale,
  keyboardInspect: boolean,
  pointerY: number | null
): TooltipAnchor | null {
  if (!point) {
    return null
  }

  return {
    x: xScale(point.x),
    y: keyboardInspect || pointerY === null ? yScale(point.y) : pointerY
  }
}

// The scatter tooltip sits on the inspected point's current position, so
// it follows the point through a resize.
export function scatterTooltipAnchor(
  placed: { px: number; py: number } | null
): TooltipAnchor | null {
  return placed ? { x: placed.px, y: placed.py } : null
}

// Index of the sample nearest to time among those inside the window, or -1
// when the window holds none. Searching only the visible samples keeps a
// pointer near the window's edge on the closest visible day instead of a
// hidden one just outside it.
export function nearestVisibleIndex(
  xs: readonly number[],
  window: { start: number; end: number },
  time: number
) {
  const { from, to } = sortedRange(xs, window.start, window.end)

  if (from >= to) {
    return -1
  }

  return Math.min(Math.max(nearestSortedIndex(xs, time), from), to - 1)
}
