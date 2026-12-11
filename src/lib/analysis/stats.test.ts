import { describe, expect, it } from "vitest"

import {
  benjaminiHochberg,
  confidenceFromEffectSe,
  confidenceFromPValue,
  createSeededRng,
  hashSeed,
  blockPermutationTestDelta,
  blockPermutationTestSteps,
  buildCalendarSeries,
  estimateBlockLength,
  normalPValueFromZ
} from "./stats"
import { winsorizedMean } from "./shared"

describe("createSeededRng", () => {
  it("is deterministic for the same seed", () => {
    const a = createSeededRng(42)
    const b = createSeededRng(42)
    for (let i = 0; i < 100; i += 1) {
      expect(a()).toBe(b())
    }
  })

  it("differs across seeds", () => {
    const a = createSeededRng(1)
    const b = createSeededRng(2)
    const streamA = Array.from({ length: 10 }, () => a())
    const streamB = Array.from({ length: 10 }, () => b())
    expect(streamA).not.toEqual(streamB)
  })

  it("stays in [0, 1) with a roughly centered mean", () => {
    const rng = createSeededRng(7)
    let sum = 0
    for (let i = 0; i < 10000; i += 1) {
      const value = rng()
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1)
      sum += value
    }
    expect(sum / 10000).toBeGreaterThan(0.45)
    expect(sum / 10000).toBeLessThan(0.55)
  })
})

describe("hashSeed", () => {
  it("is stable for the same parts", () => {
    expect(hashSeed("alcohol", "sleepScore", 400)).toBe(
      hashSeed("alcohol", "sleepScore", 400)
    )
  })

  it("changes when any part changes", () => {
    const base = hashSeed("alcohol", "sleepScore", 400)
    expect(hashSeed("alcohol", "sleepScore", 401)).not.toBe(base)
    expect(hashSeed("alcohol", "readinessScore", 400)).not.toBe(base)
    expect(hashSeed("coffee", "sleepScore", 400)).not.toBe(base)
  })

  it("does not collide on part boundaries", () => {
    expect(hashSeed("ab", "c")).not.toBe(hashSeed("a", "bc"))
  })

  it("returns an unsigned 32-bit integer", () => {
    const seed = hashSeed("anything", 123)
    expect(Number.isInteger(seed)).toBe(true)
    expect(seed).toBeGreaterThanOrEqual(0)
    expect(seed).toBeLessThan(4294967296)
  })
})

// Lays iid groups out on consecutive calendar days, tagged days first.
function asSeries(tagged: number[], untagged: number[]) {
  return {
    values: [...tagged, ...untagged],
    tagged: [...tagged.map(() => true), ...untagged.map(() => false)]
  }
}

function gaussian(rng: () => number) {
  return (
    Math.sqrt(-2 * Math.log(Math.max(1e-12, rng()))) *
    Math.cos(2 * Math.PI * rng())
  )
}

// The issue #12 experiment: a streaky tag and an AR(1) score that are
// independent by construction.
function persistentNullHistory(
  replicate: number,
  days = 365,
  { flip = 0.05, phi = 0.9 } = {}
) {
  const rngTag = createSeededRng(1000 + replicate)
  const rngOutcome = createSeededRng(9000 + replicate)
  let x = rngTag() < 0.5 ? 1 : 0
  let y = gaussian(rngOutcome)
  const values: number[] = []
  const tagged: boolean[] = []
  for (let index = -200; index < days; index += 1) {
    if (rngTag() < flip) x = 1 - x
    y = phi * y + Math.sqrt(1 - phi * phi) * gaussian(rngOutcome)
    if (index >= 0) {
      values.push(70 + 5 * y)
      tagged.push(x === 1)
    }
  }
  return { values, tagged }
}

