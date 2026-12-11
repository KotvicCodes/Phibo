import type { DailyMetricRow, TagEntryRow } from "../db/types"

import { groupTagsByName } from "./shared"
import {
  benjaminiHochberg,
  confidenceFromPValue,
  hashSeed,
  blockPermutationTestDelta,
  buildCalendarSeries,
  type ConfidenceLevel
} from "./stats"

export interface InsightPairConfidence {
  level: ConfidenceLevel
  pValue: number | null
  qValue: number | null
  taggedCount: number
  untaggedCount: number
}

export interface InsightConfidenceModel {
  // Keyed by `${tag}-${metric}`, matching the insight keys the view uses.
  results: Map<string, InsightPairConfidence>
  familySize: number
}

// Scores whose observed contrasts can be tested. Insights tests sleep and
// readiness as one family (its cards are searched from both); Optimal adds
// activity as a family of its own, so the Insights q-values do not change.
export type ObservedScoreMetric = keyof Pick<
  DailyMetricRow,
  "activityScore" | "readinessScore" | "sleepScore"
>
export const insightObservedFamily: ObservedScoreMetric[] = [
  "sleepScore",
  "readinessScore"
]

// The ranked insights are chosen BECAUSE their deltas are extreme, so a raw
// per-tag p-value is optimistic: the top delta among N candidates clears
// p < 0.05 easily under a global null (the winner's curse). The correction
// is to test the whole candidate pool the ranking selected from, every
// tag and score pair, and run Benjamini-Hochberg across that family, so a
// displayed badge accounts for the search that surfaced it.
//
// Resamples scale with the family: add-one smoothing floors p at
// 1 / (resamples + 1), and the rank-1 q multiplies that floor by the family
// size m, so resamples = 25 * m keeps the floor q near 0.04, safely under
// the 0.05 high cut, regardless of how many tags the user has.
const MIN_RESAMPLES = 2000
const RESAMPLES_PER_FAMILY_MEMBER = 25

export interface InsightConfidenceOptions {
  // The scores tested as one Benjamini-Hochberg family (default: sleep and
  // readiness, the Insights family).
  family?: ObservedScoreMetric[]
  // The metrics are a sample that dropped days on purpose (untagged days
  // excluded), so days without a row are left off the permutation calendar
  // instead of becoming gaps (see buildCalendarSeries).
  compactCalendar?: boolean
}

export function calculateInsightConfidence(
  metrics: DailyMetricRow[],
  entries: TagEntryRow[],
  options: InsightConfidenceOptions = {}
): InsightConfidenceModel {
  const pairs: Array<{
    key: string
    tag: string
    metric: ObservedScoreMetric
    dates: Set<string>
    taggedCount: number
    untaggedCount: number
  }> = []
  const family = options.family ?? insightObservedFamily
  for (const [tag, dates] of groupTagsByName(entries)) {
    for (const metric of family) {
      let taggedCount = 0
      let untaggedCount = 0
      for (const day of metrics) {
        const value = day[metric]
        if (typeof value !== "number" || !Number.isFinite(value)) continue
        if (dates.has(day.date)) taggedCount += 1
        else untaggedCount += 1
      }
      if (taggedCount === 0 || untaggedCount === 0) continue
      pairs.push({
        key: `${tag}-${metric}`,
        tag,
        metric,
        dates,
        taggedCount,
        untaggedCount
      })
    }
  }

  const familySize = pairs.length
  const resamples = Math.max(
    MIN_RESAMPLES,
    familySize * RESAMPLES_PER_FAMILY_MEMBER
  )
  // Tests the same per-group winsorized contrast the cards display, with
  // calendar blocks so streaky tags against persistent scores are not
  // mistaken for effects.
  // Each calendar is built when its test runs, so only one is held at a
  // time. Tag days without a metric row still mark it, so a streak is not
  // broken where no metrics were synced.
  const pValues = pairs.map((pair) => {
    const series = buildCalendarSeries(
      metrics.map((day) => ({
        date: day.date,
        value: day[pair.metric],
        tagged: pair.dates.has(day.date)
      })),
      pair.dates,
      { compact: options.compactCalendar }
    )
    const test = blockPermutationTestDelta(series.values, series.tagged, {
      resamples,
      seed: hashSeed(pair.tag, pair.metric, metrics.length)
    })
    return test?.pValue ?? null
  })
  const qValues = benjaminiHochberg(pValues)

  const results = new Map<string, InsightPairConfidence>()
  pairs.forEach((pair, index) => {
    results.set(pair.key, {
      level: confidenceFromPValue(
        qValues[index],
        pair.taggedCount,
        pair.untaggedCount
      ),
      pValue: pValues[index],
      qValue: qValues[index],
      taggedCount: pair.taggedCount,
      untaggedCount: pair.untaggedCount
    })
  })
  return { results, familySize }
}

// InsightsView and OptimalView are destroyed on every view switch, so the
// memo lives at module scope, one entry per family, keyed on the input
// array identities and the calendar mode like the model memo.
const memo = new Map<
  string,
  {
    metrics: DailyMetricRow[]
    entries: TagEntryRow[]
    compactCalendar: boolean
    result: InsightConfidenceModel
  }
>()

export function calculateInsightConfidenceMemoized(
  metrics: DailyMetricRow[],
  entries: TagEntryRow[],
  options: InsightConfidenceOptions = {}
): InsightConfidenceModel {
  const cached = peekInsightConfidence(metrics, entries, options)
  if (cached !== undefined) return cached
  const result = calculateInsightConfidence(metrics, entries, options)
  memo.set((options.family ?? insightObservedFamily).join(","), {
    metrics,
    entries,
    compactCalendar: options.compactCalendar ?? false,
    result
  })
  return result
}

export function peekInsightConfidence(
  metrics: DailyMetricRow[],
  entries: TagEntryRow[],
  options: InsightConfidenceOptions = {}
): InsightConfidenceModel | undefined {
  const cached = memo.get((options.family ?? insightObservedFamily).join(","))
  if (
    cached &&
    cached.metrics === metrics &&
    cached.entries === entries &&
    cached.compactCalendar === (options.compactCalendar ?? false)
  ) {
    return cached.result
  }
  return undefined
}
