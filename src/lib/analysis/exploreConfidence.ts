import type { DailyMetricRow, TagEntryRow } from "../db/types"

import {
  exploreMetricDefinitions,
  type ExploreDay,
  type ExploreMetricKey
} from "./correlations"
import { groupTagsByName } from "./shared"
import {
  benjaminiHochberg,
  confidenceFromPValue,
  hashSeed,
  blockPermutationTestDelta,
  buildCalendarSeries,
  type ConfidenceLevel
} from "./stats"

export interface ExploreMetricConfidence {
  level: ConfidenceLevel
  pValue: number | null
  // Null for the three primary scores: they are pre-specified outcomes
  // (matching the Insights cards) and stay outside the FDR family.
  qValue: number | null
  taggedCount: number
  otherCount: number
}

// The exploratory impact list runs 65 simultaneous tests, so about three
// rows would clear p < 0.05 by pure chance on every pass. Benjamini-Hochberg
// converts the exploratory p-values to q-values before the confidence
// mapping, holding the false discovery rate at the same 5% and 15% cuts.
//
// Resample count: add-one smoothing floors p at 1 / (resamples + 1), and the
// rank-1 Benjamini-Hochberg q multiplies that floor by the family size m.
// With m around 65 the floor must stay under 0.05 / 65, so resamples must
// exceed m / 0.05 - 1 = 1299. 2000 leaves headroom (floor q around 0.032).
const EXPLORE_RESAMPLES = 2000

// Duplicated from the dashboard's isPrimaryScoreMetric on purpose: the
// analysis layer must not import from the dashboard layer.
const primaryScoreKeys = new Set<ExploreMetricKey>([
  "activityScore",
  "readinessScore",
  "sleepScore"
])

export function calculateExploreConfidence(
  days: ExploreDay[],
  selectedTags: string[],
  // `taggedDates`: days that carry every selected tag, including days with
  // no metric row, so the calendar keeps the selection's streaks intact.
  // `compactCalendar`: see calculateInsightConfidence.
  options?: {
    compactCalendar?: boolean
    resamples?: number
    taggedDates?: Iterable<string>
  }
): Map<ExploreMetricKey, ExploreMetricConfidence> {
  const result = new Map<ExploreMetricKey, ExploreMetricConfidence>()
  if (selectedTags.length === 0) return result
  const resamples = options?.resamples ?? EXPLORE_RESAMPLES
  // Read once: a one-shot iterable would otherwise only reach the first
  // metric's calendar.
  const taggedDates = options?.taggedDates ? [...options.taggedDates] : undefined
  const sortedTags = [...selectedTags].sort()

  const comparable = exploreMetricDefinitions.filter(
    (definition) => definition.tagComparable !== false
  )
  const entries: Array<{
    key: ExploreMetricKey
    primary: boolean
    pValue: number | null
    taggedCount: number
    otherCount: number
  }> = []
  for (const definition of comparable) {
    const tagged: number[] = []
    const other: number[] = []
    for (const day of days) {
      const value = day.metric[definition.key]
      if (typeof value !== "number" || !Number.isFinite(value)) continue
      if (day.matches) tagged.push(value)
      else other.push(value)
    }
    // Each badge tests the statistic shown beside it, since a different
    // estimator could back a gap of the opposite sign to the number next
    // to the badge. The impact rows display plain averages, so their test
    // runs on the plain contrast (fraction 0 turns winsorizing off). The
    // three primary scores are shown in the score panel instead, whose
    // buildMetricComparison winsorizes each side, so they keep the default
    // winsorized contrast. The calendar blocks still keep streaks from
    // passing as effects (see blockPermutationTestDelta).
    const primary = primaryScoreKeys.has(definition.key)
    const series = buildCalendarSeries(
      days.map((day) => ({
        date: day.date,
        value: day.metric[definition.key] as number | null,
        tagged: day.matches
      })),
      taggedDates,
      { compact: options?.compactCalendar }
    )
    const test =
      tagged.length > 0 && other.length > 0
        ? blockPermutationTestDelta(series.values, series.tagged, {
            fraction: primary ? undefined : 0,
            resamples,
            seed: hashSeed(...sortedTags, definition.key, days.length)
          })
        : null
    entries.push({
      key: definition.key,
      primary,
      pValue: test?.pValue ?? null,
      taggedCount: tagged.length,
      otherCount: other.length
    })
  }

  // FDR family: the exploratory rows only. Nulls pass through and do not
  // count toward the family size.
  const exploratory = entries.filter((entry) => !entry.primary)
  const qValues = benjaminiHochberg(exploratory.map((entry) => entry.pValue))
  const qByKey = new Map<ExploreMetricKey, number | null>()
  exploratory.forEach((entry, index) => qByKey.set(entry.key, qValues[index]))

  for (const entry of entries) {
    const qValue = entry.primary ? null : (qByKey.get(entry.key) ?? null)
    result.set(entry.key, {
      level: confidenceFromPValue(
        entry.primary ? entry.pValue : qValue,
        entry.taggedCount,
        entry.otherCount
      ),
      pValue: entry.pValue,
      qValue,
      taggedCount: entry.taggedCount,
      otherCount: entry.otherCount
    })
  }
  return result
}

// ExploreView is destroyed on every view switch and DashboardPage can
// reassign the selected-tag array with unchanged contents, so the memo keys
// on the data array identities plus a selection signature.
let memo: {
  metrics: DailyMetricRow[]
  entries: TagEntryRow[]
  signature: string
  compactCalendar: boolean
  result: Map<ExploreMetricKey, ExploreMetricConfidence>
} | null = null

// Days on which every selected tag was logged, the same rule as an Explore
// day's `matches`, whether or not the day has a metric row.
export function datesWithAllTags(entries: TagEntryRow[], selectedTags: string[]) {
  if (selectedTags.length === 0) return new Set<string>()
  const datesByTag = groupTagsByName(entries)
  const [first, ...rest] = selectedTags.map(
    (tag) => datesByTag.get(tag) ?? new Set<string>()
  )
  return new Set(
    [...first].filter((date) => rest.every((dates) => dates.has(date)))
  )
}

function selectionSignature(selectedTags: string[]) {
  return [...selectedTags].sort().join("\u0000")
}

export function calculateExploreConfidenceMemoized(
  metrics: DailyMetricRow[],
  entries: TagEntryRow[],
  days: ExploreDay[],
  selectedTags: string[],
  compactCalendar = false
): Map<ExploreMetricKey, ExploreMetricConfidence> {
  const cached = peekExploreConfidence(
    metrics,
    entries,
    selectedTags,
    compactCalendar
  )
  if (cached !== undefined) return cached
  const result = calculateExploreConfidence(days, selectedTags, {
    compactCalendar,
    taggedDates: datesWithAllTags(entries, selectedTags)
  })
  memo = {
    metrics,
    entries,
    signature: selectionSignature(selectedTags),
    compactCalendar,
    result
  }
  return result
}

export function peekExploreConfidence(
  metrics: DailyMetricRow[],
  entries: TagEntryRow[],
  selectedTags: string[],
  compactCalendar = false
): Map<ExploreMetricKey, ExploreMetricConfidence> | undefined {
  if (
    memo &&
    memo.metrics === metrics &&
    memo.entries === entries &&
    memo.signature === selectionSignature(selectedTags) &&
    memo.compactCalendar === compactCalendar
  ) {
    return memo.result
  }
  return undefined
}
