import { describe, expect, it } from "vitest"

import type { DailyMetricRow, TagEntryRow } from "../db/types"
import { calculateTagCorrelations } from "./correlations"
import {
  calculateInsightConfidence,
  type InsightConfidenceModel
} from "./insightConfidence"
import { getAdjustedTagInsights, getDiscoveryImpact } from "./insightRanking"
import { calculateOptimalDay } from "./optimal"
import { createSeededRng } from "./stats"
import {
  adjustedHeadlineEffect,
  calculateTagEffects,
  modelPValue,
  pooledSteadyStateConfidence,
  summedEffectConfidence,
  type TagEffectsModel
} from "./tagEffects"
import { isoDate, tagRow, withSteadyState } from "./testHelpers"

// Reproductions from the model-inference issues, with synthetic data only.

function gaussian(rng: () => number) {
  return (
    Math.sqrt(-2 * Math.log(Math.max(1e-12, rng()))) *
    Math.cos(2 * Math.PI * rng())
  )
}

function sleepDay(date: string, sleepScore: number | null): DailyMetricRow {
  return { date, sleepScore, readinessScore: null, activityScore: null } as DailyMetricRow
}

// An observed-confidence result marking the given "tag-metric" pairs as
// significant, for the Optimal conflict guard.
function significantObserved(keys: string[]): InsightConfidenceModel {
  return {
    results: new Map(
      keys.map((key) => [
        key,
        { level: "high", pValue: 0.001, qValue: 0.01, taggedCount: 30, untaggedCount: 90 }
      ])
    ),
    familySize: keys.length
  }
}

describe("unidentifiable contrasts (#11)", () => {
  it("gives no confidence to a tag that only ever falls on Mondays", () => {
    const rng = createSeededRng(42)
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let index = 0; index < 365; index += 1) {
      const date = isoDate(index)
      const monday = new Date(`${date}T12:00:00`).getDay() === 1
      metrics.push(sleepDay(date, 70 + (monday ? 10 : 0) + (rng() - 0.5) * 2))
      if (monday) tags.push(tagRow(date, "gym"))
    }

    const gym = calculateTagEffects(metrics, tags, "sleepScore")!.effects.get("gym")!

    expect(gym.sameDayIdentifiable).toBe(false)
    expect(gym.sameDayConfidence).toBe("low")
    expect(gym.confoundedWith).toContain("Mondays")
    expect(adjustedHeadlineEffect(gym)).toBeNull()
  })

  it("does not credit either of two always-paired tags individually", () => {
    const rng = createSeededRng(51)
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let index = 0; index < 365; index += 1) {
      const date = isoDate(index)
      const tagged = index % 4 === 0
      metrics.push(sleepDay(date, 70 + (tagged ? 10 : 0) + (rng() - 0.5) * 2))
      if (tagged) tags.push(tagRow(date, "real"), tagRow(date, "passenger"))
      tags.push(tagRow(date, "anchor"))
    }

    const model = calculateTagEffects(metrics, tags, "sleepScore")!

    for (const tag of ["real", "passenger"]) {
      const effect = model.effects.get(tag)!
      expect(effect.sameDayIdentifiable).toBe(false)
      expect(effect.sameDayConfidence).toBe("low")
      expect(effect.steadyStateConfidence).toBeNull()
    }
    expect(model.effects.get("real")!.confoundedWith).toContain("passenger")
  })
})

describe("serially correlated errors (#12)", () => {
  it("keeps persistent null histories near the rate of independent ones", () => {
    // The issue's experiment: an AR(0.9) score and a streaky tag that are
    // independent by construction. Independent-error covariance gave about a
    // third of these fits a High coefficient.
    const highFits = (phi: number) => {
      let high = 0
      for (let replicate = 0; replicate < 150; replicate += 1) {
        const rngTag = createSeededRng(1000 + replicate)
        const rngOutcome = createSeededRng(9000 + replicate)
        let x = rngTag() < 0.5 ? 1 : 0
        let y = gaussian(rngOutcome)
        const metrics: DailyMetricRow[] = []
        const tags: TagEntryRow[] = []
        for (let index = -200; index < 365; index += 1) {
          if (rngTag() < 0.05) x = 1 - x
          y = phi * y + Math.sqrt(1 - phi * phi) * gaussian(rngOutcome)
          if (index < 0) continue
          const date = isoDate(index)
          metrics.push(sleepDay(date, 70 + 5 * y))
          tags.push(tagRow(date, "anchor"))
          if (x === 1) tags.push(tagRow(date, "habit"))
        }
        const habit = calculateTagEffects(metrics, tags, "sleepScore")?.effects.get(
          "habit"
        )
        if (habit?.sameDayConfidence === "high" || habit?.nextDayConfidence === "high") {
          high += 1
        }
      }
      return high / 150
    }

    // Within 8 points of the rate on independent days (phi = 0), and far
    // from the roughly one in three the independent-errors covariance gave.
    const persistent = highFits(0.9)
    expect(persistent).toBeLessThan(0.15)
    expect(Math.abs(persistent - highFits(0))).toBeLessThan(0.08)
  })
})

