import {
  patchChildren,
  releaseChildren,
  toChildren,
  type Child,
  type PatchContext,
  type VNode
} from "./dom"

// The component pattern used by every view:
//
//   const view = createSomething(props, invalidate)
//   view.update(nextProps)   // store new props; never renders by itself
//   view.render()            // returns the description of its DOM
//   view.destroy()           // releases window listeners, timers, ...
//
// A component keeps its own state in plain fields. After changing state
// outside a DOM event handler (an awaited promise, a timer, a window
// listener) it calls invalidate(); DOM event handlers re-render on their own.
// Derived values are recomputed in render() through memo(), so they only
// change when their inputs change.
export interface Component<P> {
  update(props: P): void
  render(): Child
  destroy(): void
}

export type ComponentFactory<P> = (props: P, invalidate: () => void) => Component<P>

export interface Root {
  // Schedules a render in a microtask; repeated calls coalesce.
  invalidate(): void
  // Renders now if a render is pending, or unconditionally when forced.
  flush(force?: boolean): void
  destroy(): void
}

// Keeps a container's children in sync with render(). The container itself
// is not touched apart from its children.
export function createRoot(container: Element, render: () => Child): Root {
  let current: VNode[] = []
  let scheduled = false
  let destroyed = false
  const ctx: PatchContext = {
    afterEvent: () => root.invalidate(),
    pending: []
  }

  const root: Root = {
    invalidate() {
      if (scheduled || destroyed) {
        return
      }

      scheduled = true
      queueMicrotask(() => root.flush())
    },
    flush(force = false) {
      if (destroyed || (!scheduled && !force)) {
        return
      }

      scheduled = false
      const next = toChildren(render())

      patchChildren(container, current, next, ctx)
      current = next

      const pending = ctx.pending.splice(0)

      for (const run of pending) {
        // A mount callback can destroy the root; the rest would then mount
        // on detached nodes whose cleanup never runs.
        if (destroyed) {
          break
        }

        run()
      }
    },
    destroy() {
      if (destroyed) {
        return
      }

      destroyed = true
      ctx.pending.length = 0
      releaseChildren(container, current)
      current = []
    }
  }

  return root
}

export interface Mounted<P> {
  update(props: P): void
  destroy(): void
}

// Mounts a component into a container element and renders it right away.
export function mountComponent<P>(
  container: Element,
  factory: ComponentFactory<P>,
  props: P
): Mounted<P> {
  let root: Root | null = null
  const component = factory(props, () => root?.invalidate())

  root = createRoot(container, () => component.render())
  root.flush(true)

  return {
    update(nextProps: P) {
      component.update(nextProps)
      root?.invalidate()
    },
    destroy() {
      root?.destroy()
      component.destroy()
    }
  }
}

// Caches the last result and recomputes only when an argument changes
// identity. Also used for side effects that must run once per input change.
export function memo<A extends readonly unknown[], R>(
  compute: (...args: A) => R
): (...args: A) => R {
  let lastArgs: A | null = null
  let lastResult: R

  return (...args: A) => {
    if (
      lastArgs === null ||
      lastArgs.length !== args.length ||
      lastArgs.some((value, index) => !Object.is(value, args[index]))
    ) {
      // Commit only after compute succeeds, so a throw leaves no cached
      // result paired with arguments it was not computed from.
      const result = compute(...args)

      lastArgs = args
      lastResult = result
    }

    return lastResult
  }
}

// Adds an event listener and returns the function that removes it, so a
// component can release everything it attached in destroy().
export function listen<K extends keyof WindowEventMap>(
  target: Window,
  type: K,
  handler: (event: WindowEventMap[K]) => void,
  options?: AddEventListenerOptions
): () => void
export function listen(
  target: EventTarget,
  type: string,
  handler: (event: Event) => void,
  options?: AddEventListenerOptions
): () => void
export function listen(
  target: EventTarget,
  type: string,
  handler: (event: Event) => void,
  options?: AddEventListenerOptions
) {
  target.addEventListener(type, handler, options)

  return () => target.removeEventListener(type, handler, options)
}
