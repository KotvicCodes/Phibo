// Pure chart geometry for the in-house Explore charts: linear scales, axis
// ticks, zoom windows, and point lookup. No DOM access, so every rule here
// is unit-testable and the Svelte components only render and route input.

export interface LinearScale {
  (value: number): number
  invert: (pixel: number) => number
}

export function linearScale(
  domain: readonly [number, number],
  range: readonly [number, number]
): LinearScale {
  const [d0, d1] = domain
  const [r0, r1] = range
  const span = d1 - d0 || 1
  const ratio = (r1 - r0) / span
  const scale = ((value: number) => r0 + (value - d0) * ratio) as LinearScale
  scale.invert = (pixel: number) => d0 + (pixel - r0) / (ratio || 1)
  return scale
}

export interface AxisBounds {
  min: number
  max: number
  interval: number
}

// Every tick from min to max at the bounds' interval. Steps are summed as
// multiples of the interval, not accumulated, so float drift never leaves
// 0.30000000000000004 on an axis.
export function valueTicks(bounds: AxisBounds) {
  const { min, max, interval } = bounds

  if (!(interval > 0) || !(max >= min)) {
    return [min]
  }

  const precision = Math.max(0, -Math.floor(Math.log10(interval)) + 2)
  const ticks: number[] = []
  const count = Math.floor((max - min) / interval + 1e-9)

  for (let index = 0; index <= count; index += 1) {
    ticks.push(Number((min + index * interval).toFixed(precision)))
  }

  if (ticks[ticks.length - 1] < max - interval * 1e-6) {
    ticks.push(max)
  }

  return ticks
}

export interface TimeTick {
  value: number
  label: string
  // Year boundaries read as anchors on long ranges, so they render bold.
  major: boolean
}

type TimeUnit = "day" | "month" | "year"

const timeSteps: Array<{ unit: TimeUnit; step: number }> = [
  { unit: "day", step: 1 },
  { unit: "day", step: 2 },
  { unit: "day", step: 7 },
  { unit: "day", step: 14 },
  { unit: "month", step: 1 },
  { unit: "month", step: 2 },
  { unit: "month", step: 3 },
  { unit: "month", step: 6 },
  { unit: "year", step: 1 },
  { unit: "year", step: 2 },
  { unit: "year", step: 5 },
  { unit: "year", step: 10 }
]

const monthNames = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec"
]

// Day ticks sit on fixed days of the month (1, 8, 15, 22 for weekly), so
// labels stay put while the window pans instead of sliding with it.
function dayStepDays(step: number) {
  if (step === 7) return [1, 8, 15, 22]
  if (step === 14) return [1, 15]
  if (step === 2) return Array.from({ length: 15 }, (_, index) => index * 2 + 1)
  return Array.from({ length: 31 }, (_, index) => index + 1)
}

function candidateTicks(start: number, end: number, unit: TimeUnit, step: number) {
  const ticks: Date[] = []
  const first = new Date(start)
  const last = new Date(end)

  if (unit === "year") {
    const firstYear = Math.ceil(first.getFullYear() / step) * step

    for (let year = firstYear - step; year <= last.getFullYear(); year += step) {
      ticks.push(new Date(year, 0, 1))
    }
  } else if (unit === "month") {
    for (
      let cursor = new Date(first.getFullYear(), first.getMonth(), 1);
      cursor.getTime() <= end;
      cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1)
    ) {
      if (cursor.getMonth() % step === 0) {
        ticks.push(cursor)
      }
    }
  } else {
    const days = dayStepDays(step)

    for (
      let cursor = new Date(first.getFullYear(), first.getMonth(), 1);
      cursor.getTime() <= end;
      cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1)
    ) {
      const monthLength = new Date(
        cursor.getFullYear(),
        cursor.getMonth() + 1,
        0
      ).getDate()

      for (const day of days) {
        if (day <= monthLength) {
          ticks.push(new Date(cursor.getFullYear(), cursor.getMonth(), day))
        }
      }
    }
  }

  return ticks.filter((tick) => tick.getTime() >= start && tick.getTime() <= end)
}

function timeTickLabel(date: Date) {
  if (date.getMonth() === 0 && date.getDate() === 1) {
    return `${date.getFullYear()}`
  }

  if (date.getDate() === 1) {
    return monthNames[date.getMonth()]
  }

  return `${monthNames[date.getMonth()]} ${date.getDate()}`
}

