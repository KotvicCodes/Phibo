import { zoomWindow, type ZoomWindow } from "./chartScale"

// Tracks the touches on a chart and turns two of them into a pinch zoom.
// Every move updates its finger's position, so a pinch always starts from
// where the fingers are now, and the pinch is rebased whenever the set of
// fingers changes (a third finger lands, or one of three lifts) instead of
// measuring a new pair against an old baseline.
export interface TouchZoom {
  // Records a finger. Returns true while two or more fingers pinch.
  down(id: number, x: number, view: ZoomWindow, invert: (x: number) => number): boolean
  // Moves a tracked finger. Returns the zoomed window while pinching.
  move(id: number, x: number, domain: ZoomWindow, minSpan: number): ZoomWindow | null
  // Forgets a finger. Returns true when it was part of a pinch.
  up(id: number, view: ZoomWindow, invert: (x: number) => number): boolean
  // Ends any pinch in progress, for example when the data span changes.
  cancel(): void
  readonly pinching: boolean
}

interface Pinch {
  ids: [number, number]
  distance: number
  origin: ZoomWindow
  center: number
}

export function createTouchZoom(): TouchZoom {
  const touches = new Map<number, number>()
  let pinch: Pinch | null = null

  function rebase(view: ZoomWindow, invert: (x: number) => number) {
    if (touches.size < 2) {
      pinch = null
      return
    }

    const [[idA, a], [idB, b]] = [...touches.entries()]
    pinch = {
      ids: [idA, idB],
      distance: Math.max(Math.abs(a - b), 1),
      origin: view,
      center: invert((a + b) / 2)
    }
  }

  return {
    down(id, x, view, invert) {
      touches.set(id, x)
      rebase(view, invert)
      return pinch !== null
    },
    move(id, x, domain, minSpan) {
      if (!touches.has(id)) {
        return null
      }

      touches.set(id, x)

      if (!pinch || !pinch.ids.includes(id)) {
        return null
      }

      const a = touches.get(pinch.ids[0]) ?? 0
      const b = touches.get(pinch.ids[1]) ?? 0
      const distance = Math.max(Math.abs(a - b), 1)
      return zoomWindow(pinch.origin, domain, pinch.center, pinch.distance / distance, minSpan)
    },
    up(id, view, invert) {
      const wasPinching = pinch !== null
      touches.delete(id)

      if (wasPinching) {
        rebase(view, invert)
      }

      return wasPinching
    },
    cancel() {
      // Fingers still down from the cancelled gesture must not pair with a
      // new touch to start another pinch.
      pinch = null
      touches.clear()
    },
    get pinching() {
      return pinch !== null
    }
  }
}
