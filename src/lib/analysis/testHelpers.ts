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
    daysWithTag?: number
    sameDayEffect?: number | null
    nextDayEffect?: number | null
    sameDayConfidence?: ConfidenceLevel | null
    nextDayConfidence?: ConfidenceLevel | null
    steadyStateEffect?: number | null
    steadyStateStandardError?: number | null
    steadyStateConfidence?: ConfidenceLevel | null
    steadyStatePValue?: number | null
    steadyStateSupport?: { tagged: number; comparison: number } | null
  }
>(partial: T) {
  const components = [
    [partial.sameDayEffect, partial.sameDayConfidence],
    [partial.nextDayEffect, partial.nextDayConfidence]
  ].filter(([effect]) => effect != null) as Array<
    [number, ConfidenceLevel | null | undefined]
  >
  const rank = { low: 0, medium: 1, high: 2 } as const
  // An omitted confidence counts as missing, like an explicit null.
  const weakest = components.reduce<ConfidenceLevel | null>(
    (current, [, level]) =>
      level == null
        ? current
        : current === null || rank[level] < rank[current]
          ? level
          : current,
    null
  )
  const steadyStateConfidence =
    partial.steadyStateConfidence !== undefined
      ? partial.steadyStateConfidence
      : components.length === 0
        ? null
        : weakest
  // A p-value that maps back to the same level in a small family, so pooled
  // corrections see consistent inputs.
  const pValueFor = { high: 0.001, medium: 0.08, low: 0.5 } as const
  return {
    steadyStateEffect:
      components.length === 0
        ? null
        : components.reduce((sum, [effect]) => sum + effect, 0),
    steadyStateStandardError: null,
    steadyStatePValue:
      steadyStateConfidence === null ? null : pValueFor[steadyStateConfidence],
    steadyStateSupport:
      steadyStateConfidence === null
        ? null
        : { tagged: partial.daysWithTag ?? 30, comparison: 170 },
    ...partial,
    steadyStateConfidence
  }
}
