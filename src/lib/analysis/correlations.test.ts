import { describe, expect, it } from "vitest"

import type { DailyMetricRow, TagEntryRow } from "../db/types"

import type { ExploreDay } from "./correlations"
import {
  calculateExploreMetricImpacts,
  calculateSupportScore,
  calculateTagCorrelations,
  getRankedTagInsights
} from "./correlations"
import { createSeededRng } from "./stats"
import { isoDate, tagRow } from "./testHelpers"

// Builds explore days carrying a single populated metric (sleep score), so
// the effect size under test is not diluted by other columns.
function buildDays(taggedScores: Array<number | null>, otherScores: Array<number | null>) {
  const days: ExploreDay[] = []
  const push = (score: number | null, matches: boolean) => {
    days.push({
      date: isoDate(days.length),
      matches,
      metric: {
        date: isoDate(days.length),
        sleepScore: score,
        readinessScore: null,
        activityScore: null,
        hrvBalance: null,
        averageHrv: null
      } as DailyMetricRow,
      tags: matches ? ["late meal"] : []
    })
  }
  taggedScores.forEach((score) => push(score, true))
  otherScores.forEach((score) => push(score, false))
  return days
}

function sleepImpact(days: ExploreDay[]) {
  const impact = calculateExploreMetricImpacts(days).find(
    (row) => row.metric.key === "sleepScore"
  )
  if (impact === undefined) {
    throw new Error("sleep score is not a comparable explore metric")
  }
  return impact
}

describe("calculateExploreMetricImpacts effect size", () => {
  it("uses the unrounded gap on small-scale metrics", () => {
    // Avg MET: tagged mean 1.54, other mean 1.50, both with sample sd 0.15.
    // Rounding the gap to 0.1 first used to turn d = 0.27 into 0.
    const spread = [-0.15, 0.15]
    const days: ExploreDay[] = []
    const push = (value: number, matches: boolean) => {
      days.push({
        date: isoDate(days.length),
        matches,
        metric: {
          date: isoDate(days.length),
          averageMetMinutes: value
        } as DailyMetricRow,
        tags: []
      })
    }
    for (let i = 0; i < 20; i += 1) {
      push(1.54 + spread[i % 2], true)
      push(1.5 + spread[i % 2], false)
    }
    const impact = calculateExploreMetricImpacts(days).find(
      (row) => row.metric.key === "averageMetMinutes"
    )!

    expect(impact.delta).toBe(0.04)
    expect(impact.effectSize).toBeCloseTo(0.04 / Math.sqrt(0.0225 * 20 / 19), 2)
  })

  it("divides the delta by the within-group spread", () => {
    // Both groups spread by the same sample sd of sqrt(20/3) = 2.582, and the
    // group means sit 10 points apart, so Cohen's d is 10 / 2.582 = 3.87.
    const impact = sleepImpact(
      buildDays([80, 82, 84, 86], [70, 72, 74, 76])
    )

    expect(impact.delta).toBe(10)
    expect(impact.effectSize).toBeCloseTo(3.87, 2)
  })

  it("does not let a large real gap deflate its own effect size", () => {
    // The same within-group spread with a wider gap must scale the effect
    // size up linearly. Dividing by the sd of all days pooled together would
    // fold the gap into the denominator and flatten the two cases toward each
    // other instead.
    const narrow = sleepImpact(buildDays([80, 82, 84, 86], [70, 72, 74, 76]))
    const wide = sleepImpact(buildDays([100, 102, 104, 106], [70, 72, 74, 76]))

    expect(wide.delta).toBe(30)
    expect(wide.effectSize).toBeCloseTo(11.62, 2)
    expect(wide.effectSize ?? 0).toBeCloseTo((narrow.effectSize ?? 0) * 3, 1)
  })

  it("flips the sign for metrics where lower is better", () => {
    const days = buildDays([80, 82, 84, 86], [70, 72, 74, 76])
    days.forEach((day) => {
      day.metric.restingHeartRate = day.metric.sleepScore
    })
    const impact = calculateExploreMetricImpacts(days).find(
      (row) => row.metric.key === "restingHeartRate"
    )

    expect(impact?.delta).toBe(10)
    expect(impact?.effectSize).toBeCloseTo(-3.87, 2)
  })

  it("reports no effect size when a group is too small to have a spread", () => {
    const impact = sleepImpact(buildDays([84], [70, 72, 74, 76]))

    expect(impact.delta).toBe(11)
    expect(impact.effectSize).toBeNull()
  })

  it("reports no effect size when neither group varies", () => {
    const impact = sleepImpact(buildDays([84, 84, 84], [70, 70, 70]))

    expect(impact.delta).toBe(14)
    expect(impact.effectSize).toBeNull()
  })

  it("skips missing values in both the delta and the spread", () => {
    const impact = sleepImpact(
      buildDays([80, null, 82, 84, 86], [70, 72, null, 74, 76])
    )

    expect(impact.delta).toBe(10)
    expect(impact.effectSize).toBeCloseTo(3.87, 2)
  })
})