describe("fixed-b p-values at every level (#49)", () => {
  it("holds the 5% and 15% levels on persistent null histories", () => {
    // AR(0.8) score and a tag that keeps its state with probability 0.8,
    // independent by construction. Checks the steady-state p-value rate
    // at both levels a badge uses, not only how often High appears.
    const runs = 300
    let below05 = 0
    let below15 = 0
    let fitted = 0
    for (let run = 0; run < runs; run += 1) {
      const rng = createSeededRng(run * 7 + 3)
      const metrics: DailyMetricRow[] = []
      const tags: TagEntryRow[] = []
      let noise = gaussian(rng)
      let on = rng() < 0.3
      for (let index = 0; index < 365; index += 1) {
        noise = 0.8 * noise + 0.6 * gaussian(rng)
        if (rng() > 0.8) on = !on
        const date = isoDate(index)
        metrics.push(sleepDay(date, 75 + 7 * noise))
        if (on || index === 0 || index === 364) tags.push(tagRow(date, "habit"))
      }
      const pValue = calculateTagEffects(metrics, tags, "sleepScore")?.effects.get(
        "habit"
      )?.steadyStatePValue
      if (pValue == null) continue
      fitted += 1
      if (pValue < 0.05) below05 += 1
      if (pValue < 0.15) below15 += 1
    }
    expect(fitted).toBeGreaterThan(250)
    expect(below05 / fitted).toBeLessThan(0.08)
    expect(below15 / fitted).toBeLessThan(0.21)
  })
})

describe("steady-state contrast (#14) and its multiplicity (#15)", () => {
  it("tests the full same-day plus next-day contrast instead of dropping a component", () => {
    // True repeated-routine effect: +5 today, -5 tomorrow, so zero.
    const rng = createSeededRng(139)
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    let x = 0
    let previous = 0
    for (let index = 0; index < 180; index += 1) {
      if (rng() < 0.06) x = 1 - x
      const date = isoDate(index)
      metrics.push(sleepDay(date, 70 + 5 * x - 5 * previous + gaussian(rng) * 5))
      tags.push(tagRow(date, "anchor"))
      if (x === 1) tags.push(tagRow(date, "habit"))
      previous = x
    }

    const model = calculateTagEffects(metrics, tags, "sleepScore")!
    const habit = model.effects.get("habit")!

    expect(habit.steadyStateEffect).toBeCloseTo(
      (habit.sameDayEffect ?? 0) + (habit.nextDayEffect ?? 0),
      10
    )
    expect(habit.steadyStateConfidence).not.toBe("high")
    const headline = adjustedHeadlineEffect(habit)
    expect(headline === null || headline === habit.steadyStateEffect).toBe(true)
  })

  it("does not promote a noise tag to a High model card", () => {
    const rng = createSeededRng(1)
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let index = 0; index < 300; index += 1) {
      const date = isoDate(index)
      metrics.push(sleepDay(date, 70 + gaussian(rng) * 7))
      tags.push(tagRow(date, "anchor"))
      for (let tag = 0; tag < 24; tag += 1) {
        if (rng() < 0.2) tags.push(tagRow(date, `noise${tag}`))
      }
    }

    const model = calculateTagEffects(metrics, tags, "sleepScore")!
    const cards = getAdjustedTagInsights(
      { sleepScore: model, readinessScore: null },
      calculateTagCorrelations(metrics, tags),
      calculateInsightConfidence(metrics, tags)
    )

    for (const effect of model.effects.values()) {
      expect(effect.steadyStateConfidence).not.toBe("high")
    }
    for (const card of [...cards.rewarding, ...cards.concerning]) {
      expect(card.adjustedConfidence).not.toBe("high")
    }
  })
})

describe("power of the steady-state badge (#104)", () => {
  // One tag with a large effect, three with a moderate one, and eight without
  // any, on persistent scores. `carryOver` is the next-day share of each effect.
  function badgeRates(carryOver: number, histories = 40) {
    const effects = [6, -2, 2, -2, 0, 0, 0, 0, 0, 0, 0, 0]
    let found = 0
    let falseBadges = 0

    for (let history = 0; history < histories; history += 1) {
      const rng = createSeededRng(5000 + history)
      const metrics: DailyMetricRow[] = []
      const tags: TagEntryRow[] = []
      let noise = 0
      let previous = effects.map(() => 0)

      for (let index = 0; index < 365; index += 1) {
        const date = isoDate(index)
        const today = effects.map((effect, tag) => {
          if (rng() >= 0.15 + (tag % 4) * 0.1) return 0
          tags.push(tagRow(date, `tag${tag}`))
          return effect
        })
        noise = 0.6 * noise + gaussian(rng) * 5
        metrics.push(
          sleepDay(
            date,
            today.reduce((sum, effect) => sum + effect, 78 + noise) +
              previous.reduce((sum, effect) => sum + effect * carryOver, 0)
          )
        )
        previous = today
      }

      const model = calculateTagEffects(metrics, tags, "sleepScore")!
      effects.forEach((effect, tag) => {
        if (model.effects.get(`tag${tag}`)!.steadyStateConfidence === "low") return
        if (effect === 0) falseBadges += 1
        else found += 1
      })
    }

    return { found: found / (4 * histories), falseBadges: falseBadges / (8 * histories) }
  }

  it("finds more of the effects that have no next-day part", () => {
    const rates = badgeRates(0)

    // The contrast on its own finds 39% of them.
    expect(rates.found).toBeGreaterThan(0.45)
    expect(rates.falseBadges).toBeLessThan(0.08)
  })

  it.each([
    [0, true],
    [0.5, false]
  ])("adds the same-day test only with enough next days (missing: %s)", (missing, combines) => {
    let combined = 0

    for (let history = 0; history < 10; history += 1) {
      const rng = createSeededRng(300 + history)
      const metrics: DailyMetricRow[] = []
      const tags: TagEntryRow[] = []
      let previous = false

      for (let index = 0; index < 365; index += 1) {
        const date = isoDate(index)
        const tagged = rng() < 0.2
        const isMissing = previous && rng() < missing
        const score = 78 + gaussian(rng) * 4 + (tagged ? 3 : 0)

        if (tagged) tags.push(tagRow(date, "sauna"))
        metrics.push(sleepDay(date, isMissing ? null : score))
        previous = tagged
      }

      const model = calculateTagEffects(metrics, tags, "sleepScore")!
      const effect = model.effects.get("sauna")!
      const contrast = modelPValue(
        model,
        effect.steadyStateTestEffect! / effect.steadyStateStandardError!
      )!

      if (Math.abs(effect.steadyStatePValue! - contrast) > 1e-9) combined += 1
    }

    if (combines) expect(combined).toBeGreaterThan(0)
    else expect(combined).toBe(0)
  })

  it("does not badge effects that the next day cancels", () => {
    const rates = badgeRates(-1)

    expect(rates.found).toBeLessThan(0.1)
    expect(rates.falseBadges).toBeLessThan(0.08)
  })
})

