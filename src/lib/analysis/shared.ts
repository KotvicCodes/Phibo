import type { TagEntryRow } from "../db/types"

// Small helpers shared by the correlation and optimal day analysis and by
// the dashboard formatters, so each module does not carry its own copy.

export function average(values: Array<number | null | undefined>) {
  const usableValues = values.filter((value): value is number => value != null)

  if (usableValues.length === 0) {
    return null
  }

  return (
    usableValues.reduce((total, value) => total + value, 0) /
    usableValues.length
  )
}

export function roundToOne(value: number) {
  return Math.round(value * 10) / 10
}

// Tagged vs untagged contrasts compare plain averages. Any clamp that
// trims each group within itself has a bias that depends on the group size
// (a short tag on lumpy or skewed scores showed half a point of gap with no
// effect at all), and a clamp at limits shared by both groups cuts the real
// effect of a rare or near-daily tag whose nights all sit in a tail. Plain
// averages have neither problem; a single unusual night counts in full,
// and the permutation badges test the same plain contrast.

export function groupTagsByName(tags: TagEntryRow[]) {
  return tags.reduce((groups, entry) => {
    const dates = groups.get(entry.tag) ?? new Set<string>()
    dates.add(entry.date)
    groups.set(entry.tag, dates)

    return groups
  }, new Map<string, Set<string>>())
}