describe("blockPermutationTestDelta", () => {
  const noise = (seed: number, count: number, mean: number, spread: number) => {
    const rng = createSeededRng(seed)
    return Array.from({ length: count }, () => mean + (rng() - 0.5) * spread)
  }
  const test = (
    tagged: number[],
    untagged: number[],
    options?: Parameters<typeof blockPermutationTestDelta>[2]
  ) => {
    const series = asSeries(tagged, untagged)
    return blockPermutationTestDelta(series.values, series.tagged, options)
  }

  it("returns null when either group is empty", () => {
    expect(test([], [1, 2, 3])).toBeNull()
    expect(test([1, 2], [])).toBeNull()
    expect(test([Number.NaN], [1, 2, 3])).toBeNull()
  })

  it("reports the observed tagged-minus-untagged delta", () => {
    expect(test([80, 90], [60, 70], { resamples: 50 })?.delta).toBe(20)
  })

  it("tests the per-group winsorized contrast the views display (#7)", () => {
    // Twelve tagged values at 72 except one 0, twelve untagged at 70: the
    // displayed winsorized delta is +2, while a plain mean would read -4.
    const tagged = Array.from({ length: 12 }, (_, i) => (i === 0 ? 0 : 72))
    const untagged = Array.from({ length: 12 }, () => 70)
    const result = test(tagged, untagged, { resamples: 200 })
    expect(result?.delta).toBeCloseTo(
      (winsorizedMean(tagged) as number) - (winsorizedMean(untagged) as number),
      10
    )
    expect(result?.delta).toBeCloseTo(2, 10)
  })

  it("cannot rate a displayed delta by evidence for the opposite raw contrast (#7)", () => {
    // The issue's reproduction: displayed +2 (winsorized), raw -3.2. The
    // reported delta is the displayed one, so the badge describes it.
    const tagged = [...Array(10).fill(0), ...Array(90).fill(52)]
    const untagged = Array(100).fill(50)
    const result = test(tagged, untagged, { resamples: 400, seed: 1 })
    expect(result?.delta).toBeCloseTo(2, 10)
  })

  it("judges significance on the winsorized contrast, not the raw gap (#7)", () => {
    // Ten crashed nights make the raw gap -5, but winsorizing pulls them in
    // to 50, so the displayed gap is 0. Every reshuffle matches a zero gap,
    // so only a test of the raw contrast could find anything here.
    const tagged = [...Array(10).fill(0), ...Array(90).fill(50)]
    const untagged = Array(100).fill(50)
    const result = test(tagged, untagged, { resamples: 400, seed: 1, blockLength: 1 })
    expect(result?.delta).toBe(0)
    expect(result?.pValue).toBe(1)
  })

  it("matches the walked winsorized mean of the larger group", () => {
    // A tag on most days makes the untagged side the mapped minority, so
    // the tagged side's mean comes from the presorted walk.
    const tagged = noise(5, 80, 75, 30)
    const untagged = noise(6, 20, 70, 30)
    const result = test(tagged, untagged, { resamples: 100, blockLength: 1 })
    expect(result?.delta).toBeCloseTo(
      (winsorizedMean(tagged) as number) - (winsorizedMean(untagged) as number),
      10
    )
  })

  it("does not flag a no-effect dataset as significant", () => {
    const result = test(noise(11, 30, 70, 20), noise(22, 200, 70, 20), { seed: 3 })
    expect(result!.pValue).toBeGreaterThan(0.05)
  })

  it("is roughly calibrated on independent days", () => {
    let small = 0
    const datasets = 200
    for (let i = 0; i < datasets; i += 1) {
      const result = test(noise(1000 + i, 15, 70, 20), noise(2000 + i, 80, 70, 20), {
        resamples: 300,
        seed: i
      })
      if (result!.pValue < 0.1) small += 1
    }
    expect(small / datasets).toBeGreaterThan(0.03)
    expect(small / datasets).toBeLessThan(0.2)
  })

  // Share of null histories flagged at p < 0.05. Every history with scores
  // on both sides must yield a p-value, so a test that silently returns
  // null cannot pass as a 0% rejection rate; a history with only one scored
  // side is left out of the denominator, and most must be testable.
  const nullRejectionRate = (
    history: (replicate: number) => { values: number[]; tagged: boolean[] }
  ) => {
    let significant = 0
    let evaluated = 0
    const replicates = 200
    for (let replicate = 0; replicate < replicates; replicate += 1) {
      const { values, tagged } = history(replicate)
      const scored = (isTagged: boolean) =>
        values.some(
          (value, index) => tagged[index] === isTagged && Number.isFinite(value)
        )
      if (!scored(true) || !scored(false)) continue
      const result = blockPermutationTestDelta(values, tagged, {
        resamples: 1000,
        seed: replicate + 1
      })
      expect(Number.isFinite(result?.pValue)).toBe(true)
      evaluated += 1
      if (result!.pValue < 0.05) significant += 1
    }
    expect(evaluated).toBeGreaterThanOrEqual(replicates * 0.9)
    return significant / evaluated
  }

  it("stays calibrated when a streaky tag meets a persistent score (#12)", () => {
    // Shuffling single days flagged about half of these independent
    // histories at p < 0.05; calendar blocks keep it near the nominal rate.
    expect(nullRejectionRate(persistentNullHistory)).toBeLessThan(0.1)
  })

  it("keeps the protection when scores are only recorded every other day", () => {
    const everyOtherDay = (replicate: number) => {
      const history = persistentNullHistory(replicate)
      return {
        tagged: history.tagged,
        values: history.values.map((value, index) =>
          index % 2 === 0 ? value : Number.NaN
        )
      }
    }
    const sample = everyOtherDay(0)
    expect(estimateBlockLength(sample.values, sample.tagged)).toBeGreaterThan(5)
    expect(nullRejectionRate(everyOtherDay)).toBeLessThan(0.1)
  })

  it("keeps the protection when a short daily stretch breaks an every-other-day cadence", () => {
    // Two weeks of daily scores give lag 1 its ten pairs, but the rest of
    // the year is only seen at lag 2; an estimate from the short stretch
    // alone used to switch the protection off for some histories.
    const mixedCadence = (replicate: number) => {
      const history = persistentNullHistory(replicate)
      return {
        tagged: history.tagged,
        values: history.values.map((value, index) =>
          index % 2 === 0 || (index >= 100 && index < 114) ? value : Number.NaN
        )
      }
    }
    const sample = mixedCadence(20)
    expect(estimateBlockLength(sample.values, sample.tagged)).toBeGreaterThan(5)
    expect(nullRejectionRate(mixedCadence)).toBeLessThan(0.1)
  })

  it("treats two alternating series as jointly persistent", () => {
    // A tag that flips almost every day against a score that alternates:
    // both lag-1 autocorrelations are negative, their product is not.
    const alternating = (replicate: number) =>
      persistentNullHistory(replicate, 365, { flip: 0.95, phi: -0.9 })
    const sample = alternating(0)
    expect(estimateBlockLength(sample.values, sample.tagged)).toBeGreaterThan(5)
    expect(nullRejectionRate(alternating)).toBeLessThan(0.1)
  })

  it("keeps the protection when an alternating tag meets every-other-day scores", () => {
    // Tag persistence is negative at lag 1, but the score is only seen at
    // lag 2, where a positive correlation fits a daily alternation as well
    // as a streak. Measuring both at lag 2 keeps the joint persistence.
    const days = 80
    const tagged = Array.from(
      { length: days },
      (_, index) => (index % 2 === 0) !== (index >= 40)
    )
    const values = Array.from({ length: days }, (_, index) =>
      index % 2 === 0 ? 70 + index / 10 : Number.NaN
    )
    expect(estimateBlockLength(values, tagged)).toBeGreaterThan(1)

    const alternatingEveryOtherDay = (replicate: number) => {
      const history = persistentNullHistory(replicate, 365, {
        flip: 0.95,
        phi: -0.9
      })
      return {
        tagged: history.tagged,
        values: history.values.map((value, index) =>
          index % 2 === 0 ? value : Number.NaN
        )
      }
    }
    const sample = alternatingEveryOtherDay(0)
    expect(estimateBlockLength(sample.values, sample.tagged)).toBeGreaterThan(5)
    expect(nullRejectionRate(alternatingEveryOtherDay)).toBeLessThan(0.1)
  })

  it("computes every resample's contrast like a plain recomputation would", () => {
    // Both orientations (tag on a minority and on a majority of days), with
    // calendar gaps and a final partial block (97 days, blocks of 10).
    for (const share of [0.3, 0.7]) {
      const rng = createSeededRng(share * 100)
      const values: number[] = []
      const tagged: boolean[] = []
      for (let day = 0; day < 97; day += 1) {
        tagged.push(rng() < share)
        values.push(day % 9 === 4 ? Number.NaN : 60 + Math.floor(rng() * 40))
      }
      let checked = 0
      blockPermutationTestDelta(values, tagged, {
        blockLength: 10,
        resamples: 300,
        stopAfterHits: 1000,
        inspectResample: ({ tagged: taggedSide, untagged, delta }) => {
          checked += 1
          expect(taggedSide.length + untagged.length).toBe(
            values.filter(Number.isFinite).length
          )
          expect(delta).toBeCloseTo(
            (winsorizedMean(taggedSide) as number) -
              (winsorizedMean(untagged) as number),
            9
          )
        }
      })
      expect(checked).toBe(300)
    }
  })

  it("chooses longer blocks for persistent data and single days otherwise", () => {
    const { values, tagged } = persistentNullHistory(0)
    expect(estimateBlockLength(values, tagged)).toBeGreaterThan(5)
    const iid = asSeries(noise(1, 40, 70, 20), noise(2, 200, 70, 20))
    expect(estimateBlockLength(iid.values, iid.tagged)).toBe(1)
  })

  it("keeps a strong effect significant, in both directions", () => {
    const strong = test(noise(11, 30, 78, 6), noise(22, 200, 70, 6), { seed: 3 })
    expect(strong!.pValue).toBeLessThan(0.01)
    const negative = test(noise(11, 30, 62, 6), noise(22, 200, 70, 6), { seed: 3 })
    expect(negative!.delta).toBeLessThan(0)
    expect(negative!.pValue).toBeLessThan(0.01)
  })

  it("stops early once a result is clearly not significant", () => {
    const result = test(noise(11, 30, 70, 20), noise(22, 200, 70, 20), {
      resamples: 5000,
      seed: 3
    })
    expect(result!.resamples).toBeLessThan(500)
  })

  it("is deterministic for the same seed and never exactly zero", () => {
    const first = test(noise(1, 12, 75, 8), noise(2, 60, 70, 8), { seed: 99 })
    const second = test(noise(1, 12, 75, 8), noise(2, 60, 70, 8), { seed: 99 })
    expect(first).toEqual(second)
    expect(first!.pValue).toBeGreaterThan(0)
  })

  it("keeps the protection when constant residuals have no nearby pairs", () => {
    // A score every eighth day leaves no pairs within a week, so the score's
    // persistence is unmeasurable even though the residuals are constant;
    // the tag-only fallback must apply rather than reading it as zero.
    const values = Array.from({ length: 112 }, (_, day) =>
      day % 8 === 0 ? (day < 56 ? 80 : 60) : Number.NaN
    )
    const tagged = values.map((_, day) => day < 56)
    expect(estimateBlockLength(values, tagged)).toBeGreaterThan(1)
  })

  it("measures the tag's persistence on the scored days only", () => {
    // Scores on even days only, drifting upward, with the first 25 scored
    // days tagged: two long runs on the scored days. The unscored odd days
    // carry a tag pattern whose lag-2 covariance cancels the scored days'
    // one, so a whole-calendar tag estimate reads zero persistence.
    const values: number[] = []
    const tagged: boolean[] = []
    for (let j = 0; j < 50; j += 1) {
      values.push(40 + j, Number.NaN)
      tagged.push(j < 25, j < 24 ? j % 2 === 0 : j % 2 === 1)
    }
    expect(estimateBlockLength(values, tagged)).toBeGreaterThan(1)
  })

  // A tag on every even day against a residual that alternates with it and
  // reverses every 60 days: both series look jointly persistent, so the
  // block length is above one, while the tag never meets the residual's
  // sign for long.
  const everyOtherDayHistory = (seed: number, effect: number) => {
    const rng = createSeededRng(seed)
    const values = Array.from({ length: 240 }, (_, day) => {
      const sign =
        (day % 2 === 0 ? 1 : -1) * (Math.floor(day / 60) % 2 === 0 ? 1 : -1)
      return 60 + (day % 2 === 0 ? effect : 0) + 0.5 * sign + gaussian(rng)
    })
    return { values, tagged: values.map((_, day) => day % 2 === 0) }
  }

  it("lets blocks change the phase of an every-other-day tag", () => {
    // With an even block length, blocks that only move by multiples of it
    // keep every tag on an even day, so each reshuffle repeats the observed
    // split and a clear effect scores p = 1.
    const { values, tagged } = everyOtherDayHistory(3, 3)
    const result = blockPermutationTestDelta(values, tagged, { seed: 1 })!
    expect(result.blockLength).toBeGreaterThan(1)
    expect(result.blockLength % 2).toBe(0)
    expect(result.pValue).toBeLessThan(0.05)
  })

  it("stays calibrated for an every-other-day tag without an effect", () => {
    expect(
      nullRejectionRate((replicate) => everyOtherDayHistory(replicate + 1, 0))
    ).toBeLessThan(0.1)
  })

  it("treats missing calendar days as gaps", () => {
    const { values, tagged } = buildCalendarSeries([
      { date: "2026-01-01", value: 70, tagged: true },
      { date: "2026-01-04", value: 60, tagged: false },
      { date: "2026-01-05", value: null, tagged: true }
    ])
    expect(values).toEqual([70, Number.NaN, Number.NaN, 60, Number.NaN])
    expect(tagged).toEqual([true, false, false, false, true])
  })

  it("shortens long empty stretches instead of allocating them", () => {
    const { values, tagged } = buildCalendarSeries(
      [
        { date: "2026-01-01", value: 70, tagged: true },
        { date: "2026-01-03", value: 60, tagged: false },
        { date: "9999-01-01", value: 65, tagged: false }
      ],
      ["2026-01-02", "5000-06-01"]
    )
    // Two days apart stays two days apart; the jump to year 9999 keeps 366
    // empty days, and a tag day inside it keeps its own slot.
    expect(values.length).toBe(3 + 366 + 1 + 366 + 1)
    expect(values.slice(0, 3)).toEqual([70, Number.NaN, 60])
    expect(tagged.slice(0, 3)).toEqual([true, true, false])
    expect(tagged[3 + 366]).toBe(true)
    expect(values[values.length - 1]).toBe(65)
    expect(tagged.filter(Boolean).length).toBe(3)
  })

  it("keeps empty stretches up to a year at their real length", () => {
    const { values } = buildCalendarSeries([
      { date: "2025-01-01", value: 70, tagged: true },
      { date: "2026-01-03", value: 60, tagged: false }
    ])
    expect(values.length).toBe(368)
  })

  it("marks a tag day without a row like a tag day with an empty row", () => {
    const withEmptyRow = buildCalendarSeries([
      { date: "2026-03-07", value: 70, tagged: true },
      { date: "2026-03-08", value: null, tagged: true },
      { date: "2026-03-09", value: 72, tagged: true },
      { date: "2026-03-10", value: 60, tagged: false }
    ])
    const withoutRow = buildCalendarSeries(
      [
        { date: "2026-03-07", value: 70, tagged: true },
        { date: "2026-03-09", value: 72, tagged: true },
        { date: "2026-03-10", value: 60, tagged: false }
      ],
      ["2026-03-07", "2026-03-08", "2026-03-09", "2026-03-01", "2026-03-12"]
    )
    // Tag days outside the rows' span neither widen the calendar nor add
    // scores.
    expect(withoutRow).toEqual(withEmptyRow)
  })
})

