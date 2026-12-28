import type { PhiboTables } from "../db"
import type { DailyMetricRow, DateSpan } from "../db/types"
import { needsWorkoutZeros, noWorkouts } from "./normalizer"

type MetricKey = keyof DailyMetricRow

// Fields read from the day's sleep sessions. `sourceUpdatedAt` is the main
// session's update time, so it dates these fields and no others.
const sleepSessionKeys = new Set<string>([
  "averageBreath",
  "averageHeartRate",
  "averageHrv",
  "awakeMinutes",
  "bedtimeEnd",
  "bedtimeStart",
  "deepSleepMinutes",
  "lightSleepMinutes",
  "readinessScoreDelta",
  "remSleepMinutes",
  "restingHeartRate",
  "restlessPeriods",
  "sleepEfficiency",
  "sleepLatencyMinutes",
  "sleepScoreDelta",
  "sourceUpdatedAt",
  "timeInBedMinutes",
  "totalSleepMinutes"
] satisfies MetricKey[])
const rowKeys = new Set<string>(["date", "syncedAt"] satisfies MetricKey[])

// Merges imported or synced days into the stored ones within the caller's
// transaction. A blank never replaces a value, so importing a subset of
// files (for example only workout.csv) keeps the other metrics.
//
// `fromExport` also protects newer values from an older export, whose last
// day is often incomplete: where source times cannot decide, an export that
// ends earlier than the stored values of a metric only fills their gaps.
//
// Returns how many days kept a stored value that the incoming data disagreed
// with.
export async function writeDailyMetrics(
  tx: Pick<PhiboTables, "dailyMetrics" | "importRuns">,
  incomingRows: DailyMetricRow[],
  { fromExport, workoutSpan }: { fromExport: boolean; workoutSpan?: DateSpan | null }
) {
  const storedRows = await tx.dailyMetrics.toArray()
  const rowsByDate = new Map(storedRows.map((row) => [row.date, row]))
  const changedDates = new Set<string>()
  const olderKeys = fromExport ? findOlderKeys(storedRows, incomingRows) : new Set<string>()
  let keptDays = 0

  for (const incoming of incomingRows) {
    const stored = rowsByDate.get(incoming.date)
    const merged = stored ? mergeRows(stored, incoming, olderKeys) : { row: incoming, kept: false }

    rowsByDate.set(incoming.date, merged.row)
    changedDates.add(incoming.date)
    if (merged.kept) keptDays += 1
  }

  const spans = (await tx.importRuns.toArray()).flatMap((run) =>
    run.status === "success" && run.workoutSpan ? [run.workoutSpan] : []
  )

  if (workoutSpan) spans.push(workoutSpan)

  for (const row of rowsByDate.values()) {
    if (needsWorkoutZeros(row, spans)) {
      rowsByDate.set(row.date, { ...row, ...noWorkouts })
      changedDates.add(row.date)
    }
  }

  await tx.dailyMetrics.bulkPut(
    Array.from(changedDates, (date) => rowsByDate.get(date) as DailyMetricRow)
  )

  return keptDays
}

// The metrics whose last value in the export is older than the last stored
// one. Compared per metric, because a partial import can hold any subset.
function findOlderKeys(storedRows: DailyMetricRow[], incomingRows: DailyMetricRow[]) {
  const storedEnds = getLastDates(storedRows)

  return new Set(
    Array.from(getLastDates(incomingRows)).flatMap(([key, end]) =>
      end < (storedEnds.get(key) ?? "") ? [key] : []
    )
  )
}

function getLastDates(rows: DailyMetricRow[]) {
  const lastDates = new Map<string, string>()

  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (value != null && row.date > (lastDates.get(key) ?? "")) {
        lastDates.set(key, row.date)
      }
    }
  }

  return lastDates
}

function mergeRows(stored: DailyMetricRow, incoming: DailyMetricRow, olderKeys: Set<string>) {
  const row: Record<string, unknown> = { ...stored }
  const sessionAge = compareTimes(incoming.sourceUpdatedAt, stored.sourceUpdatedAt)
  let kept = false

  for (const [key, value] of Object.entries(incoming)) {
    if (value == null) {
      continue
    }

    const isOlder =
      !rowKeys.has(key) &&
      (sleepSessionKeys.has(key) && sessionAge !== 0 ? sessionAge < 0 : olderKeys.has(key))

    if (isOlder && row[key] != null) {
      kept ||= key !== "sourceUpdatedAt" && row[key] !== value
      continue
    }

    row[key] = value
  }

  return { row: row as unknown as DailyMetricRow, kept }
}

// Negative when `left` is older, 0 when they are equal or either is unknown.
export function compareTimes(left: string | null, right: string | null) {
  const difference = Date.parse(left ?? "") - Date.parse(right ?? "")

  return Number.isNaN(difference) ? 0 : difference
}
