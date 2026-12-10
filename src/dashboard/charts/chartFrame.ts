import { h } from "../../ui/dom"
import { chartColors } from "../exploreChartData"

// Grid lines, axis lines, tick marks, and labels shared by the Explore
// charts. Ticks arrive already positioned in pixels, so this has no scale
// logic of its own.
export interface ChartFrameProps {
  plot: { left: number; top: number; right: number; bottom: number }
  xTicks: Array<{ px: number; label: string; major?: boolean }>
  yTicks: Array<{ py: number; label: string }>
  xName?: string
  xNameGap?: number
  yName?: string
  yNameGap?: number
  xGrid?: boolean
}

const tickLength = 5
const labelGap = 8

// Snap 1px lines to the pixel grid so they render crisp, not blurred.
const crisp = (value: number) => Math.round(value) + 0.5

export function chartFrame({
  plot,
  xTicks,
  yTicks,
  xName = "",
  xNameGap = 30,
  yName = "",
  yNameGap = 38,
  xGrid = false
}: ChartFrameProps) {
  return h(
    "g",
    { class: "chart-frame", "aria-hidden": "true" },
    yTicks.map((tick) =>
      h("line", {
        x1: plot.left,
        x2: plot.right,
        y1: crisp(tick.py),
        y2: crisp(tick.py),
        stroke: chartColors.grid
      })
    ),
    xGrid &&
      xTicks.map((tick) =>
        h("line", {
          x1: crisp(tick.px),
          x2: crisp(tick.px),
          y1: plot.top,
          y2: plot.bottom,
          stroke: chartColors.grid
        })
      ),
    h("line", {
      x1: plot.left,
      x2: plot.left,
      y1: plot.top,
      y2: plot.bottom,
      stroke: chartColors.axis,
      "stroke-width": "2"
    }),
    h("line", {
      x1: plot.left,
      x2: plot.right,
      y1: plot.bottom,
      y2: plot.bottom,
      stroke: chartColors.axis,
      "stroke-width": "2"
    }),
    yTicks.map((tick) => [
      h("line", {
        x1: plot.left - tickLength,
        x2: plot.left,
        y1: crisp(tick.py),
        y2: crisp(tick.py),
        stroke: chartColors.axis
      }),
      h(
        "text",
        {
          x: plot.left - labelGap,
          y: tick.py,
          "text-anchor": "end",
          "dominant-baseline": "central"
        },
        tick.label
      )
    ]),
    xTicks.map((tick) => [
      h("line", {
        x1: crisp(tick.px),
        x2: crisp(tick.px),
        y1: plot.bottom,
        y2: plot.bottom + tickLength,
        stroke: chartColors.axis
      }),
      h(
        "text",
        {
          x: tick.px,
          y: plot.bottom + labelGap,
          "text-anchor": "middle",
          "dominant-baseline": "hanging",
          "font-weight": tick.major ? 700 : 400
        },
        tick.label
      )
    ]),
    yName &&
      h(
        "text",
        {
          class: "chart-axis-name",
          transform: `translate(${plot.left - yNameGap} ${(plot.top + plot.bottom) / 2}) rotate(-90)`,
          "text-anchor": "middle",
          "dominant-baseline": "text-after-edge"
        },
        yName
      ),
    xName &&
      h(
        "text",
        {
          class: "chart-axis-name",
          x: (plot.left + plot.right) / 2,
          y: plot.bottom + xNameGap,
          "text-anchor": "middle",
          "dominant-baseline": "hanging"
        },
        xName
      )
  )
}