describe("normalPValueFromZ", () => {
  it("matches the textbook two-sided tail probabilities", () => {
    expect(normalPValueFromZ(0)).toBeCloseTo(1, 6)
    expect(normalPValueFromZ(1.959964)).toBeCloseTo(0.05, 5)
    expect(normalPValueFromZ(1.3)).toBeCloseTo(0.1936, 4)
    expect(normalPValueFromZ(2.575829)).toBeCloseTo(0.01, 5)
  })

  it("is symmetric in the sign of the effect", () => {
    expect(normalPValueFromZ(-2.4)).toBe(normalPValueFromZ(2.4))
  })

  it("stays inside the unit interval and rejects non-finite input", () => {
    expect(normalPValueFromZ(40)).toBeGreaterThanOrEqual(0)
    expect(normalPValueFromZ(40)).toBeLessThan(1e-6)
    expect(normalPValueFromZ(Number.NaN)).toBeNull()
    expect(normalPValueFromZ(Number.POSITIVE_INFINITY)).toBeNull()
  })
})

describe("benjaminiHochberg", () => {
  it("matches a hand-worked example", () => {
    // Sorted p: 0.01, 0.02, 0.03, 0.04, 0.05 with m = 5.
    // Raw q by rank: 0.05, 0.05, 0.05, 0.05, 0.05.
    const qValues = benjaminiHochberg([0.01, 0.02, 0.03, 0.04, 0.05])
    for (const q of qValues) expect(q).toBeCloseTo(0.05, 10)
  })

  it("applies the step-up with the monotonicity fix", () => {
    // p = [0.005, 0.011, 0.02, 0.8], m = 4: raw q by rank are
    // [0.02, 0.022, 0.0267, 0.8]. The running minimum walks from the
    // largest rank down: q4 = 0.8, q3 = min(0.0267, 0.8) = 0.0267,
    // q2 = min(0.022, 0.0267) = 0.022, q1 = min(0.02, 0.022) = 0.02.
    const qValues = benjaminiHochberg([0.005, 0.011, 0.02, 0.8]) as number[]
    expect(qValues[0]).toBeCloseTo(0.02, 10)
    expect(qValues[1]).toBeCloseTo(0.022, 10)
    expect(qValues[2]).toBeCloseTo((0.02 * 4) / 3, 10)
    expect(qValues[3]).toBeCloseTo(0.8, 10)
    // Monotone in p.
    for (let i = 1; i < qValues.length; i += 1) {
      expect(qValues[i]).toBeGreaterThanOrEqual(qValues[i - 1])
    }
  })

  it("keeps q-values within [p, 1]", () => {
    const pValues = [0.001, 0.2, 0.5, 0.9, 0.99]
    const qValues = benjaminiHochberg(pValues) as number[]
    for (let i = 0; i < pValues.length; i += 1) {
      expect(qValues[i]).toBeGreaterThanOrEqual(pValues[i])
      expect(qValues[i]).toBeLessThanOrEqual(1)
    }
  })

  it("passes nulls through without counting them in the family", () => {
    const qValues = benjaminiHochberg([0.01, null, 0.04])
    expect(qValues[1]).toBeNull()
    // m = 2, so q1 = 0.01 * 2 / 1 = 0.02 and q2 = 0.04.
    expect(qValues[0]).toBeCloseTo(0.02, 10)
    expect(qValues[2]).toBeCloseTo(0.04, 10)
  })

  it("returns all nulls for an all-null family", () => {
    expect(benjaminiHochberg([null, null])).toEqual([null, null])
    expect(benjaminiHochberg([])).toEqual([])
  })

  it("is the identity for a single test", () => {
    expect(benjaminiHochberg([0.037])).toEqual([0.037])
  })
})

