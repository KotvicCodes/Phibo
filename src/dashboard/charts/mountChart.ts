import { mountComponent, type Component, type Mounted } from "../../ui/component"
import type { ActionResult } from "../../ui/dom"

// The one place the Explore view hosts its charts. A chart renders into its
// own root inside the host element, so pointer moves and zoom steps only
// re-render the chart, not the whole dashboard. To swap a chart
// implementation, change the factories passed here.
export type ChartFactory<P> = (
  props: P,
  invalidate: () => void,
  host: HTMLElement
) => Component<P>

export interface ChartMount<P> {
  factory: ChartFactory<P>
  props: P
}

export function mountChart<P>(
  host: HTMLElement,
  parameter: ChartMount<P>
): ActionResult<ChartMount<P>> {
  let factory = parameter.factory
  let mounted: Mounted<P> = mount(parameter)

  function mount({ factory: create, props }: ChartMount<P>) {
    return mountComponent(
      host,
      (initial: P, invalidate) => create(initial, invalidate, host),
      props
    )
  }

  return {
    update(next) {
      if (next.factory !== factory) {
        mounted.destroy()
        factory = next.factory
        mounted = mount(next)
        return
      }

      mounted.update(next.props)
    },
    destroy() {
      mounted.destroy()
    }
  }
}