// Calendar-aligned ticks for a time axis: the finest step (days, then
// months, then years) that keeps at most maxTicks labels in view. Each
// label names the coarsest unit that changes there, so a long range reads
// "2025, Apr, Jul, Oct, 2026" and a zoomed one "Mar 8, Mar 15, Mar 22".
export function timeTicks(start: number, end: number, maxTicks: number): TimeTick[] {
  if (!(end > start)) {
    return []
  }

  const limit = Math.max(2, Math.floor(maxTicks))

  for (const { unit, step } of timeSteps) {
    const ticks = candidateTicks(start, end, unit, step)

    if (ticks.length <= limit) {
      return ticks.map((date) => ({
        value: date.getTime(),
        label: timeTickLabel(date),
        major: date.getMonth() === 0 && date.getDate() === 1
      }))
    }
  }

  return []
}

export interface ZoomWindow {
  start: number
  end: number
}

// Keeps a zoom window inside the data domain and at least minSpan wide.
// A window wider than the domain collapses to the full domain; one that
// drifts past an edge slides back rather than shrinking.
export function clampWindow(
  window: ZoomWindow,
  domain: ZoomWindow,
  minSpan: number
): ZoomWindow {
  const domainSpan = domain.end - domain.start

  if (!(domainSpan > 0)) {
    return { ...domain }
  }

  const floor = Math.min(Math.max(minSpan, 0), domainSpan)
  let start = Math.min(window.start, window.end)
  let end = Math.max(window.start, window.end)
  let span = Math.max(end - start, floor)

  if (span >= domainSpan) {
    return { ...domain }
  }

  if (end - start < floor) {
    const center = (start + end) / 2
    start = center - span / 2
    end = center + span / 2
  }

  span = end - start

  if (start < domain.start) {
    start = domain.start
    end = start + span
  }

  if (end > domain.end) {
    end = domain.end
    start = end - span
  }

  return { start, end }
}

// Zooms around an anchor so the value under the cursor stays under the
// cursor. factor < 1 zooms in, > 1 zooms out. The span is limited before
// the endpoints are placed, so zooming in at the minimum span leaves the
// window exactly where it is instead of drifting around the anchor.
export function zoomWindow(
  window: ZoomWindow,
  domain: ZoomWindow,
  anchor: number,
  factor: number,
  minSpan: number
): ZoomWindow {
  const span = window.end - window.start
  const domainSpan = domain.end - domain.start
  const floor = Math.min(Math.max(minSpan, 0), domainSpan)
  const nextSpan = Math.min(Math.max(span * factor, floor), domainSpan)
  const clampedAnchor = Math.min(Math.max(anchor, window.start), window.end)
  const ratio = span > 0 ? (clampedAnchor - window.start) / span : 0.5
  const start = clampedAnchor - ratio * nextSpan

  return clampWindow({ start, end: start + nextSpan }, domain, minSpan)
}

export function panWindow(
  window: ZoomWindow,
  domain: ZoomWindow,
  delta: number,
  minSpan: number
): ZoomWindow {
  return clampWindow(
    { start: window.start + delta, end: window.end + delta },
    domain,
    minSpan
  )
}

// Moves one edge of the window (a slider handle) while the other edge stays
// put, stopping minSpan short of it and at the domain edge.
export function resizeWindowEdge(
  window: ZoomWindow,
  domain: ZoomWindow,
  edge: "start" | "end",
  value: number,
  minSpan: number
): ZoomWindow {
  const floor = Math.min(minSpan, domain.end - domain.start)

  if (edge === "start") {
    const start = Math.min(Math.max(value, domain.start), window.end - floor)
    return clampWindow({ start, end: window.end }, domain, minSpan)
  }

  const end = Math.max(Math.min(value, domain.end), window.start + floor)
  return clampWindow({ start: window.start, end }, domain, minSpan)
}

// Drags one slider handle by the pointer's movement since the press, so the
// edge keeps the offset at which it was grabbed. A handle's hit target can
// sit beside its edge (see sliderHitRegions), so using the pointer's
// absolute position would make the edge jump to it on the first move.
export function dragWindowEdge(
  origin: ZoomWindow,
  domain: ZoomWindow,
  edge: "start" | "end",
  delta: number,
  minSpan: number
): ZoomWindow {
  return resizeWindowEdge(origin, domain, edge, origin[edge] + delta, minSpan)
}

