import type { DailyMetricRow, TagEntryRow } from "../db/types"

import { groupTagsByName } from "./shared"
import {
  benjaminiHochberg,
  confidenceFromPValue,
  hashSeed,
  blockPermutationTestSteps,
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
  const steps = insightConfidenceSteps(metrics, entries, options)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

// The same pass in small steps (a slice of one permutation test each, see
// blockPermutationTestSteps), so a caller can spread it
// over several idle callbacks instead of freezing the page for seconds on a
// long history where most tags have real effects (early stopping never
// triggers then). Every pair keeps its seed and the shared resample budget,
// and the q-values are only computed once all p-values exist, so the result
// is identical to the one-shot call.
export function* insightConfidenceSteps(
  metrics: DailyMetricRow[],
  entries: TagEntryRow[],
  options: InsightConfidenceOptions = {}
): Generator<void, InsightConfidenceModel, void> {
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
  const pValues: Array<number | null> = []
  for (const pair of pairs) {
    yield
    const series = buildCalendarSeries(
      metrics.map((day) => ({
        date: day.date,
        value: day[pair.metric],
        tagged: pair.dates.has(day.date)
      })),
      pair.dates,
      { compact: options.compactCalendar }
    )
    const test = yield* blockPermutationTestSteps(
      series.values,
      series.tagged,
      {
        resamples,
        seed: hashSeed(pair.tag, pair.metric, metrics.length)
      }
    )
    pValues.push(test?.pValue ?? null)
  }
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

function remember(
  metrics: DailyMetricRow[],
  entries: TagEntryRow[],
  options: InsightConfidenceOptions,
  result: InsightConfidenceModel
) {
  memo.set((options.family ?? insightObservedFamily).join(","), {
    metrics,
    entries,
    compactCalendar: options.compactCalendar ?? false,
    result
  })
}

export function calculateInsightConfidenceMemoized(
  metrics: DailyMetricRow[],
  entries: TagEntryRow[],
  options: InsightConfidenceOptions = {}
): InsightConfidenceModel {
  const cached = peekInsightConfidence(metrics, entries, options)
  if (cached !== undefined) return cached
  const result = calculateInsightConfidence(metrics, entries, options)
  remember(metrics, entries, options, result)
  return result
}

// Runs the pass in slices of about `budgetMs`: each call does at least one
// step and stops before a further step would likely overrun the budget
// (judged by the slowest step so far). Returns the model once the last
// test ran, null while work remains. The finished model fills the same
// memo as calculateInsightConfidenceMemoized.
export function createInsightConfidenceJob(
  metrics: DailyMetricRow[],
  entries: TagEntryRow[],
  options: InsightConfidenceOptions = {}
) {
  const steps = insightConfidenceSteps(metrics, entries, options)
  let slowest = 0
  return {
    run(budgetMs: number): InsightConfidenceModel | null {
      const start = performance.now()
      let elapsed = 0
      do {
        const before = performance.now()
        const step = steps.next()
        if (step.done) {
          remember(metrics, entries, options, step.value)
          return step.value
        }
        const after = performance.now()
        slowest = Math.max(slowest, after - before)
        elapsed = after - start
      } while (elapsed + slowest <= budgetMs)
      return null
    }
  }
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
