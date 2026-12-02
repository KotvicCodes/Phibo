import { describe, expect, it } from "vitest"

import { createSeededRng } from "./stats"
import {
  average,
  winsorizedMean,
  winsorizedMeanOfFinite,
  WINSORIZE_FRACTION
} from "./shared"

// A deliberately naive winsorized mean (full sort, no quickselect) to check
// the fast path against, on random inputs the hand-rolled selection could
// otherwise get subtly wrong.
function referenceWinsorized(values: number[], fraction = WINSORIZE_FRACTION) {
  const n = values.length
  if (n === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  if (n === 1) return sorted[0]
  const t = fraction * n
  const k = Math.floor(t)
  const r = t - k
  const low = sorted[k] + r * ((sorted[k + 1] ?? sorted[k]) - sorted[k])
  const high =
    sorted[n - 1 - k] - r * (sorted[n - 1 - k] - (sorted[n - 2 - k] ?? sorted[n - 1 - k]))
  let sum = 0
  for (const value of sorted) {
    sum += value < low ? low : value > high ? high : value
  }
  return sum / n
}

describe("winsorizedMeanOfFinite", () => {
  it("pulls in part of an extreme below one point per tail", () => {
    // Nine values: t = 0.9, so each extreme moves 90% of the way to its
    // neighbour: 0 -> 9 and 100 -> 19. A whole-count rule left both alone.
    const values = [0, 10, 10, 10, 10, 10, 10, 10, 100]
    expect(winsorizedMeanOfFinite(values)).toBeCloseTo((9 + 70 + 19) / 9, 10)
  })

  it("is the plain mean at fraction 0 and for a single value", () => {
    const values = [0, 10, 10, 10, 10, 10, 10, 10, 100]
    expect(winsorizedMeanOfFinite([...values], 0)).toBeCloseTo(average(values)!, 10)
    expect(winsorizedMeanOfFinite([42])).toBe(42)
  })

  it("keeps the trimmed share fixed as the group grows (#46)", () => {
    // Under no effect, a small skewed group and a large one should estimate
    // the same quantity. Score mixture: 88% N(82, 5), 12% N(60, 8). The
    // whole-count rule averaged about -0.7 for 5 to 9 nights.
    const rng = createSeededRng(46)
    const normal = () =>
      Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng())
    const draw = () => (rng() < 0.88 ? 82 + 5 * normal() : 60 + 8 * normal())
    for (const size of [9, 15, 30]) {
      let total = 0
      const runs = 2000
      for (let run = 0; run < runs; run += 1) {
        const small = Array.from({ length: size }, draw)
        const large = Array.from({ length: 300 }, draw)
        total +=
          (winsorizedMeanOfFinite(small) as number) -
          (winsorizedMeanOfFinite(large) as number)
      }
      expect(Math.abs(total / runs)).toBeLessThan(0.3)
    }
  })

  it("clamps the extremes once the group is large enough", () => {
    // Ten values, k = 1: the low 0 clamps up to 10 and the high 100 clamps
    // down to 10, so every value becomes 10.
    const values = [0, 10, 10, 10, 10, 10, 10, 10, 10, 100]
    expect(winsorizedMeanOfFinite(values)).toBeCloseTo(10, 10)
    // The plain mean would be dragged to 18 by the two extremes.
    expect(average(values)).toBeCloseTo(18, 10)
  })

  it("respects a custom fraction", () => {
    const values = [0, 1, 2, 3, 4, 5, 6, 7, 8, 100]
    // fraction 0.2 -> k = 2: clamp the two lowest up to values[2] = 2 and the
    // two highest down to values[7] = 7.
    expect(winsorizedMeanOfFinite(values, 0.2)).toBeCloseTo(
      referenceWinsorized(values, 0.2)!,
      10
    )
  })

  it("matches the naive full-sort reference on random inputs", () => {
    const rng = createSeededRng(99)
    for (let trial = 0; trial < 200; trial += 1) {
      const n = 1 + Math.floor(rng() * 60)
      const values = Array.from({ length: n }, () => rng() * 200 - 50)
      const expected = referenceWinsorized([...values])
      expect(winsorizedMeanOfFinite([...values])).toBeCloseTo(expected!, 9)
    }
  })

  it("returns null on empty input", () => {
    expect(winsorizedMeanOfFinite([])).toBeNull()
  })
})

describe("winsorizedMean", () => {
  it("drops null and non-finite gaps before winsorizing", () => {
    const withGaps = [0, 10, 10, 10, 10, 10, 10, 10, 10, 100, null, undefined]
    expect(winsorizedMean(withGaps)).toBeCloseTo(10, 10)
    expect(winsorizedMean([null, undefined])).toBeNull()
  })
})