describe("one badge per quantity (#25)", () => {
  it("rates the card and the detail Steady state row from the model's own counts", () => {
    const rng = createSeededRng(7)
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    const habitDays = new Set<number>()
    for (let index = 3; index < 200; index += 16) habitDays.add(index)
    let nulled = 0
    for (let index = 0; index < 200; index += 1) {
      const date = isoDate(index)
      const habit = habitDays.has(index)
      let score: number | null =
        70 + (habit ? 12 : 0) + (habitDays.has(index - 1) ? 12 : 0) + (rng() - 0.5) * 2
      if (habit && nulled < 4) {
        score = null
        nulled += 1
      }
      metrics.push({ ...sleepDay(date, score), readinessScore: 70 } as DailyMetricRow)
      tags.push(tagRow(date, "anchor"))
      if (habit) tags.push(tagRow(date, "habit"))
    }

    const model = calculateTagEffects(metrics, tags, "sleepScore")!
    const habit = model.effects.get("habit")!
    const cards = getAdjustedTagInsights(
      { sleepScore: model, readinessScore: null },
      calculateTagCorrelations(metrics, tags),
      calculateInsightConfidence(metrics, tags)
    )
    const card = cards.rewarding.find((insight) => insight.tag === "habit")

    // The model saw 9 of the 13 habit days; 9 tagged days cannot reach High.
    expect(habit.daysWithTag).toBe(9)
    expect(summedEffectConfidence(model, "habit")).not.toBe("high")
    expect(card?.adjustedConfidence).toBe(summedEffectConfidence(model, "habit"))
  })
})

describe("Optimal frequency scaling (#8)", () => {
  it("uses the score's own observations for the absence share", () => {
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let index = 0; index < 100; index += 1) {
      const date = isoDate(index)
      metrics.push(sleepDay(date, index < 20 ? 90 : 70))
      if (index < 20) tags.push(tagRow(date, "tea"))
    }
    const model: TagEffectsModel = {
      metric: "sleepScore",
      effects: new Map([
        [
          "tea",
          {
            tag: "tea",
            daysWithTag: 20,
            sameDayEffect: 10,
            sameDayConfidence: "high",
            sameDayStandardError: 1,
            sameDayIndex: 0,
            nextDayEffect: null,
            nextDayConfidence: null,
            nextDayStandardError: null,
            nextDayIndex: null,
            sameDayIdentifiable: true,
            nextDayIdentifiable: true,
            confoundedWith: [],
            steadyStateEffect: 10,
            steadyStateStandardError: 1,
            steadyStateConfidence: "high",
            steadyStatePValue: 0.001,
            steadyStateSupport: { tagged: 20, comparison: 80 }
          }
        ]
      ]),
      modeledDays: 100,
      untaggedDays: 80,
      lambda: 4,
      covariance: [[1]]
    }
    const contribution = (rows: DailyMetricRow[], rowTags: TagEntryRow[]) =>
      calculateOptimalDay(rows, rowTags, {
        target: "sleep",
        includedTags: ["tea"],
        adjustedModels: { sleepScore: model }
      }).contributions.find((row) => row.tag === "tea")?.deltas.sleepScore

    const before = contribution(metrics, tags)
    const extraRows: DailyMetricRow[] = []
    const extraTags: TagEntryRow[] = []
    for (let index = 100; index < 1000; index += 1) {
      const date = isoDate(index)
      extraRows.push({ ...sleepDay(date, null), readinessScore: 75 } as DailyMetricRow)
      if (index < 900) extraTags.push(tagRow(date, "tea"))
    }

    expect(before).toBe(8)
    expect(contribution([...metrics, ...extraRows], [...tags, ...extraTags])).toBe(before)
  })
})

