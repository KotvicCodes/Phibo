import type {
  DailyMetricRow,
  DeletedTagIdRow,
  TagEntryRow
} from "../lib/db/types"
import { canonicalizeTagEntries } from "../lib/tags/identity"
import { formatDate, formatInputDate, formatMonth, shiftDate } from "./format"
import { scoreRangeTone, type ScoreRangeTone } from "./scoreTones"
import { formatTagLabel, sortTagsForDisplay } from "./tagLabels"

export interface TagChipGroup {
  key: string
  label: string
  entries: TagEntryRow[]
  title: string
}

export interface DeletedTagChipGroup {
  key: string
  label: string
  rows: DeletedTagIdRow[]
  title: string
}

interface TagDay {
  date: string
  entries: TagEntryRow[]
  deleted: DeletedTagIdRow[]
  activeGroups: TagChipGroup[]
  deletedGroups: DeletedTagChipGroup[]
}

interface TagStripDay {
  date: string
  label: string | null
  labelKind: "year" | "month" | "day" | null
  tagCount: number
  barHeight: number
  tone: ScoreRangeTone
  dimmed: boolean
  title: string
}

export function buildTagsByDate(entries: TagEntryRow[]) {
  return entries.reduce(
    (groups, tag) => {
      groups[tag.date] = [...(groups[tag.date] ?? []), tag.tag]

      return groups
    },
    {} as Record<string, string[]>
  )
}

export function getTaggedMetricDates(entries: TagEntryRow[]) {
  return new Set(entries.map((tag) => tag.date))
}

export type TagTimingMode = "morning" | "sameDay"

// Oura sleep dates refer to the morning the night ended. Same-day tagging
// means the user tags during the day before sleep, so the entry applies to
// the following Oura sleep date.
// Also folds case variants of a label into one spelling, so analysis sees
// the same tags the Tags manager shows.
export function getEffectiveTagEntries(
  entries: TagEntryRow[],
  timingMode: TagTimingMode
) {
  return canonicalizeTagEntries(entries).map((entry) => ({
    ...entry,
    date:
      timingMode === "sameDay"
        ? shiftDate(entry.date, 1)
        : entry.date
  }))
}

// The Oura export can log the same tag several times on one day. Chips are
// grouped by label so each tag shows once; acting on a chip covers every
// entry in its group.
function buildDayChipGroups(day: TagDay) {
  const active = new Map<string, TagChipGroup>()

  for (const entry of day.entries) {
    const key = entry.tag.toLocaleLowerCase()
    const group = active.get(key)

    if (group) {
      group.entries.push(entry)
    } else {
      active.set(key, { key, label: entry.tag, entries: [entry], title: "" })
    }
  }

  const deleted = new Map<string, DeletedTagChipGroup>()

  for (const row of day.deleted) {
    const label = row.entry?.tag ?? ""
    const key = label.toLocaleLowerCase()

    // Labels that still have an active entry show as a normal chip; their
    // tombstones surface as one crossed chip only once all are deleted.
    if (active.has(key)) {
      continue
    }

    const group = deleted.get(key)

    if (group) {
      group.rows.push(row)
    } else {
      deleted.set(key, { key, label, rows: [row], title: "" })
    }
  }

  for (const group of active.values()) {
    group.title = group.entries
      .map((entry) => entry.comment)
      .filter((comment): comment is string => Boolean(comment))
      .join("; ")
  }

  for (const group of deleted.values()) {
    group.title = group.rows
      .map((row) => row.entry?.comment)
      .filter((comment): comment is string => Boolean(comment))
      .join("; ")
  }

  day.activeGroups = Array.from(active.values())
  day.deletedGroups = Array.from(deleted.values())
}

export function buildTagDays(
  entries: TagEntryRow[],
  deletedRows: DeletedTagIdRow[]
) {
  const days = new Map<string, TagDay>()
  const getDay = (date: string) => {
    let day = days.get(date)

    if (!day) {
      day = { date, entries: [], deleted: [], activeGroups: [], deletedGroups: [] }
      days.set(date, day)
    }

    return day
  }

  for (const entry of entries) {
    getDay(entry.date).entries.push(entry)
  }

  for (const row of deletedRows) {
    if (row.entry) {
      getDay(row.entry.date).deleted.push(row)
    }
  }

  for (const day of days.values()) {
    buildDayChipGroups(day)
  }

  return Array.from(days.values()).sort((left, right) =>
    right.date.localeCompare(left.date)
  )
}

// The unfiltered daily log lists every day in the data range, tagged or
// not, so untagged days are reachable without the strip. Newest first to
// match the list order.
export function buildAllLogDays(
  metrics: DailyMetricRow[],
  days: TagDay[]
): TagDay[] {
  const today = formatInputDate(new Date())
  const startCandidates = [metrics[0]?.date, days.at(-1)?.date]
    .filter((date): date is string => Boolean(date))
    .sort()
  const start = startCandidates[0]

  if (!start || start > today) {
    return days
  }

  const dayByDate = new Map(days.map((day) => [day.date, day]))
  const allDays: TagDay[] = []

  for (let date = today; date >= start; date = shiftDate(date, -1)) {
    allDays.push(
      dayByDate.get(date) ?? {
        date,
        entries: [],
        deleted: [],
        activeGroups: [],
        deletedGroups: []
      }
    )
  }

  return allDays
}

