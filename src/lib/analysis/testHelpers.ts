import type { TagEntryRow } from "../db/types"
import type { ConfidenceLevel } from "./stats"

// Shared builders for the analysis test suites. Only test files import
// this module, so it never reaches the shipped bundle.

export function isoDate(dayIndex: number, start = "2026-01-01") {
  const date = new Date(`${start}T12:00:00`)
  date.setDate(date.getDate() + dayIndex)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

export function shiftIso(date: string, days: number) {
  return isoDate(days, date)
}

let tagIdCounter = 0

export function tagRow(date: string, tag: string): TagEntryRow {
  tagIdCounter += 1
  return {
    id: `test-${tagIdCounter}`,
    date,
    tag,
    comment: null,
    sourceUpdatedAt: null,
    syncedAt: "2026-01-01T00:00:00Z"
  }
}

// Fills the steady-state fields a mocked TagEffect leaves out: the sum of
// its components, with the weakest component confidence standing in for
// the family-corrected steady-state confidence. Explicit values win.
export function withSteadyState<
  T extends {
    sameDayEffect?: number | null
    nextDayEffect?: number | null
    sameDayConfidence?: ConfidenceLevel | null
    nextDayConfidence?: ConfidenceLevel | null
    steadyStateEffect?: number | null
    steadyStateStandardError?: number | null
    steadyStateConfidence?: ConfidenceLevel | null
  }
>(partial: T) {
  const components = [
    [partial.sameDayEffect, partial.sameDayConfidence],
    [partial.nextDayEffect, partial.nextDayConfidence]
  ].filter(([effect]) => effect != null) as Array<[number, ConfidenceLevel | null]>
  const rank = { low: 0, medium: 1, high: 2 } as const
  const weakest = components.reduce<ConfidenceLevel | null>(
    (current, [, level]) =>
      level === null
        ? current
        : current === null || rank[level] < rank[current]
          ? level
          : current,
    null
  )
  return {
    steadyStateEffect:
      components.length === 0
        ? null
        : components.reduce((sum, [effect]) => sum + effect, 0),
    steadyStateStandardError: null,
    steadyStateConfidence: components.length === 0 ? null : weakest,
    ...partial
  }
}