describe("review follow-ups", () => {
  it("fits across a daylight saving change without fractional day numbers", () => {
    const originalTimezone = process.env.TZ
    process.env.TZ = "America/New_York"
    try {
      const rng = createSeededRng(4)
      const metrics: DailyMetricRow[] = []
      const tags: TagEntryRow[] = []
      for (let index = 0; index < 120; index += 1) {
        const date = isoDate(index, "2026-02-01")
        const tagged = rng() < 0.3
        metrics.push(sleepDay(date, 70 + (tagged ? 6 : 0) + gaussian(rng) * 3))
        if (tagged) tags.push(tagRow(date, "sauna"))
      }

      const model = calculateTagEffects(metrics, tags, "sleepScore")

      expect(Number.isFinite(model?.effects.get("sauna")?.steadyStateEffect)).toBe(true)
    } finally {
      restoreTimezone(originalTimezone)
    }
  })

  it("judges a lag-only steady state by its next-day support", () => {
    // Tagged only on the last day before every gap in the scores, so the
    // tag days themselves are unscored but the following days are scored.
    const rng = createSeededRng(9)
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let index = 0; index < 200; index += 1) {
      const date = isoDate(index)
      const tagDay = index % 5 === 0
      const afterTag = index % 5 === 1
      metrics.push(sleepDay(date, tagDay ? null : 70 + (afterTag ? 8 : 0) + gaussian(rng)))
      if (tagDay) tags.push(tagRow(date, "late run"))
      tags.push(tagRow(date, "anchor"))
    }

    const effect = calculateTagEffects(metrics, tags, "sleepScore")!.effects.get("late run")!

    expect(effect.sameDayEffect).toBeNull()
    expect(effect.nextDayEffect).not.toBeNull()
    expect(effect.steadyStateConfidence).toBe("high")
    expect(adjustedHeadlineEffect(effect)).toBeCloseTo(effect.nextDayEffect!, 10)
  })
})

function restoreTimezone(original: string | undefined) {
  if (original === undefined) {
    delete process.env.TZ
  } else {
    process.env.TZ = original
  }
}

describe("second review follow-ups", () => {
  it("keeps consecutive dates one day apart across London's spring change", () => {
    const original = process.env.TZ
    process.env.TZ = "Europe/London"
    try {
      const metrics: DailyMetricRow[] = []
      const tags: TagEntryRow[] = []
      const rng = createSeededRng(21)
      for (let index = 0; index < 90; index += 1) {
        const date = isoDate(index, "2026-02-15")
        const tagged = rng() < 0.3
        metrics.push(sleepDay(date, 70 + (tagged ? 4 : 0) + gaussian(rng) * 3))
        if (tagged) tags.push(tagRow(date, "sauna"))
      }
      const rowDays: number[] = []
      calculateTagEffects(metrics, tags, "sleepScore", {
        onFit: (input) => rowDays.push(...input.rowDays)
      })
      const march28 = metrics.findIndex((day) => day.date === "2026-03-28")
      expect(rowDays[march28 + 1] - rowDays[march28]).toBe(1)
    } finally {
      restoreTimezone(original)
    }
  })

  it("scales a lag-only Optimal contribution by the days that follow no tag", () => {
    const rng = createSeededRng(9)
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let index = 0; index < 200; index += 1) {
      const date = isoDate(index)
      const tagDay = index % 5 === 0
      metrics.push(
        sleepDay(date, tagDay ? null : 70 + (index % 5 === 1 ? 8 : 0) + gaussian(rng))
      )
      if (tagDay) tags.push(tagRow(date, "late run"))
      tags.push(tagRow(date, "anchor"))
    }
    const model = calculateTagEffects(metrics, tags, "sleepScore")!
    const effect = model.effects.get("late run")!
    const row = calculateOptimalDay(metrics, tags, {
      target: "sleep",
      includedTags: ["late run"],
      adjustedModels: { sleepScore: model }
    }).contributions.find((candidate) => candidate.tag === "late run")

    // 40 of the 160 scored days follow a tag day, so 75% of the lag
    // coefficient is new relative to the baseline.
    expect(row?.deltas.sleepScore).toBeCloseTo(0.75 * effect.nextDayEffect!, 1)
  })

  it("keeps the weighted Optimal contribution from reversing a solid observed gap", () => {
    // Scores exist only on even days, and 80% of them carry the tag, so the
    // same-day share is 0.2 while no scored day follows a tag day (share 1).
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let index = 0; index < 200; index += 1) {
      const date = isoDate(index)
      const scored = index % 2 === 0
      const tagged = scored && index % 10 !== 0
      metrics.push(sleepDay(date, scored ? (tagged ? 85 : 70) : null))
      if (tagged) tags.push(tagRow(date, "tea"))
    }
    const model: TagEffectsModel = {
      metric: "sleepScore",
      effects: new Map([
        [
          "tea",
          {
            tag: "tea",
            ...withSteadyState({
              daysWithTag: 80,
              sameDayEffect: 20,
              sameDayConfidence: "high",
              nextDayEffect: -10,
              nextDayConfidence: "high",
              steadyStateEffect: 10
            }),
            sameDayStandardError: 1,
            sameDayIndex: 0,
            nextDayStandardError: 1,
            nextDayIndex: 1,
            sameDayIdentifiable: true,
            nextDayIdentifiable: true,
            confoundedWith: []
          }
        ]
      ]),
      modeledDays: 100,
      untaggedDays: 20,
      lambda: 4,
      covariance: [
        [1, 0],
        [0, 1]
      ]
    }
    const result = calculateOptimalDay(metrics, tags, {
      target: "sleep",
      includedTags: ["tea"],
      adjustedModels: { sleepScore: model },
      observedConfidence: { sleepScore: significantObserved(["tea-sleepScore"]) }
    })
    const row = [...result.contributions, ...result.otherEligibleTags].find(
      (candidate) => candidate.tag === "tea"
    )

    // 20 * 0.2 - 10 * 1 = -6 would reverse the +3 observed gap.
    expect(row?.deltas.sleepScore).toBeCloseTo(3, 5)
  })

  it("gives inseparable tags no observed fallback in Optimal", () => {
    const rng = createSeededRng(5)
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let index = 0; index < 200; index += 1) {
      const date = isoDate(index)
      const together = index % 4 === 0
      metrics.push(sleepDay(date, 70 + (together ? 9 : 0) + gaussian(rng)))
      if (together) tags.push(tagRow(date, "wine"), tagRow(date, "party"))
      tags.push(tagRow(date, "anchor"))
    }
    // The case that reached the conflict fallback: unidentifiable shares
    // that oppose a strong observed gap would each have received it.
    const fitted = calculateTagEffects(metrics, tags, "sleepScore")!
    const model = {
      ...fitted,
      effects: new Map(
        [...fitted.effects].map(([tag, effect]) => [
          tag,
          tag === "anchor" ? effect : { ...effect, sameDayEffect: -3, nextDayEffect: null }
        ])
      )
    }
    expect(fitted.effects.get("wine")?.sameDayIdentifiable).toBe(false)
    const result = calculateOptimalDay(metrics, tags, {
      target: "sleep",
      adjustedModels: { sleepScore: model }
    })

    for (const tag of ["wine", "party"]) {
      const row = [...result.contributions, ...result.otherEligibleTags].find(
        (candidate) => candidate.tag === tag
      )
      expect(row?.deltas.sleepScore ?? null).toBeNull()
    }
  })

  it("corrects card badges across both score models", () => {
    const effectWith = (tag: string, pValue: number) => ({
      tag,
      daysWithTag: 40,
      sameDayEffect: 5,
      sameDayConfidence: "high" as const,
      sameDayStandardError: 1,
      sameDayIndex: 0,
      nextDayEffect: null,
      nextDayConfidence: null,
      nextDayStandardError: null,
      nextDayIndex: null,
      sameDayIdentifiable: true,
      nextDayIdentifiable: true,
      confoundedWith: [],
      steadyStateEffect: 5,
      steadyStateStandardError: 1,
      steadyStateConfidence: (pValue < 0.05 ? "high" : "low") as "high" | "low",
      steadyStatePValue: pValue,
      steadyStateSupport: { tagged: 40, comparison: 160 }
    })
    const modelWith = (metric: "sleepScore" | "readinessScore", tag: string, p: number) => ({
      metric,
      effects: new Map([[tag, effectWith(tag, p)]]),
      modeledDays: 200,
      untaggedDays: 0,
      lambda: 4,
      covariance: [[1]]
    })
    // The review's example: p = .04 alone stays High in its own model, but
    // its q-value across the pooled pair is .08.
    const levels = pooledSteadyStateConfidence([
      modelWith("sleepScore", "tea", 0.04),
      modelWith("readinessScore", "nap", 0.9)
    ])

    expect(levels.get("sleepScore:tea")).toBe("medium")
    expect(levels.get("readinessScore:nap")).toBe("low")
  })
})