describe("confidence mapping", () => {
  it("requires both a small p and enough days for high", () => {
    expect(confidenceFromPValue(0.01, 10, 20)).toBe("high")
    expect(confidenceFromPValue(0.01, 9, 20)).toBe("medium")
    expect(confidenceFromPValue(0.01, 10, 19)).toBe("medium")
    expect(confidenceFromPValue(0.06, 10, 20)).toBe("medium")
  })

  it("falls to low on weak evidence or thin data", () => {
    expect(confidenceFromPValue(0.2, 50, 200)).toBe("low")
    expect(confidenceFromPValue(0.01, 4, 200)).toBe("low")
    expect(confidenceFromPValue(0.1, 5, 9)).toBe("low")
    expect(confidenceFromPValue(null, 50, 200)).toBe("low")
  })

  it("maps effect-to-se ratios with the same day gates", () => {
    expect(confidenceFromEffectSe(5, 2, 10, 20)).toBe("high")
    expect(confidenceFromEffectSe(-5, 2, 10, 20)).toBe("high")
    expect(confidenceFromEffectSe(3, 2, 10, 20)).toBe("medium")
    expect(confidenceFromEffectSe(1, 2, 10, 20)).toBe("low")
    expect(confidenceFromEffectSe(5, 2, 4, 20)).toBe("low")
    expect(confidenceFromEffectSe(Number.NaN, 2, 10, 20)).toBe("low")
  })

  it("uses the same p cuts as confidenceFromPValue", () => {
    // z = 1.97 and 1.95 straddle p = 0.05; z = 1.45 and 1.42 straddle 0.15.
    expect(confidenceFromEffectSe(1.97, 1, 10, 20)).toBe("high")
    expect(confidenceFromEffectSe(1.95, 1, 10, 20)).toBe("medium")
    expect(confidenceFromEffectSe(1.45, 1, 10, 20)).toBe("medium")
    // The old z > 1.3 cut called this medium although p is about 0.17.
    expect(confidenceFromEffectSe(1.35, 1, 10, 20)).toBe("low")
  })

  it("promotes a pinned-down effect (zero SE) instead of downgrading it", () => {
    // A non-zero effect with zero standard error is maximally significant,
    // the same direction the p-value path takes as p approaches zero.
    expect(confidenceFromEffectSe(5, 0, 10, 20)).toBe("high")
    // The count gate still applies to the promoted strength.
    expect(confidenceFromEffectSe(5, 0, 6, 12)).toBe("medium")
    expect(confidenceFromEffectSe(5, 0, 4, 20)).toBe("low")
    // A zero effect with zero error carries no signal, and a negative
    // (nonsensical) standard error stays low.
    expect(confidenceFromEffectSe(0, 0, 10, 20)).toBe("low")
    expect(confidenceFromEffectSe(5, -1, 10, 20)).toBe("low")
  })
})

