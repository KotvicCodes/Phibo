import { describe, expect, it } from "vitest"

import type { DailyMetricRow, TagEntryRow } from "../db/types"
import { calculateTagCorrelations } from "./correlations"
import { calculateInsightConfidence } from "./insightConfidence"
import { getAdjustedTagInsights } from "./insightRanking"
import { calculateOptimalDay } from "./optimal"
import { createSeededRng } from "./stats"
import {
  adjustedHeadlineEffect,
  calculateTagEffects,
  summedEffectConfidence,
  type TagEffectsModel
} from "./tagEffects"
import { isoDate, tagRow } from "./testHelpers"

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

    expect(highFits(0.9)).toBeLessThan(0.15)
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
            steadyStateConfidence: "high"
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

      expect(model?.effects.get("sauna")?.steadyStateEffect).not.toBeNull()
    } finally {
      process.env.TZ = originalTimezone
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