describe("calculateSupportScore", () => {
  it("keeps the value unrounded so it can weight a delta faithfully", () => {
    // Both of these used to come back as 0.9, hiding a seven percent
    // difference in how much evidence stands behind the two tags.
    expect(calculateSupportScore(5, 7)).toBeCloseTo(Math.sqrt(7 / 8), 10)
    expect(calculateSupportScore(4, 8)).toBeCloseTo(Math.sqrt(0.8), 10)
    expect(calculateSupportScore(5, 7)).not.toBe(calculateSupportScore(4, 8))
  })

  it("still saturates at five tagged and eight comparison days", () => {
    expect(calculateSupportScore(5, 8)).toBe(1)
    expect(calculateSupportScore(40, 200)).toBe(1)
    expect(calculateSupportScore(0, 50)).toBe(0)
  })
})

describe("naive insight ranking support weighting", () => {
  it("orders two tags whose supports round to the same value", () => {
    // Twelve days: "alpha" on five, "beta" on four, both scoring 0.9 support
    // once rounded. Alpha has the smaller delta but the stronger support,
    // and only the unrounded weight puts it first.
    const alphaBonus = (9.7 + 40 / 7) * (14 / 9)
    const betaBonus = 10 + (5 * alphaBonus) / 8
    const metrics: DailyMetricRow[] = []
    const tags: TagEntryRow[] = []
    for (let i = 0; i < 12; i += 1) {
      const date = isoDate(i)
      if (i < 5) tags.push(tagRow(date, "alpha"))
      if (i >= 5 && i < 9) tags.push(tagRow(date, "beta"))
      metrics.push({
        date,
        sleepScore:
          70 + (i < 5 ? alphaBonus : 0) + (i >= 5 && i < 9 ? betaBonus : 0),
        readinessScore: null,
        activityScore: null
      } as DailyMetricRow)
    }

    const correlations = calculateTagCorrelations(metrics, tags)
    const alpha = correlations.find((item) => item.tag === "alpha")!
    const beta = correlations.find((item) => item.tag === "beta")!

    // The fixture's premise: beta has the larger observed delta, alpha the
    // better support, and the two supports are indistinguishable once
    // rounded to a tenth.
    expect(alpha.deltas.sleepScore).toBe(9.7)
    expect(beta.deltas.sleepScore).toBe(10)
    expect(alpha.supportScore).toBeGreaterThan(beta.supportScore)
    expect(Math.round(alpha.supportScore * 10)).toBe(
      Math.round(beta.supportScore * 10)
    )

    const ranked = getRankedTagInsights(correlations)
    expect(ranked.rewarding[0]?.tag).toBe("alpha")
  })
})

describe("observed deltas for a tag with no effect (#46)", () => {
  it("show no gap on lumpy scores whatever the tag's size", () => {
    // Scores of exactly 60 on 12% of nights and 82 otherwise. Trimming each
    // group within itself gave a 5 to 15 night tag about +0.5 points here.
    const rng = createSeededRng(46)
    for (const taggedNights of [5, 9, 15]) {
      let total = 0
      const runs = 1500
      for (let run = 0; run < runs; run += 1) {
        const metrics: DailyMetricRow[] = []
        const tags: TagEntryRow[] = []
        for (let index = 0; index < 300 + taggedNights; index += 1) {
          const date = isoDate(index)
          metrics.push({
            date,
            sleepScore: rng() < 0.12 ? 60 : 82,
            readinessScore: null,
            activityScore: null
          } as DailyMetricRow)
          if (index < taggedNights) tags.push(tagRow(date, "null"))
          else tags.push(tagRow(date, "other"))
        }
        const delta = calculateTagCorrelations(metrics, tags).find(
          (correlation) => correlation.tag === "null"
        )?.deltas.sleepScore
        total += delta ?? 0
      }
      // Each delta is rounded to 0.1, so allow that much on the average.
      expect(Math.abs(total / runs)).toBeLessThan(0.2)
    }
  })
})