describe("third review follow-ups", () => {
  // One tag per score model, each on its own every-fourth day, so the
  // cards, discoveries, and Optimal all see the same two contrasts.
  function pooledCase() {
    const rng = createSeededRng(21)
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let index = 0; index < 200; index += 1) {
      const date = isoDate(index)
      const tea = index % 4 === 0
      const nap = index % 4 === 2
      metrics.push({
        date,
        sleepScore: 70 + (tea ? 5 : 0) + gaussian(rng),
        readinessScore: 70 + gaussian(rng),
        activityScore: null
      } as DailyMetricRow)
      if (tea) tags.push(tagRow(date, "tea"))
      if (nap) tags.push(tagRow(date, "nap"))
    }
    const effectWith = (
      tag: string,
      pValue: number,
      sameDayEffect: number,
      sameDayStandardError: number
    ) => ({
      tag,
      daysWithTag: 50,
      sameDayEffect,
      sameDayConfidence: "high" as const,
      sameDayStandardError,
      sameDayIndex: 0,
      nextDayEffect: null,
      nextDayConfidence: null,
      nextDayStandardError: null,
      nextDayIndex: null,
      sameDayIdentifiable: true,
      nextDayIdentifiable: true,
      confoundedWith: [],
      steadyStateEffect: sameDayEffect,
      steadyStateStandardError: sameDayStandardError,
      // Each model's own one-member family: p is its q.
      steadyStateConfidence: (pValue < 0.05 ? "high" : "low") as "high" | "low",
      steadyStatePValue: pValue,
      steadyStateSupport: { tagged: 50, comparison: 150 }
    })
    const modelWith = (
      metric: "sleepScore" | "readinessScore",
      effect: ReturnType<typeof effectWith>
    ): TagEffectsModel => ({
      metric,
      effects: new Map([[effect.tag, effect]]),
      modeledDays: 200,
      untaggedDays: 0,
      lambda: 4,
      covariance: [[effect.sameDayStandardError ** 2]]
    })
    // p = .04 is High in the sleep model alone but Medium (q = .08) once
    // corrected with the readiness contrast, the family the cards use.
    const models = {
      sleepScore: modelWith("sleepScore", effectWith("tea", 0.04, 4, 4 / 2.054)),
      readinessScore: modelWith("readinessScore", effectWith("nap", 0.9, 0.2, 1.6))
    }
    return { metrics, tags, models }
  }

  it("gives discoveries and Optimal the pooled badge the cards show", () => {
    const { metrics, tags, models } = pooledCase()
    expect(models.sleepScore.effects.get("tea")?.steadyStateConfidence).toBe("high")
    const correlations = calculateTagCorrelations(metrics, tags)
    const cards = getAdjustedTagInsights(models, correlations, null)
    const card = [...cards.rewarding, ...cards.concerning].find(
      (insight) => insight.tag === "tea" && insight.metric === "sleepScore"
    )
    expect(card?.adjustedConfidence).toBe("medium")

    const discovery = getDiscoveryImpact(
      correlations.find((item) => item.tag === "tea"),
      models,
      null
    )
    expect(discovery?.evidence).toBe("adjusted")
    expect(discovery?.confidence).toBe("medium")

    const result = calculateOptimalDay(metrics, tags, {
      target: "sleep",
      includedTags: ["tea"],
      adjustedModels: models
    })
    const row = [...result.contributions, ...result.otherEligibleTags].find(
      (candidate) => candidate.tag === "tea"
    )
    // A same-day-only contribution is one rescaled coefficient, so its
    // z-score and badge are the card's.
    expect(row?.deltas.sleepScore).toBeCloseTo(0.75 * 4, 1)
    expect(row?.confidences.sleepScore).toBe("medium")
  })

  it("keeps a contribution its shares make imprecise from borrowing the steady-state badge", () => {
    // Scores exist only on even days and half of them carry the tag, so the
    // same-day share is 0.5 while no scored day follows a tag day (share 1).
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let index = 0; index < 200; index += 1) {
      const date = isoDate(index)
      const scored = index % 2 === 0
      const tagged = scored && index % 4 === 0
      metrics.push(sleepDay(date, scored ? 70 : null))
      if (tagged) tags.push(tagRow(date, "tea"))
    }
    // -10 today and +8 tomorrow sum to a tightly estimated -2 (strongly
    // anticorrelated components), but 0.5 * -10 + 8 = +3 has an error of
    // about 2.5 (p near .23), so the contribution Optimal would add is not
    // attested.
    const model: TagEffectsModel = {
      metric: "sleepScore",
      effects: new Map([
        [
          "tea",
          {
            tag: "tea",
            daysWithTag: 50,
            sameDayEffect: -10,
            sameDayConfidence: "high",
            sameDayStandardError: 5,
            sameDayIndex: 0,
            nextDayEffect: 8,
            nextDayConfidence: "high",
            nextDayStandardError: 5,
            nextDayIndex: 1,
            sameDayIdentifiable: true,
            nextDayIdentifiable: true,
            confoundedWith: [],
            steadyStateEffect: -2,
            steadyStateStandardError: Math.sqrt(0.2),
            steadyStateConfidence: "high",
            steadyStatePValue: 0.000008,
            steadyStateSupport: { tagged: 50, comparison: 50 }
          }
        ]
      ]),
      modeledDays: 100,
      untaggedDays: 50,
      lambda: 4,
      covariance: [
        [25, -24.9],
        [-24.9, 25]
      ]
    }
    const result = calculateOptimalDay(metrics, tags, {
      target: "sleep",
      includedTags: ["tea"],
      adjustedModels: { sleepScore: model }
    })
    const row = [...result.contributions, ...result.otherEligibleTags].find(
      (candidate) => candidate.tag === "tea"
    )

    expect(row?.deltas.sleepScore ?? null).toBeNull()
    expect(row?.confidences.sleepScore).not.toBe("high")
  })

  it("keeps a significant contribution when the steady-state p-value underflows to zero", () => {
    // The review's example: 20 and -8 with covariance -0.9 sum to z near 27,
    // whose p-value is exactly 0, while 0.5 * 20 - 8 = 2 still has p near
    // .0007 on its own error.
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let index = 0; index < 200; index += 1) {
      const date = isoDate(index)
      const scored = index % 2 === 0
      const tagged = scored && index % 4 === 0
      metrics.push(sleepDay(date, scored ? 70 : null))
      if (tagged) tags.push(tagRow(date, "tea"))
    }
    const model: TagEffectsModel = {
      metric: "sleepScore",
      effects: new Map([
        [
          "tea",
          {
            tag: "tea",
            daysWithTag: 50,
            sameDayEffect: 20,
            sameDayConfidence: "high",
            sameDayStandardError: 1,
            sameDayIndex: 0,
            nextDayEffect: -8,
            nextDayConfidence: "high",
            nextDayStandardError: 1,
            nextDayIndex: 1,
            sameDayIdentifiable: true,
            nextDayIdentifiable: true,
            confoundedWith: [],
            steadyStateEffect: 12,
            steadyStateStandardError: Math.sqrt(0.2),
            steadyStateConfidence: "high",
            steadyStatePValue: 0,
            steadyStateSupport: { tagged: 50, comparison: 50 }
          }
        ]
      ]),
      modeledDays: 100,
      untaggedDays: 50,
      lambda: 4,
      covariance: [
        [1, -0.9],
        [-0.9, 1]
      ]
    }
    const result = calculateOptimalDay(metrics, tags, {
      target: "sleep",
      includedTags: ["tea"],
      adjustedModels: { sleepScore: model }
    })
    const row = [...result.contributions, ...result.otherEligibleTags].find(
      (candidate) => candidate.tag === "tea"
    )

    expect(row?.deltas.sleepScore).toBeCloseTo(2, 5)
    expect(row?.confidences.sleepScore).toBe("high")
  })
})