export interface SliderHitRegions {
  start: readonly [number, number]
  move: readonly [number, number]
  end: readonly [number, number]
}

// Pixel ranges a pointer can grab on the zoom slider: each handle, and the
// window between them for moving it. A wide window gets handles centered on
// its edges. A window too narrow for that (a week of five years is about
// 2px) keeps a move target in its middle with the handles just outside it,
// so all three stay reachable instead of the handles covering the window.
export function sliderHitRegions(
  start: number,
  end: number,
  handleHalfWidth: number,
  minMoveWidth: number
): SliderHitRegions {
  if (end - start >= 2 * handleHalfWidth + minMoveWidth) {
    return {
      start: [start - handleHalfWidth, start + handleHalfWidth],
      move: [start + handleHalfWidth, end - handleHalfWidth],
      end: [end - handleHalfWidth, end + handleHalfWidth]
    }
  }

  const center = (start + end) / 2
  const moveStart = Math.min(start, center - minMoveWidth / 2)
  const moveEnd = Math.max(end, center + minMoveWidth / 2)

  return {
    start: [moveStart - 2 * handleHalfWidth, moveStart],
    move: [moveStart, moveEnd],
    end: [moveEnd, moveEnd + 2 * handleHalfWidth]
  }
}

export function isFullWindow(window: ZoomWindow, domain: ZoomWindow) {
  return window.start <= domain.start && window.end >= domain.end
}

// Index of the value nearest to target in an ascending array, or -1 when
// empty. Binary search keeps hover cheap on multi-year daily data.
export function nearestSortedIndex(values: readonly number[], target: number) {
  if (values.length === 0) {
    return -1
  }

  let low = 0
  let high = values.length - 1

  while (low < high) {
    const middle = (low + high) >> 1

    if (values[middle] < target) {
      low = middle + 1
    } else {
      high = middle
    }
  }

  if (low > 0 && target - values[low - 1] <= values[low] - target) {
    return low - 1
  }

  return low
}

// Half-open index range [from, to) of the ascending values inside
// [start, end], for drawing only what a zoomed window shows.
export function sortedRange(values: readonly number[], start: number, end: number) {
  const lowerBound = (target: number, inclusive: boolean) => {
    let low = 0
    let high = values.length

    while (low < high) {
      const middle = (low + high) >> 1

      if (inclusive ? values[middle] < target : values[middle] <= target) {
        low = middle + 1
      } else {
        high = middle
      }
    }

    return low
  }

  return { from: lowerBound(start, true), to: lowerBound(end, false) }
}

// Index of the nearest point within radius pixels, or -1 when nothing is
// close enough. Later points win ties because they render on top.
export function nearestPointIndex(
  points: ReadonlyArray<{ px: number; py: number }>,
  x: number,
  y: number,
  radius: number
) {
  let best = -1
  let bestDistance = radius * radius

  points.forEach((point, index) => {
    const distance = (point.px - x) ** 2 + (point.py - y) ** 2

    if (distance <= bestDistance) {
      best = index
      bestDistance = distance
    }
  })

  return best
}

// SVG path for polyline segments; each segment starts a new subpath so gaps
// in the data stay visible as breaks in the line.
export function segmentsPath(
  segments: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
  x: (value: number) => number,
  y: (value: number) => number
) {
  return segments
    .filter((segment) => segment.length > 0)
    .map((segment) =>
      segment
        .map(
          ([px, py], index) =>
            `${index === 0 ? "M" : "L"}${x(px).toFixed(1)},${y(py).toFixed(1)}`
        )
        .join("")
    )
    .join("")
}

// Filled area under each segment down to a baseline, for the slider's
// overview of the whole series.
export function segmentsAreaPath(
  segments: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
  x: (value: number) => number,
  y: (value: number) => number,
  baseline: number
) {
  return segments
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      const first = x(segment[0][0]).toFixed(1)
      const last = x(segment[segment.length - 1][0]).toFixed(1)
      const line = segment
        .map(([px, py]) => `L${x(px).toFixed(1)},${y(py).toFixed(1)}`)
        .join("")
      return `M${first},${baseline}${line}L${last},${baseline}Z`
    })
    .join("")
}