export function buildTagStripDays(
  metrics: DailyMetricRow[],
  days: TagDay[],
  filteredDays: TagDay[],
  filterActive: boolean
): TagStripDay[] {
  const today = formatInputDate(new Date())
  const startCandidates = [metrics[0]?.date, days.at(-1)?.date]
    .filter((date): date is string => Boolean(date))
    .sort()
  const start = startCandidates[0]

  if (!start || start > today) {
    return []
  }

  const dayByDate = new Map(days.map((day) => [day.date, day]))
  const filteredDates = new Set(filteredDays.map((day) => day.date))
  const sleepScoreByDate = new Map(
    metrics.map((metric) => [metric.date, metric.sleepScore])
  )
  // Bars reflect only active tags; deletion tombstones must not inflate
  // column heights.
  const maxCount = Math.max(
    1,
    ...days.map((day) => day.activeGroups.length)
  )
  const stripDays: TagStripDay[] = []

  for (let date = start; date <= today; date = shiftDate(date, 1)) {
    const day = dayByDate.get(date)
    const count = day ? day.activeGroups.length : 0
    // Every bar carries its day-of-month number so any bar is locatable in
    // time. The first of a month replaces that number with the month name,
    // and January 1 with the year, so month and year boundaries stand out.
    const dayOfMonth = date.slice(8)
    let label: string
    let labelKind: TagStripDay["labelKind"]

    if (dayOfMonth === "01") {
      const isJanuary = date.slice(5, 7) === "01"

      label = isJanuary ? date.slice(0, 4) : formatMonth(date)
      labelKind = isJanuary ? "year" : "month"
    } else {
      label = String(Number(dayOfMonth))
      labelKind = "day"
    }

    stripDays.push({
      date,
      label,
      labelKind,
      tagCount: count,
      barHeight:
        count === 0 ? 0 : Math.max(18, Math.round((count / maxCount) * 100)),
      tone: scoreRangeTone(sleepScoreByDate.get(date) ?? null),
      dimmed: filterActive && !filteredDates.has(date),
      title: `${formatDate(date)} · ${count} ${count === 1 ? "tag" : "tags"}`
    })
  }

  return stripDays
}

export function filterTagsByQuery(tags: string[], search: string) {
  const query = search.trim().toLocaleLowerCase()

  if (query.length === 0) {
    return tags
  }

  return tags.filter(
    (tag) =>
      formatTagLabel(tag).toLocaleLowerCase().includes(query) ||
      tag.toLocaleLowerCase().includes(query)
  )
}

export function buildAllKnownTags(
  entries: TagEntryRow[],
  deletedRows: DeletedTagIdRow[]
) {
  const labelsByKey = new Map<string, string>()

  for (const entry of entries) {
    const key = entry.tag.toLocaleLowerCase()

    if (!labelsByKey.has(key)) {
      labelsByKey.set(key, entry.tag)
    }
  }

  for (const row of deletedRows) {
    const label = row.entry?.tag

    // A deleted Oura label stays offered because the next import can bring
    // it back; a deleted user-created label only lived in the app, so once
    // its last entry is gone it leaves the lists.
    if (!label || row.entry?.source === "user") {
      continue
    }

    const key = label.toLocaleLowerCase()

    if (!labelsByKey.has(key)) {
      labelsByKey.set(key, label)
    }
  }

  return sortTagsForDisplay(Array.from(labelsByKey.values()))
}

// After another tab changes the data, a crossed-out chip goes once its entry
// is active again, or, for an Oura entry, once its tombstone is gone. A
// retained Oura chip takes the refreshed tombstone, which carries any rename
// made in the other tab, so the chip and its restore use the current label.
// User-created deletions have no tombstone, so their session row is the only
// copy that can restore them and stays as it is.
export function reconcileSessionDeletedRows(
  sessionRows: DeletedTagIdRow[],
  activeEntries: TagEntryRow[],
  tombstones: DeletedTagIdRow[]
) {
  const activeIds = new Set(activeEntries.map((entry) => entry.id))
  const tombstonesById = new Map(tombstones.map((row) => [row.id, row]))

  return sessionRows.flatMap((row) => {
    if (activeIds.has(row.id)) {
      return []
    }

    const tombstone = tombstonesById.get(row.id)

    if (tombstone) {
      return [tombstone.entry ? tombstone : row]
    }

    return row.entry?.source === "user" ? [row] : []
  })
}

// Keeps only filter selections the Tags filter still offers. A label renamed
// or wiped in another tab loses its button, so a selection on it could not
// be cleared and would hide every day.
export function reconcileTagFilter(
  selectedTags: string[],
  entries: TagEntryRow[],
  tombstones: DeletedTagIdRow[]
) {
  const knownTags = new Set(buildAllKnownTags(entries, tombstones))

  return selectedTags.filter((tag) => knownTags.has(tag))
}