describe("unpenalized controls (#58) and the lambda grid (#59)", () => {
  function weekday(date: string) {
    return new Date(`${date}T12:00:00`).getDay()
  }

  it("does not credit a weekend-heavy null tag with the weekend dip", () => {
    // Weekends score 5 lower; the tag has no effect but is logged on 70% of
    // weekend days and 10% of weekdays. Penalized weekday columns used to
    // hand it about -0.8 points and a medium+ badge in about 30% of fits.
    let total = 0
    let mediumOrHigh = 0
    const runs = 60
    for (let run = 0; run < runs; run += 1) {
      const rng = createSeededRng(run + 7)
      const metrics: DailyMetricRow[] = []
      const tags: TagEntryRow[] = []
      for (let index = 0; index < 180; index += 1) {
        const date = isoDate(index)
        const weekend = weekday(date) === 0 || weekday(date) === 6
        metrics.push(sleepDay(date, 75 - (weekend ? 5 : 0) + 5 * gaussian(rng)))
        if (rng() < (weekend ? 0.7 : 0.1)) tags.push(tagRow(date, "weekend"))
        if (rng() < 0.2) tags.push(tagRow(date, "other"))
      }
      const effect = calculateTagEffects(metrics, tags, "sleepScore")!.effects.get(
        "weekend"
      )!
      total += effect.sameDayEffect ?? 0
      if (
        effect.sameDayConfidence === "medium" ||
        effect.sameDayConfidence === "high"
      ) {
        mediumOrHigh += 1
      }
    }
    expect(Math.abs(total / runs)).toBeLessThan(0.3)
    expect(mediumOrHigh / runs).toBeLessThan(0.15)
  })

  it("lets cross-validation settle inside the grid on clear effects", () => {
    // Tag A (30% of days, -6) and B (20%, +4), noise SD 7, one year. The old
    // grid, [1, 4, 16, 64] with penalized controls, picked 64 in 98 of 100
    // fits, so the grid edge decided, not the data.
    let atOldTop = 0
    let atTop = 0
    const runs = 40
    for (let run = 0; run < runs; run += 1) {
      const rng = createSeededRng(run + 99)
      const metrics: DailyMetricRow[] = []
      const tags: TagEntryRow[] = []
      for (let index = 0; index < 365; index += 1) {
        const date = isoDate(index)
        const a = rng() < 0.3
        const b = rng() < 0.2
        metrics.push(
          sleepDay(date, 75 + (a ? -6 : 0) + (b ? 4 : 0) + 7 * gaussian(rng))
        )
        if (a) tags.push(tagRow(date, "A"))
        if (b) tags.push(tagRow(date, "B"))
      }
      const model = calculateTagEffects(metrics, tags, "sleepScore")!
      if (model.lambda >= 64) atOldTop += 1
      if (model.lambda >= 1024) atTop += 1
    }
    expect(atOldTop / runs).toBeLessThan(0.5)
    expect(atTop / runs).toBeLessThan(0.1)
  })
})

