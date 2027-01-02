import { action, h, type Child } from "../../ui/dom"
import type { ChartTooltipContent } from "../exploreChartData"

export interface ChartTooltipProps {
  content: ChartTooltipContent
  anchor: { x: number; y: number }
  bounds: { width: number; height: number }
  borderColor?: string
}

const offset = 16

// Day details for the inspected chart point. Positioned next to the anchor
// and kept inside the chart box, flipping sides near an edge. The rendered
// size is measured after each content change and fed back into the
// position, so the tooltip never overflows the chart.
export function createChartTooltip(invalidate: () => void) {
  let size = { width: 0, height: 0 }

  function measure(node: HTMLElement) {
    const next = { width: node.offsetWidth, height: node.offsetHeight }

    if (next.width !== size.width || next.height !== size.height) {
      size = next
      invalidate()
    }
  }

  const measureAction = (node: HTMLElement, _content: ChartTooltipContent) => {
    measure(node)

    return { update: () => measure(node) }
  }

  return {
    // Called when the tooltip is not shown, so the next one starts fresh
    // like a newly mounted tooltip.
    reset() {
      size = { width: 0, height: 0 }
    },
    render({
      content,
      anchor,
      bounds,
      borderColor = "var(--raised)"
    }: ChartTooltipProps): Child {
      const left =
        anchor.x + offset + size.width <= bounds.width
          ? anchor.x + offset
          : Math.max(0, anchor.x - offset - size.width)
      const top = Math.min(
        Math.max(
          0,
          anchor.y + offset + size.height <= bounds.height
            ? anchor.y + offset
            : anchor.y - offset - size.height
        ),
        Math.max(0, bounds.height - size.height)
      )

      return h(
        "div",
        {
          class: "chart-tooltip",
          style: `transform: translate(${left}px, ${top}px); border-color: ${borderColor}`,
          "aria-hidden": "true",
          use: [action(measureAction, content)]
        },
        h("strong", null, content.date),
        " ",
        content.rows.map((row) =>
          h("div", null, `${row.label}: `, h("strong", null, row.value))
        ),
        " ",
        h(
          "div",
          { class: "chart-tooltip-tags" },
          content.tags.length > 0
            ? content.tags.map((tag, index) => [
                h("span", null, tag),
                index < content.tags.length - 1 ? ", " : ""
              ])
            : "no tags"
        )
      )
    }
  }
}