describe("blockPermutationTestSteps", () => {
  it("pauses during long tests and returns the one-shot result", () => {
    const rng = createSeededRng(21)
    const values = Array.from({ length: 400 }, () => 70 + rng() * 10)
    const tagged = values.map((_, index) => index % 3 === 0)
    // A real gap, so early stopping does not end the test after a few draws.
    tagged.forEach((isTagged, index) => {
      if (isTagged) values[index] += 4
    })
    const options = { resamples: 1000, seed: 5 }
    const steps = blockPermutationTestSteps(values, tagged, options)
    let pauses = 0
    let step = steps.next()
    while (!step.done) {
      pauses += 1
      step = steps.next()
    }
    expect(pauses).toBeGreaterThanOrEqual(4)
    expect(step.value).toEqual(blockPermutationTestDelta(values, tagged, options))
  })
})

describe("excluded untagged days (#56)", () => {
  // Year-long history where only some days carry any tag; with the
  // exclude-untagged setting those are the only rows. The tested tag is on
  // 40% of them.
  function simulate(seed: number, effect: number, anyTagShare: number) {
    const rng = createSeededRng(seed)
    const rows: Array<{ date: string; value: number; tagged: boolean }> = []
    const start = Date.UTC(2025, 0, 1)
    for (let day = 0; day < 365; day += 1) {
      if (rng() >= anyTagShare) continue
      const tagged = rng() < 0.4
      // Box-Muller normal noise, SD 7.
      const noise =
        Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng()) * 7
      rows.push({
        date: new Date(start + day * 86_400_000).toISOString().slice(0, 10),
        value: 80 + noise + (tagged ? effect : 0),
        tagged
      })
    }
    return rows
  }

  function rejectionRate(effect: number, compact: boolean, runs: number) {
    let rejected = 0
    for (let run = 0; run < runs; run += 1) {
      const series = buildCalendarSeries(simulate(run + 1, effect, 0.3), undefined, {
        compact
      })
      const test = blockPermutationTestDelta(series.values, series.tagged, {
        resamples: 400,
        seed: run + 1
      })
      if (test && test.pValue < 0.05) rejected += 1
    }
    return rejected / runs
  }

  it("keeps the nominal null rate when excluded days are left off the calendar", () => {
    expect(rejectionRate(0, true, 150)).toBeLessThan(0.1)
  })

  it("recovers the power that gaps for excluded days drained", () => {
    const gaps = rejectionRate(-4, false, 60)
    const compact = rejectionRate(-4, true, 60)
    expect(compact).toBeGreaterThan(0.65)
    expect(compact).toBeGreaterThan(gaps + 0.2)
  })

  it("lays known days side by side and keeps unscored rows as gaps", () => {
    const series = buildCalendarSeries(
      [
        { date: "2026-01-01", value: 1, tagged: true },
        { date: "2026-01-05", value: null, tagged: false },
        { date: "2026-01-09", value: 3, tagged: false }
      ],
      ["2026-01-07"],
      { compact: true }
    )
    expect(series.values.map((value) => (Number.isNaN(value) ? null : value))).toEqual([
      1,
      null,
      null,
      3
    ])
    expect(series.tagged).toEqual([true, false, true, false])
  })

  it("does not count a draw with no scored tagged day as a hit", () => {
    // Only the first ten calendar days are scored; the tag sits on five of
    // them with a large gap. Most rotations move every tagged day onto the
    // unscored stretch, which used to count as hits and push p toward 1.
    const values = Array.from({ length: 200 }, (_, index) =>
      index < 10 ? (index < 5 ? 90 : 70) + (index % 2) : Number.NaN
    )
    const tagged = values.map((_, index) => index < 5)
    const test = blockPermutationTestDelta(values, tagged, {
      blockLength: 1,
      resamples: 2000,
      seed: 3
    })!
    expect(test.resamples).toBeLessThan(2000)
    expect(test.pValue).toBeLessThan(0.05)
  })
})