describe("inference on an unshrunk fit (#43)", () => {
  it("does not badge a co-occurring null tag for another tag's effect", () => {
    // Tag A on 30% of days with -6; tag B has no effect but is logged on
    // 80% of A days and 10% of the others. Testing the shrunk ridge
    // coefficient gave B a medium+ same-day badge in about a quarter of
    // fits, because ridge spreads A's effect onto it.
    let mediumOrHigh = 0
    let displayedA = 0
    let testedA = 0
    const runs = 100
    for (let run = 0; run < runs; run += 1) {
      const rng = createSeededRng(run + 1)
      const metrics: DailyMetricRow[] = []
      const tags: TagEntryRow[] = []
      for (let index = 0; index < 400; index += 1) {
        const date = isoDate(index)
        const a = rng() < 0.3
        const b = rng() < (a ? 0.8 : 0.1)
        metrics.push(sleepDay(date, 75 + (a ? -6 : 0) + 7 * gaussian(rng)))
        if (a) tags.push(tagRow(date, "A"))
        if (b) tags.push(tagRow(date, "B"))
      }
      const effects = calculateTagEffects(metrics, tags, "sleepScore")!.effects
      const level = effects.get("B")!.sameDayConfidence
      if (level === "medium" || level === "high") mediumOrHigh += 1
      displayedA += effects.get("A")!.sameDayEffect as number
      testedA += effects.get("A")!.sameDayTestEffect as number
    }
    expect(mediumOrHigh / runs).toBeLessThan(0.15)
    // The displayed value stays the shrunk one; the tested one is not.
    expect(Math.abs(displayedA / runs)).toBeLessThan(Math.abs(testedA / runs))
  })
})

