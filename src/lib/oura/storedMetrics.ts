import { compareTimes } from "../calendarDate"
import type { PhiboTables } from "../db"
import type { DailyMetricRow, DateSpan } from "../db/types"
import { needsWorkoutZeros, noWorkouts } from "./normalizer"

type MetricKey = keyof DailyMetricRow

// The metrics each source file fills, so an export's age is judged by the
// file: a blank in its last row does not make the file older. A metric that is
// not listed is the only one of its file.
//
// `sourceUpdatedAt` is the main sleep session's update time, so it dates the
// sleep session fields and no others.
const sleepSessionKeys: MetricKey[] = [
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
]
const sourceFiles: MetricKey[][] = [
  sleepSessionKeys,
  [
    "activeCalories",
    "activityContributorMeetDailyTargets",
    "activityContributorMoveEveryHour",
    "activityContributorRecoveryTime",
    "activityContributorStayActive",
    "activityContributorTrainingFrequency",
    "activityContributorTrainingVolume",
    "activityScore",
    "averageMetMinutes",
    "equivalentWalkingDistance",
    "highActivityMetMinutes",
    "highActivityMinutes",
    "lowActivityMinutes",
    "mediumActivityMetMinutes",
    "mediumActivityMinutes",
    "nonWearMinutes",
    "restingMinutes",
    "sedentaryMinutes",
    "steps",
    "targetCalories",
    "totalCalories"
  ],
  [
    "readinessContributorActivityBalance",
    "readinessContributorBodyTemperature",
    "readinessContributorHrvBalance",
    "readinessContributorPreviousDayActivity",
    "readinessContributorPreviousNight",
    "readinessContributorRecoveryIndex",
    "readinessContributorRestingHeartRate",
    "readinessContributorSleepBalance",
    "readinessScore"
  ],
  [
    "sleepContributorDeepSleep",
    "sleepContributorEfficiency",
    "sleepContributorLatency",
    "sleepContributorRemSleep",
    "sleepContributorRestfulness",
    "sleepContributorTiming",
    "sleepContributorTotalSleep",
    "sleepScore"
  ],
  ["breathingDisturbanceIndex", "spo2AveragePercentage"],
  ["cardiovascularAge", "pulseWaveVelocity"],
  ["recoveryHighMinutes", "stressHighMinutes"],
  [
    "resilienceContributorDaytimeRecovery",
    "resilienceContributorSleepRecovery",
    "resilienceContributorStress",
    "resilienceLevelScore"
  ],
  ["workoutCalories", "workoutCount", "workoutMinutes"]
]
const sourceFileByKey = new Map<string, MetricKey[]>(
  sourceFiles.flatMap((keys) => keys.map((key) => [key, keys] as const))
)
const sleepSessionKeySet = new Set<string>(sleepSessionKeys)
const rowKeys = new Set<string>(["date", "syncedAt"] satisfies MetricKey[])

// Merges imported or synced days into the stored ones within the caller's
// transaction. A blank never replaces a value, so importing a subset of
// files (for example only workout.csv) keeps the other metrics.
//
// `fromExport` also protects newer values from an older export, whose last
// day is often incomplete: where source times cannot decide, a file that ends
// earlier than the stored values from the same kind of file only fills their
// gaps. A sync always has the latest values, so nothing protects against it.
//
// Returns how many days kept a stored value that the incoming data disagreed
// with.
export async function writeDailyMetrics(
  tx: Pick<PhiboTables, "dailyMetrics" | "importRuns">,
  incomingRows: DailyMetricRow[],
  { fromExport, workoutSpans = [] }: { fromExport: boolean; workoutSpans?: DateSpan[] }
) {
  const storedRows = await tx.dailyMetrics.toArray()
  const rowsByDate = new Map(storedRows.map((row) => [row.date, row]))
  const changedDates = new Set<string>()
  const olderKeys = fromExport ? findOlderKeys(storedRows, incomingRows) : new Set<string>()
  let keptDays = 0

  for (const incoming of incomingRows) {
    const stored = rowsByDate.get(incoming.date)
    const merged = stored ? mergeRows(stored, incoming, olderKeys, fromExport) : { row: incoming, kept: false }

    rowsByDate.set(incoming.date, merged.row)
    changedDates.add(incoming.date)
    if (merged.kept) keptDays += 1
  }

  const spans = (await tx.importRuns.toArray()).flatMap((run) =>
    run.status === "success" ? (run.workoutSpans ?? []) : []
  )

  spans.push(...workoutSpans)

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

// The metrics of every file that ends earlier in the export than in the
// stored data.
function findOlderKeys(storedRows: DailyMetricRow[], incomingRows: DailyMetricRow[]) {
  const storedEnds = getLastDates(storedRows)
  const incomingEnds = getLastDates(incomingRows)
  const getFileEnd = (ends: Map<string, string>, key: string) =>
    (sourceFileByKey.get(key) ?? [key]).reduce((last, fileKey) => {
      const end = ends.get(fileKey) ?? ""

      return end > last ? end : last
    }, "")

  return new Set(
    [...incomingEnds.keys()].filter(
      (key) => getFileEnd(incomingEnds, key) < getFileEnd(storedEnds, key)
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

function mergeRows(
  stored: DailyMetricRow,
  incoming: DailyMetricRow,
  olderKeys: Set<string>,
  fromExport: boolean
) {
  const row: Record<string, unknown> = { ...stored }
  const sessionAge = fromExport
    ? compareTimes(incoming.sourceUpdatedAt, stored.sourceUpdatedAt)
    : 0
  let kept = false

  for (const [key, value] of Object.entries(incoming)) {
    if (value == null) {
      continue
    }

    const isOlder =
      !rowKeys.has(key) &&
      (sleepSessionKeySet.has(key) && sessionAge !== 0 ? sessionAge < 0 : olderKeys.has(key))

    if (isOlder && row[key] != null) {
      kept ||= key !== "sourceUpdatedAt" && row[key] !== value
      continue
    }

    row[key] = value
  }

  return { row: row as unknown as DailyMetricRow, kept }
}
