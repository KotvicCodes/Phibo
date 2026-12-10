import { describe, expect, it } from "vitest"
import { createTouchZoom } from "./touchZoom"

const domain = { start: 0, end: 1000 }
const view = { start: 0, end: 400 }
// One pixel per unit of time, so pixel positions read as times.
const invert = (x: number) => x
const span = (window: { start: number; end: number } | null) =>
  window ? window.end - window.start : null

describe("touch zoom", () => {
  it("starts a pinch from where the first finger is now, not where it landed", () => {
    const zoom = createTouchZoom()

    zoom.down(1, 100, view, invert)
    expect(zoom.move(1, 150, domain, 10)).toBeNull()
    expect(zoom.down(2, 250, view, invert)).toBe(true)

    // The fingers start 100px apart, so moving one 1px closer widens the
    // window by about 1%, not the 52% a stale 150px baseline would give.
    expect(span(zoom.move(1, 151, domain, 10))).toBeCloseTo(400 * (100 / 99))
    expect(span(zoom.move(1, 150, domain, 10))).toBeCloseTo(400)
  })

  it("zooms in as the fingers spread apart around their midpoint", () => {
    const zoom = createTouchZoom()

    zoom.down(1, 150, view, invert)
    zoom.down(2, 250, view, invert)
    zoom.move(1, 100, domain, 10)
    const zoomed = zoom.move(2, 300, domain, 10)

    expect(zoomed).toEqual({ start: 100, end: 300 })
  })

  it("rebases on the remaining pair when one of three fingers lifts", () => {
    const zoom = createTouchZoom()

    zoom.down(1, 100, view, invert)
    zoom.down(2, 200, view, invert)
    zoom.down(3, 400, view, invert)
    expect(zoom.up(1, view, invert)).toBe(true)
    expect(zoom.pinching).toBe(true)

    // Fingers 2 and 3 are 200px apart: holding them still changes nothing,
    // where the old 100px baseline would have zoomed out to twice the span.
    expect(zoom.move(3, 400, domain, 10)).toEqual(view)
  })

  it("stops pinching when fewer than two fingers remain", () => {
    const zoom = createTouchZoom()

    zoom.down(1, 100, view, invert)
    zoom.down(2, 200, view, invert)
    expect(zoom.up(2, view, invert)).toBe(true)
    expect(zoom.pinching).toBe(false)
    expect(zoom.move(1, 50, domain, 10)).toBeNull()
  })

  it("drops a pinch that was cancelled while the fingers stay down", () => {
    const zoom = createTouchZoom()

    zoom.down(1, 100, view, invert)
    zoom.down(2, 200, view, invert)
    zoom.cancel()

    expect(zoom.move(2, 300, domain, 10)).toBeNull()
    expect(zoom.up(2, view, invert)).toBe(false)
  })

  it("does not pair a new touch with fingers left from a cancelled pinch", () => {
    const zoom = createTouchZoom()

    zoom.down(1, 100, view, invert)
    zoom.down(2, 200, view, invert)
    zoom.cancel()

    expect(zoom.down(3, 150, view, invert)).toBe(false)
    expect(zoom.pinching).toBe(false)
    expect(zoom.down(4, 250, view, invert)).toBe(true)
  })
})