describe("streaky tags with few episodes (#49)", () => {
  it("keeps a tag that switches about ten times in 200 days from false badges", () => {
    // AR(0.9) score and a tag that keeps its state with probability 0.95,
    // independent by construction, plus an unrelated random tag. Without the
    // episode gate about 14% of these fits had a steady-state p below 0.05.
    let falseBadges = 0
    let fitted = 0
    for (let run = 0; run < 150; run += 1) {
      const rng = createSeededRng(run * 7 + 3)
      const metrics: DailyMetricRow[] = []
      const tags: TagEntryRow[] = []
      let noise = gaussian(rng)
      let on = rng() < 0.3
      for (let index = 0; index < 200; index += 1) {
        noise = 0.9 * noise + Math.sqrt(1 - 0.81) * gaussian(rng)
        if (rng() > 0.95) on = !on
        const date = isoDate(index)
        metrics.push(sleepDay(date, 75 + 7 * noise))
        if (on || index === 0 || index === 199) tags.push(tagRow(date, "streak"))
        if (rng() < 0.2) tags.push(tagRow(date, "random"))
      }
      const effect = calculateTagEffects(metrics, tags, "sleepScore")?.effects.get(
        "streak"
      )
      if (effect?.steadyStateEffect == null) continue
      fitted += 1
      if ((effect.steadyStatePValue ?? 1) < 0.05) falseBadges += 1
      // The estimate itself is still reported.
      expect(Number.isFinite(effect.steadyStateEffect)).toBe(true)
    }
    expect(fitted).toBeGreaterThan(100)
    expect(falseBadges / fitted).toBeLessThan(0.05)
  })
})

describe("streaky tags in Optimal (#105)", () => {
  it("counts a large streaky effect the episode gate leaves without a model badge", () => {
    // A year of AR(0.6) sleep and an illness tag on about 5% of days in
    // runs of about four days that costs 8 points, plus an unrelated tag.
    // The illness tag has too few episodes for a model p-value, so before
    // the observed fallback Optimal counted it as 0 although its observed
    // gap carried a medium or high badge.
    let gated = 0
    for (let run = 0; run < 12; run += 1) {
      const rng = createSeededRng(4100 + run)
      const metrics: DailyMetricRow[] = []
      const tags: TagEntryRow[] = []
      let noise = 0
      let sick = false
      for (let index = 0; index < 365; index += 1) {
        noise = 0.6 * noise + 5 * gaussian(rng)
        if (sick ? rng() < 0.25 : rng() < 0.05 / 0.95 / 4) sick = !sick
        const date = isoDate(index)
        metrics.push(sleepDay(date, 78 + noise + (sick ? -8 : 0)))
        if (sick) tags.push(tagRow(date, "sick"))
        if (rng() < 0.3) tags.push(tagRow(date, "coffee"))
      }
      const model = calculateTagEffects(metrics, tags, "sleepScore")
      const effect = model?.effects.get("sick")
      if (!model || !effect || effect.steadyStateEffect === null) continue
      if (effect.steadyStatePValue !== null) continue
      const observed = calculateInsightConfidence(metrics, tags, {
        family: ["sleepScore"]
      })
      const level = observed.results.get("sick-sleepScore")?.level
      if (level !== "medium" && level !== "high") continue
      if (Math.abs(effect.steadyStateEffect) < 1.5) continue
      const result = calculateOptimalDay(metrics, tags, {
        target: "sleep",
        adjustedModels: { sleepScore: model },
        observedConfidence: { sleepScore: observed }
      })
      // Skipped when the tag is under Optimal's eligibility gates.
      const row = [...result.contributions, ...result.otherEligibleTags].find(
        (item) => item.tag === "sick"
      )
      if (row === undefined) continue
      gated += 1
      expect(row.confidences.sleepScore).toBe("low")
      expect(row.targetImpact).toBeLessThan(-3)
    }
    expect(gated).toBeGreaterThan(2)
  })
  it("does not restore a co-occurring tag's effect through the observed fallback", () => {
    for (let seed = 1; seed <= 6; seed += 1) {
      const rng = createSeededRng(seed)
      const metrics: DailyMetricRow[] = []
      const tags: TagEntryRow[] = []
      for (let index = 0; index < 365; index += 1) {
        const sick = index % 90 < 10
        const alcohol = rng() < (sick ? 0.8 : 0.15)
        const date = isoDate(index)
        metrics.push(sleepDay(
          date,
          80 - (sick ? 2 : 0) - (alcohol ? 8 : 0) + (rng() - 0.5) * 4
        ))
        if (sick) tags.push(tagRow(date, "sick"))
        if (alcohol) tags.push(tagRow(date, "alcohol"))
      }
      const model = calculateTagEffects(metrics, tags, "sleepScore")!
      const observed = calculateInsightConfidence(metrics, tags, {
        family: ["sleepScore"]
      })
      const result = calculateOptimalDay(metrics, tags, {
        target: "sleep",
        adjustedModels: { sleepScore: model },
        observedConfidence: { sleepScore: observed }
      })
      const effect = model.effects.get("sick")!
      const row = [...result.contributions, ...result.otherEligibleTags]
        .find((item) => item.tag === "sick")!
      expect(effect.steadyStatePValue).toBeNull()
      expect(observed.results.get("sick-sleepScore")?.level).toBe("high")
      expect(row.confidences.sleepScore).toBe("low")
      // Sick costs 2 points; its 6-point observed bundle also includes
      // alcohol, whose adjusted -8 already contributes separately.
      expect(row.deltas.sleepScore!).toBeLessThan(-1)
      expect(row.deltas.sleepScore!).toBeGreaterThan(-3)
    }
  })
})
