import { db } from "../db"
import { writeIncomingTagEntries } from "../tags/store"
import { fetchOuraCollection, OuraApiError } from "./client"
import { assertImportRunActive, ImportRunCancelledError } from "./importRun"
import {
  getRecordDay,
  mapTagEntries,
  mergeDailyMetrics,
  mergeWithStoredRow,
  type OuraDailyActivity,
  type OuraDailySummary,
  type OuraRecord,
  type OuraSleepSession,
  type OuraTag
} from "./normalizer"

// `beforeFetch` runs after the import run is registered, so slow work the
// caller needs first (checking a new key) is covered by the wipe guard too.
export async function syncOuraRange(
  accessToken: string,
  startDate: string,
  endDate: string,
  options: { beforeFetch?: () => Promise<void> } = {}
) {
  const importRunId = crypto.randomUUID()
  const startedAt = new Date().toISOString()

  await db.importRuns.add({
    id: importRunId,
    startedAt,
    finishedAt: null,
    status: "running",
    startDate,
    endDate,
    recordsSynced: 0,
    errorMessage: null,
    source: "api_sync"
  })

  try {
    await options.beforeFetch?.()

    // Oura leaves out the end date itself, so ask for one day more and drop
    // anything after the chosen range in case a collection does include it.
    const range = { start_date: startDate, end_date: getNextDay(endDate) }
    const skippedCollections: string[] = []
    const required = async <T extends OuraRecord>(path: string) =>
      (await fetchOuraCollection<T>(accessToken, path, range)).filter(
        (record) => (getRecordDay(record) ?? "") <= endDate
      )
    // Oura answers 403 for a collection whose scope the user did not grant
    // (or one their membership does not include). Those are skipped so the
    // rest of the sync still lands; the core scores and tags stay required.
    const optional = async <T extends OuraRecord>(path: string) => {
      try {
        return await required<T>(path)
      } catch (error) {
        if (error instanceof OuraApiError && error.status === 403) {
          skippedCollections.push(path)
          return []
        }

        throw error
      }
    }

    const [
      dailySleep,
      dailyReadiness,
      dailyActivity,
      sleepSessions,
      // The enhanced tag collection matches the shape file imports use
      // (custom names and tag type codes); the legacy "tag" collection
      // stores labels differently.
      tags,
      dailySpo2,
      dailyStress,
      dailyResilience,
      cardiovascularAge,
      vo2Max,
      workouts
    ] = await Promise.all([
      required<OuraDailySummary>("daily_sleep"),
      required<OuraDailySummary>("daily_readiness"),
      required<OuraDailyActivity>("daily_activity"),
      required<OuraSleepSession>("sleep"),
      required<OuraTag>("enhanced_tag"),
      optional<OuraDailySummary>("daily_spo2"),
      optional<OuraDailySummary>("daily_stress"),
      optional<OuraDailySummary>("daily_resilience"),
      optional<OuraDailySummary>("daily_cardiovascular_age"),
      optional<OuraDailySummary>("vO2_max"),
      optional<OuraDailySummary>("workout")
    ])

    const dailyMetrics = mergeDailyMetrics({
      cardiovascularAge,
      dailyActivity,
      dailyReadiness,
      dailyResilience,
      dailySleep,
      dailySpo2,
      dailyStress,
      sleepSessions,
      // The API has no smoothed series; the per-day value fills the field.
      smoothedCardiovascularAge: [],
      vo2Max,
      workouts,
      workoutsCovered: !skippedCollections.includes("workout")
    })
    const tagEntries = mapTagEntries(tags)

    await db.transaction(
      "rw",
      ["dailyMetrics", "tagEntries", "deletedTagIds", "importRuns"],
      async (tx) => {
        await assertImportRunActive(tx, importRunId)

        // Merge into any previously stored rows, so a sync that skipped a
        // collection (or a day missing from the API) does not null out
        // fields from an earlier file import.
        const storedRows = await tx.dailyMetrics.bulkGet(
          dailyMetrics.map((metric) => metric.date)
        )

        await tx.dailyMetrics.bulkPut(
          dailyMetrics.map((metric, index) =>
            mergeWithStoredRow(storedRows[index], metric)
          )
        )

        // Skips tags the user deleted and keeps local renames and notes,
        // so a resync does not undo app edits.
        await writeIncomingTagEntries(tx, tagEntries)
        await tx.importRuns.update(importRunId, {
          finishedAt: new Date().toISOString(),
          status: "success",
          recordsSynced: dailyMetrics.length + tagEntries.length
        })
      }
    )

    return {
      dailyMetrics,
      skippedCollections,
      tagEntries
    }
  } catch (error) {
    if (error instanceof ImportRunCancelledError) {
      throw error
    }

    await db.importRuns.update(importRunId, {
      finishedAt: new Date().toISOString(),
      status: "error",
      // Persist only fixed text and the HTTP status: Oura's error detail is
      // untrusted text, and other exceptions can carry arbitrary content.
      errorMessage:
        error instanceof OuraApiError
          ? `Oura sync failed (HTTP ${error.status}).`
          : "Oura sync failed."
    })

    throw error
  }
}

function getNextDay(day: string) {
  const date = new Date(`${day}T00:00:00.000Z`)

  date.setUTCDate(date.getUTCDate() + 1)

  return date.toISOString().slice(0, 10)
}
