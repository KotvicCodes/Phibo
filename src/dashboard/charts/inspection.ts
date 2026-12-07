import type { LinearScale } from "../chartScale"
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
