import { isCalendarDate } from "../calendarDate"
import type { DailyMetricRow, TagEntryRow } from "../db/types"

export type OuraRecord = Record<string, unknown>

// Tags every Oura account has. The phone app offers them before the user has
// any tags of their own.
export const ouraTagLabels = [
  "alcohol",
  "blackout curtains",
  "blue light blockers",
  "dreams",
  "full moon",
  "high altitude",
  "home office",
  "late coffee",
  "late meal",
  "late screen time",
  "late work",
  "light therapy",
  "new bed",
  "nightmares",
  "no caffeine",
  "noisy",
  "social gathering",
  "stress",
  "temp high",
  "temp low"
]

const canonicalOuraTagLabels = new Map(
  ouraTagLabels.map((label) => [getTagKey(label), label])
)

const sleepPrefixedUniversalTagKeys = new Set([
  "alcohol",
  "blackout curtains",
  "blue light blockers",
  "dreams",
  "full moon",
  "late coffee",
  "late screen time",
  "late meal",
  "late work",
  "new bed",
  "nightmares",
  "noisy",
  "stress",
  "temp high",
  "temp low"
].map(getTagKey))

export type OuraDailySummary = OuraRecord
export type OuraDailyActivity = OuraRecord
export type OuraSleepSession = OuraRecord
export type OuraTag = OuraRecord

export interface OuraMetricInput {
  cardiovascularAge: OuraDailySummary[]
  dailyActivity: OuraDailyActivity[]
  dailyReadiness: OuraDailySummary[]
  dailyResilience: OuraDailySummary[]
  dailySleep: OuraDailySummary[]
  dailySpo2: OuraDailySummary[]
  dailyStress: OuraDailySummary[]
  sleepSessions: OuraSleepSession[]
  smoothedCardiovascularAge: OuraDailySummary[]
  vo2Max: OuraDailySummary[]
  workouts: OuraRecord[]
  // True when the input includes a workout source, so days without a
  // workout record inside the source's span mean zero workouts rather than
  // unknown.
  workoutsCovered?: boolean
}

const resilienceLevelScores = new Map([
  ["limited", 1],
  ["adequate", 2],
  ["solid", 3],
  ["strong", 4],
  ["exceptional", 5]
])

export function mergeDailyMetrics(input: OuraMetricInput) {
  const syncedAt = new Date().toISOString()
  const rowsByDate = new Map<string, DailyMetricRow>()

  input.dailySleep.forEach((record) => {
    const day = getRecordDay(record)

    if (!day) {
      return
    }

    const row = getDailyRow(rowsByDate, day, syncedAt)

    row.sleepScore = getNumber(record, "score", "Score") ?? null
    row.sleepContributorDeepSleep =
      getContributor(record, "deep_sleep", "DeepSleep") ?? null
    row.sleepContributorEfficiency =
      getContributor(record, "efficiency", "Efficiency") ?? null
    row.sleepContributorLatency =
      getContributor(record, "latency", "Latency") ?? null
    row.sleepContributorRemSleep =
      getContributor(record, "rem_sleep", "RemSleep") ?? null
    row.sleepContributorRestfulness =
      getContributor(record, "restfulness", "Restfulness") ?? null
    row.sleepContributorTiming =
      getContributor(record, "timing", "Timing") ?? null
    row.sleepContributorTotalSleep =
      getContributor(record, "total_sleep", "TotalSleep") ?? null
  })

  input.dailyReadiness.forEach((record) => {
    const day = getRecordDay(record)

    if (!day) {
      return
    }

    const row = getDailyRow(rowsByDate, day, syncedAt)

    row.readinessScore = getNumber(record, "score", "Score") ?? null
    row.readinessContributorActivityBalance =
      getContributor(record, "activity_balance", "ActivityBalance") ?? null
    row.readinessContributorBodyTemperature =
      getContributor(record, "body_temperature", "BodyTemperature") ?? null
    row.readinessContributorHrvBalance =
      getContributor(record, "hrv_balance", "HrvBalance") ?? null
    row.readinessContributorPreviousDayActivity =
      getContributor(record, "previous_day_activity", "PreviousDayActivity") ??
      null
    row.readinessContributorPreviousNight =
      getContributor(record, "previous_night", "PreviousNight") ?? null
    row.readinessContributorRecoveryIndex =
      getContributor(record, "recovery_index", "RecoveryIndex") ?? null
    row.readinessContributorRestingHeartRate =
      getContributor(record, "resting_heart_rate", "RestingHeartRate") ?? null
    row.readinessContributorSleepBalance =
      getContributor(record, "sleep_balance", "SleepBalance") ?? null
  })

  input.dailyActivity.forEach((record) => {
    const day = getRecordDay(record)

    if (!day) {
      return
    }

    const row = getDailyRow(rowsByDate, day, syncedAt)

    row.activityScore = getNumber(record, "score", "Score") ?? null
    row.activeCalories = getNumber(record, "active_calories", "ActiveCalories")
    row.activityContributorMeetDailyTargets =
      getContributor(record, "meet_daily_targets", "MeetDailyTargets") ?? null
    row.activityContributorMoveEveryHour =
      getContributor(record, "move_every_hour", "MoveEveryHour") ?? null
    row.activityContributorRecoveryTime =
      getContributor(record, "recovery_time", "RecoveryTime") ?? null
    row.activityContributorStayActive =
      getContributor(record, "stay_active", "StayActive") ?? null
    row.activityContributorTrainingFrequency =
      getContributor(record, "training_frequency", "TrainingFrequency") ?? null
    row.activityContributorTrainingVolume =
      getContributor(record, "training_volume", "TrainingVolume") ?? null
    row.averageMetMinutes = getNumber(
      record,
      "average_met_minutes",
      "AverageMetMinutes"
    )
    row.equivalentWalkingDistance = getNumber(
      record,
      "equivalent_walking_distance",
      "EquivalentWalkingDistance"
    )
    row.highActivityMetMinutes = getNumber(
      record,
      "high_activity_met_minutes",
      "HighActivityMetMinutes"
    )
    row.highActivityMinutes = secondsToMinutes(
      getNumber(record, "high_activity_time", "HighActivityTime")
    )
    row.lowActivityMinutes = secondsToMinutes(
      getNumber(record, "low_activity_time", "LowActivityTime")
    )
    row.mediumActivityMetMinutes = getNumber(
      record,
      "medium_activity_met_minutes",
      "MediumActivityMetMinutes"
    )
    row.mediumActivityMinutes = secondsToMinutes(
      getNumber(record, "medium_activity_time", "MediumActivityTime")
    )
    row.nonWearMinutes = secondsToMinutes(
      getNumber(record, "non_wear_time", "NonWearTime")
    )
    row.restingMinutes = secondsToMinutes(
      getNumber(record, "resting_time", "RestingTime")
    )
    row.sedentaryMinutes = secondsToMinutes(
      getNumber(record, "sedentary_time", "SedentaryTime")
    )
    row.steps = getNumber(record, "steps", "Steps")
    row.targetCalories = getNumber(record, "target_calories", "TargetCalories")
    row.totalCalories = getNumber(record, "total_calories", "TotalCalories")
  })

  input.dailySpo2.forEach((record) => {
    const day = getRecordDay(record)

    if (!day) {
      return
    }

    const row = getDailyRow(rowsByDate, day, syncedAt)

    row.spo2AveragePercentage =
      getNestedNumber(
        record,
        ["spo2_percentage", "Spo2Percentage"],
        "average",
        "Average"
      ) ?? null
    row.breathingDisturbanceIndex =
      getNumber(
        record,
        "breathing_disturbance_index",
        "BreathingDisturbanceIndex"
      ) ?? null
  })

  input.dailyStress.forEach((record) => {
    const day = getRecordDay(record)

    if (!day) {
      return
    }

    const row = getDailyRow(rowsByDate, day, syncedAt)

    row.stressHighMinutes = secondsToMinutes(
      getNumber(record, "stress_high", "StressHigh")
    )
    row.recoveryHighMinutes = secondsToMinutes(
      getNumber(record, "recovery_high", "RecoveryHigh")
    )
  })

  input.dailyResilience.forEach((record) => {
    const day = getRecordDay(record)

    if (!day) {
      return
    }

    const row = getDailyRow(rowsByDate, day, syncedAt)
    const level = getString(record, "level", "Level")

    row.resilienceLevelScore = level
      ? (resilienceLevelScores.get(level.toLowerCase()) ?? null)
      : null
    row.resilienceContributorSleepRecovery =
      getContributor(record, "sleep_recovery", "SleepRecovery") ?? null
    row.resilienceContributorDaytimeRecovery =
      getContributor(record, "daytime_recovery", "DaytimeRecovery") ?? null
    row.resilienceContributorStress =
      getContributor(record, "stress", "Stress") ?? null
  })

  input.smoothedCardiovascularAge.forEach((record) => {
    const day = getRecordDay(record)

    if (!day) {
      return
    }

    const row = getDailyRow(rowsByDate, day, syncedAt)

    row.cardiovascularAge =
      getNumber(record, "cardiovascular_age", "CardiovascularAge") ??
      row.cardiovascularAge
    row.pulseWaveVelocity =
      getNumber(record, "pulse_wave_velocity", "PulseWaveVelocity") ??
      row.pulseWaveVelocity
  })

  // Processed after the smoothed file so the per-day value wins when both exist.
  input.cardiovascularAge.forEach((record) => {
    const day = getRecordDay(record)

    if (!day) {
      return
    }

    const row = getDailyRow(rowsByDate, day, syncedAt)

    row.cardiovascularAge =
      getNumber(record, "vascular_age", "VascularAge") ?? row.cardiovascularAge
    row.pulseWaveVelocity =
      getNumber(record, "pulse_wave_velocity", "PulseWaveVelocity") ??
      row.pulseWaveVelocity
  })

  input.vo2Max.forEach((record) => {
    const day = getRecordDay(record)

    if (!day) {
      return
    }

    const row = getDailyRow(rowsByDate, day, syncedAt)

    row.vo2Max = getNumber(record, "vo2_max", "Vo2Max") ?? null
  })

  dedupeSourceRecords(input.workouts).forEach((record) => {
    const day = getRecordDay(record)

    if (!day) {
      return
    }

    const row = getDailyRow(rowsByDate, day, syncedAt)

    row.workoutCount = (row.workoutCount ?? 0) + 1

    const calories = getNumber(record, "calories", "Calories")

    if (calories !== null) {
      row.workoutCalories = (row.workoutCalories ?? 0) + calories
    }

    const minutes = getWorkoutMinutes(record)

    if (minutes !== null) {
      row.workoutMinutes = (row.workoutMinutes ?? 0) + minutes
    }
  })

  const sleepSessionsByDay = new Map<string, OuraRecord[]>()

  dedupeSourceRecords(input.sleepSessions).forEach((record) => {
    const day = getRecordDay(record)

    if (!day || !isSleepSession(record)) {
      return
    }

    const sessions = sleepSessionsByDay.get(day) ?? []
    sessions.push(record)
    sleepSessionsByDay.set(day, sessions)
  })

  sleepSessionsByDay.forEach((sessions, day) => {
    const row = getDailyRow(rowsByDate, day, syncedAt)
    // Durations are summed across the day's sessions and rate-like metrics
    // are weighted by sleep duration, so naps contribute proportionally
    // instead of overwriting the main night. Bedtimes, latency, resting
    // heart rate, and score deltas describe a single night, so they come
    // from the longest session.
    const mainSession = getLongestSleepSession(sessions)

    row.averageBreath =
      getWeightedSessionAverage(sessions, "average_breath", "AverageBreath") ??
      row.averageBreath
    row.averageHeartRate =
      getWeightedSessionAverage(
        sessions,
        "average_heart_rate",
        "AverageHeartRate"
      ) ?? row.averageHeartRate
    row.averageHrv =
      getWeightedSessionAverage(sessions, "average_hrv", "AverageHrv") ??
      row.averageHrv
    row.sleepEfficiency =
      getCombinedSleepEfficiency(sessions) ??
      getWeightedSessionAverage(sessions, "efficiency", "Efficiency") ??
      row.sleepEfficiency
    row.awakeMinutes =
      secondsToMinutes(getSessionSum(sessions, "awake_time", "AwakeTime")) ??
      row.awakeMinutes
    row.deepSleepMinutes = secondsToMinutes(
      getSessionSum(sessions, "deep_sleep_duration", "DeepSleepDuration")
    )
    row.lightSleepMinutes =
      secondsToMinutes(
        getSessionSum(sessions, "light_sleep_duration", "LightSleepDuration")
      ) ?? row.lightSleepMinutes
    row.remSleepMinutes = secondsToMinutes(
      getSessionSum(sessions, "rem_sleep_duration", "RemSleepDuration")
    )
    row.timeInBedMinutes = secondsToMinutes(
      getSessionSum(sessions, "time_in_bed", "TimeInBed")
    )
    row.totalSleepMinutes = secondsToMinutes(
      getSessionSum(sessions, "total_sleep_duration", "TotalSleepDuration")
    )
    row.restlessPeriods =
      getSessionSum(sessions, "restless_periods", "RestlessPeriods") ??
      row.restlessPeriods
    row.restingHeartRate =
      getNumber(mainSession, "lowest_heart_rate", "LowestHeartRate") ??
      getSessionMin(sessions, "lowest_heart_rate", "LowestHeartRate") ??
      row.restingHeartRate
    row.sleepLatencyMinutes = secondsToMinutes(
      getNumber(mainSession, "latency", "Latency")
    )
    row.readinessScoreDelta =
      getNumber(mainSession, "readiness_score_delta", "ReadinessScoreDelta") ??
      row.readinessScoreDelta
    row.sleepScoreDelta =
      getNumber(mainSession, "sleep_score_delta", "SleepScoreDelta") ??
      row.sleepScoreDelta
    row.bedtimeStart =
      getString(mainSession, "bedtime_start", "BedtimeStart") ??
      row.bedtimeStart
    row.bedtimeEnd =
      getString(mainSession, "bedtime_end", "BedtimeEnd") ?? row.bedtimeEnd
    row.sourceUpdatedAt =
      getString(mainSession, "updated_at", "UpdatedAt", "InsertedDate") ??
      row.sourceUpdatedAt
  })

  if (input.workoutsCovered) {
    // A workout source lists every workout in the span it covers, so a day
    // inside that span without one had none. Without the zeros, workout
    // averages would only compare workout days with workout days ("per
    // workout day" rather than "per day"). The span runs from the first to
    // the last workout in the source: days outside it (or every day, for a
    // source with no workouts) stay unknown, so an older or partial workout
    // file never overwrites stored totals with zeros. Days that do have a
    // workout keep null minutes or calories when the records lack them;
    // those are unknown, not zero.
    let firstWorkoutDay: string | null = null
    let lastWorkoutDay: string | null = null
    for (const record of input.workouts) {
      const day = getRecordDay(record)
      if (!day) continue
      if (firstWorkoutDay === null || day < firstWorkoutDay) firstWorkoutDay = day
      if (lastWorkoutDay === null || day > lastWorkoutDay) lastWorkoutDay = day
    }
    if (firstWorkoutDay !== null && lastWorkoutDay !== null) {
      for (const row of rowsByDate.values()) {
        if (
          row.workoutCount == null &&
          row.date >= firstWorkoutDay &&
          row.date <= lastWorkoutDay
        ) {
          row.workoutCount = 0
          row.workoutMinutes = 0
          row.workoutCalories = 0
        }
      }
    }
  }

  return Array.from(rowsByDate.values()).sort((left, right) =>
    left.date.localeCompare(right.date)
  )
}

// Workouts and sleep sessions are summed per day, so the same source entity
// arriving twice (overlapping export files, or two ZIPs selected together)
// would be counted twice. Keep one copy per stable source id: the most
// recently updated one, or the later copy when neither carries a usable
// update time. Records without an id are distinct entities and all kept.
export function dedupeSourceRecords(records: OuraRecord[]) {
  const byId = new Map<string, OuraRecord>()
  const result: (OuraRecord | string)[] = []

  for (const record of records) {
    const id = getString(record, "id", "ID")

    if (!id) {
      result.push(record)
      continue
    }

    const existing = byId.get(id)

    if (!existing) {
      result.push(id)
      byId.set(id, record)
    } else if (getUpdatedAtTime(record) >= getUpdatedAtTime(existing)) {
      byId.set(id, record)
    }
  }

  return result.map((item) =>
    typeof item === "string" ? (byId.get(item) as OuraRecord) : item
  )
}

function getUpdatedAtTime(record: OuraRecord) {
  const value = getString(record, "updated_at", "UpdatedAt", "InsertedDate")
  const time = value ? new Date(value).getTime() : Number.NaN

  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY
}

// Merge an incoming row into any previously stored row so importing or
// syncing a subset of sources does not null out metrics that came from an
// earlier import (imports carry file-only fields a sync never fetches).
export function mergeWithStoredRow(
  storedRow: DailyMetricRow | undefined,
  incomingRow: DailyMetricRow
): DailyMetricRow {
  if (!storedRow) {
    return incomingRow
  }

  const mergedRow: Record<string, unknown> = { ...storedRow }

  for (const [key, value] of Object.entries(incomingRow)) {
    if (value !== null && value !== undefined) {
      mergedRow[key] = value
    }
  }

  return mergedRow as unknown as DailyMetricRow
}

// Oura's export lists the user's custom tags in customtagtype.csv (`id`,
// `name`), while tag.csv refers to them only by that id. Build the lookup
// used to turn those ids back into the names the user gave them.
export function buildCustomTagNames(rows: OuraRecord[]) {
  const names = new Map<string, string>()

  for (const row of rows) {
    const id = getString(row, "id", "ID")
    const name = getString(row, "name", "Name")

    if (id && name) {
      names.set(id.toLowerCase(), name)
    }
  }

  return names
}

export function mapTagEntries(
  tags: OuraTag[],
  customTagNames?: ReadonlyMap<string, string>
) {
  return mapTagRecords(tags, customTagNames).entries
}

// Maps tag records to rows and counts the ones that give no tag, so the
// import can say so: notes without a tag, and labels it could not read.
export function mapTagRecords(
  tags: OuraTag[],
  customTagNames: ReadonlyMap<string, string> = new Map()
) {
  let notesWithoutTag = 0
  let unreadableTags = 0
  const labeledTags = tags.flatMap((tag) => {
    const expanded = expandLegacyTagRecord(tag, customTagNames)

    // Records with an invalid date are counted as such, not twice.
    if (getRecordDay(tag)) {
      if (expanded === "unreadable") {
        unreadableTags += 1
      } else if (
        !expanded.some((record) => getTagRecordLabel(record)) &&
        getString(tag, "comment", "Comment", "text")
      ) {
        notesWithoutTag += 1
      }
    }

    return expanded === "unreadable" ? [] : expanded
  })

  return {
    entries: mapLabeledTagRecords(labeledTags),
    notesWithoutTag,
    unreadableTags
  }
}

function getNamedTagLabel(tag: OuraTag) {
  return (
    getString(tag, "custom_tag_name", "CustomTagName", "CustomName") ??
    getString(tag, "tag_type_code", "TagTypeCode")
  )
}

function getTagRecordLabel(tag: OuraTag) {
  return normalizeTagLabel(getNamedTagLabel(tag) ?? getString(tag, "text"))
}

function mapLabeledTagRecords(tags: OuraTag[]) {
  const syncedAt = new Date().toISOString()
  // Rows lacking both an id and a StartTime share the same fallback id per
  // day and label; count occurrences so duplicates do not collapse in
  // bulkPut. The first occurrence keeps the unsuffixed id so existing
  // stored rows and tombstones still match.
  const fallbackIdCounts = new Map<string, number>()

  return tags
    .flatMap((tag): TagEntryRow[] => {
      const date = getRecordDay(tag)
      const namedLabel = getNamedTagLabel(tag)
      const textValue = getString(tag, "text")
      const label = getTagRecordLabel(tag)

      if (!date || !label) {
        return []
      }

      let id = getString(tag, "id", "ID", "EnhancedTagKey")

      if (!id) {
        const idLabel = normalizeTagLabel(namedLabel ?? textValue, getFirstTagKey)
        const fallbackId = `${date}-${idLabel}-${getString(tag, "StartTime") ?? ""}`
        const occurrence = fallbackIdCounts.get(fallbackId) ?? 0

        fallbackIdCounts.set(fallbackId, occurrence + 1)
        id = occurrence === 0 ? fallbackId : `${fallbackId}-${occurrence + 1}`
      }

      return [
        {
          id,
          date,
          tag: label,
          // Only fall back to "text" as the comment when it did not already
          // serve as the label; otherwise the label would repeat as its own
          // comment.
          comment:
            getString(tag, "comment", "Comment") ??
            (namedLabel ? textValue : null),
          source: "oura",
          sourceUpdatedAt:
            getString(tag, "updated_at", "UpdatedAt", "InsertedDate") ?? null,
          syncedAt
        }
      ]
    })
}

// Oura's legacy `tag` collection stores labels in a `tags` string array and
// uses `text` as a free-text note. Split such a record into one
// enhanced-tag-shaped record per label so the note never becomes the label.
// Each entry's id pairs the record id with its label, not its array
// position, so reordering or removing labels in an updated record cannot
// hand one label's id (and any deletion tombstone) to another.
// Custom tags appear in that array as the id of their customtagtype row; the
// entry id keeps that raw id, so a later import that can resolve the name
// updates the same row instead of adding a second one.
// A record whose list cannot be read is reported instead: its note must not
// turn into a tag name.
function expandLegacyTagRecord(
  tag: OuraTag,
  customTagNames: ReadonlyMap<string, string>
): OuraTag[] | "unreadable" {
  const hasLabelList = "tags" in tag || "Tags" in tag

  if (!hasLabelList || getNamedTagLabel(tag)) {
    return [tag]
  }

  const legacyLabels = parseLegacyTagLabels(tag.tags ?? tag.Tags)

  if (!legacyLabels) {
    return "unreadable"
  }

  const labels = Array.from(
    new Set(
      legacyLabels
        .filter((label): label is string => typeof label === "string")
        .map((label) => label.trim())
        .filter((label) => label !== "")
    )
  )
  const id = getString(tag, "id", "ID")
  const comment = getString(tag, "text")
  const { tags: _tags, Tags: _legacyTags, text: _text, ...rest } = tag

  return labels.map((label) => ({
    ...rest,
    ...(id ? { id: `${id}:${label}` } : {}),
    comment,
    ...(customTagIdPattern.test(label)
      ? { custom_tag_name: getCustomTagName(label, customTagNames) }
      : { tag_type_code: label })
  }))
}

const customTagIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Falls back to a short, readable placeholder when the export has no name for
// the id (customtagtype.csv missing, or the custom tag was deleted in Oura),
// keeping distinct unknown tags apart so each can be renamed in Settings.
function getCustomTagName(
  id: string,
  customTagNames: ReadonlyMap<string, string>
) {
  return (
    customTagNames.get(id.toLowerCase()) ??
    `Custom tag ${id.slice(0, 8).toLowerCase()}`
  )
}

// JSON imports carry the legacy `tags` field as a real array, but CSV exports
// serialize it as a list literal: JSON (`["a"]`) or Python repr (`['a']`).
// Decode it only here so other fields keep their raw string values. Null
// means the value is there but unreadable; a blank one is an empty list.
function parseLegacyTagLabels(value: unknown): unknown[] | null {
  if (value == null || Array.isArray(value)) {
    return value ?? []
  }

  if (typeof value !== "string") {
    return null
  }

  const trimmedValue = value.trim()

  if (trimmedValue === "") {
    return []
  }

  try {
    const parsed: unknown = JSON.parse(trimmedValue)

    return Array.isArray(parsed) ? parsed : null
  } catch {
    return parsePythonStringList(trimmedValue)
  }
}

const pythonString = /'((?:[^'\\]|\\[^])*)'|"((?:[^"\\]|\\[^])*)"|None/y
const pythonEscape = /\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|U([0-9a-f]{8})|([^]))/gi
const pythonControlEscapes: Record<string, string> = { n: "\n", r: "\r", t: "\t" }

// Reads a Python list of strings, where a string takes double quotes when it
// contains an apostrophe. Replacing quotes instead would break such labels.
function parsePythonStringList(value: string): string[] | null {
  if (!value.startsWith("[") || !value.endsWith("]")) {
    return null
  }

  const body = value.slice(1, -1).trim()
  const labels: string[] = []
  let cursor = 0

  while (cursor < body.length) {
    pythonString.lastIndex = cursor
    const match = pythonString.exec(body)

    if (!match) {
      return null
    }

    const text = match[1] ?? match[2]

    if (text !== undefined) {
      labels.push(
        text.replace(pythonEscape, (_escape, x, u, U, character: string) => {
          const code = x ?? u ?? U

          return code
            ? toCharacter(Number.parseInt(code, 16))
            : (pythonControlEscapes[character] ?? character)
        })
      )
    }

    cursor = pythonString.lastIndex
    const separator = /\s*(?:,\s*|$)/y
    separator.lastIndex = cursor

    if (!separator.test(body)) {
      return null
    }

    cursor = separator.lastIndex
  }

  return labels
}

function toCharacter(code: number) {
  return code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd"
}

function getDailyRow(
  rowsByDate: Map<string, DailyMetricRow>,
  date: string,
  syncedAt: string
) {
  const existingRow = rowsByDate.get(date)

  if (existingRow) {
    return existingRow
  }

  const row: DailyMetricRow = {
    activeCalories: null,
    activityContributorMeetDailyTargets: null,
    activityContributorMoveEveryHour: null,
    activityContributorRecoveryTime: null,
    activityContributorStayActive: null,
    activityContributorTrainingFrequency: null,
    activityContributorTrainingVolume: null,
    date,
    sleepScore: null,
    readinessScore: null,
    activityScore: null,
    averageBreath: null,
    averageHeartRate: null,
    hrvBalance: null,
    averageHrv: null,
    averageMetMinutes: null,
    awakeMinutes: null,
    breathingDisturbanceIndex: null,
    cardiovascularAge: null,
    pulseWaveVelocity: null,
    recoveryHighMinutes: null,
    resilienceContributorDaytimeRecovery: null,
    resilienceContributorSleepRecovery: null,
    resilienceContributorStress: null,
    resilienceLevelScore: null,
    spo2AveragePercentage: null,
    stressHighMinutes: null,
    vo2Max: null,
    workoutCalories: null,
    workoutCount: null,
    workoutMinutes: null,
    equivalentWalkingDistance: null,
    highActivityMetMinutes: null,
    highActivityMinutes: null,
    lightSleepMinutes: null,
    lowActivityMinutes: null,
    mediumActivityMetMinutes: null,
    mediumActivityMinutes: null,
    nonWearMinutes: null,
    readinessContributorActivityBalance: null,
    readinessContributorBodyTemperature: null,
    readinessContributorHrvBalance: null,
    readinessContributorPreviousDayActivity: null,
    readinessContributorPreviousNight: null,
    readinessContributorRecoveryIndex: null,
    readinessContributorRestingHeartRate: null,
    readinessContributorSleepBalance: null,
    readinessScoreDelta: null,
    restingMinutes: null,
    restingHeartRate: null,
    restlessPeriods: null,
    sedentaryMinutes: null,
    sleepContributorDeepSleep: null,
    sleepContributorEfficiency: null,
    sleepContributorLatency: null,
    sleepContributorRemSleep: null,
    sleepContributorRestfulness: null,
    sleepContributorTiming: null,
    sleepContributorTotalSleep: null,
    sleepEfficiency: null,
    sleepLatencyMinutes: null,
    sleepScoreDelta: null,
    steps: null,
    targetCalories: null,
    timeInBedMinutes: null,
    totalCalories: null,
    deepSleepMinutes: null,
    remSleepMinutes: null,
    totalSleepMinutes: null,
    bedtimeStart: null,
    bedtimeEnd: null,
    sourceUpdatedAt: null,
    syncedAt
  }

  rowsByDate.set(date, row)

  return row
}

function getContributor(
  record: OuraRecord,
  snakeCaseName: string,
  pascalCaseName: string
) {
  const contributors = parseRecordValue(
    record.contributors ?? record.Contributors
  )

  if (isRecord(contributors)) {
    return getNumber(contributors, snakeCaseName, pascalCaseName)
  }

  return getNumber(record, `Contributors${pascalCaseName}`)
}

// Rest periods are lying down without sleep; they carry no sleep metrics.
function isSleepSession(record: OuraRecord) {
  const sessionType = getString(record, "type", "Type")

  return !sessionType || (sessionType !== "rest" && sessionType !== "deleted")
}

function getLongestSleepSession(sessions: OuraRecord[]) {
  return sessions.reduce((longest, session) =>
    getSleepSessionDuration(session) > getSleepSessionDuration(longest)
      ? session
      : longest
  )
}

function getSleepSessionDuration(session: OuraRecord) {
  return (
    getNumber(session, "total_sleep_duration", "TotalSleepDuration") ??
    getNumber(session, "time_in_bed", "TimeInBed") ??
    0
  )
}

function getSessionSum(
  sessions: OuraRecord[],
  snakeCaseName: string,
  pascalCaseName: string
) {
  const values = sessions
    .map((session) => getNumber(session, snakeCaseName, pascalCaseName))
    .filter((value): value is number => value !== null)

  return values.length > 0
    ? values.reduce((total, value) => total + value, 0)
    : null
}

function getSessionMin(
  sessions: OuraRecord[],
  snakeCaseName: string,
  pascalCaseName: string
) {
  const values = sessions
    .map((session) => getNumber(session, snakeCaseName, pascalCaseName))
    .filter((value): value is number => value !== null)

  return values.length > 0 ? Math.min(...values) : null
}

// Efficiency is a ratio (sleep / time in bed), so several sessions combine
// as total sleep over total time in bed. Averaging the per-session ratios
// weighted by sleep time would overweight the efficient sessions. A single
// session keeps Oura's own value; days where a session lacks either
// duration fall back to the weighted average.
function getCombinedSleepEfficiency(sessions: OuraRecord[]) {
  if (sessions.length < 2) {
    return null
  }

  let sleepTotal = 0
  let bedTotal = 0

  for (const session of sessions) {
    const sleep = getNumber(
      session,
      "total_sleep_duration",
      "TotalSleepDuration"
    )
    const bed = getNumber(session, "time_in_bed", "TimeInBed")

    if (sleep === null || bed === null || bed <= 0 || sleep < 0) {
      return null
    }

    sleepTotal += sleep
    bedTotal += bed
  }

  return Math.round(Math.min(sleepTotal / bedTotal, 1) * 1000) / 10
}

function getWeightedSessionAverage(
  sessions: OuraRecord[],
  snakeCaseName: string,
  pascalCaseName: string
) {
  let weightedTotal = 0
  let weightTotal = 0

  for (const session of sessions) {
    const value = getNumber(session, snakeCaseName, pascalCaseName)

    if (value === null) {
      continue
    }

    const weight = getSleepSessionDuration(session) || 1
    weightedTotal += value * weight
    weightTotal += weight
  }

  return weightTotal > 0
    ? Math.round((weightedTotal / weightTotal) * 10) / 10
    : null
}

function getWorkoutMinutes(record: OuraRecord) {
  const start = getString(record, "start_datetime", "StartDatetime")
  const end = getString(record, "end_datetime", "EndDatetime")

  if (!start || !end) {
    return null
  }

  const elapsedMs = new Date(end).getTime() - new Date(start).getTime()

  return Number.isFinite(elapsedMs) && elapsedMs > 0
    ? Math.round(elapsedMs / 60_000)
    : null
}

function getNestedNumber(
  record: OuraRecord,
  outerKeys: string[],
  snakeCaseName: string,
  pascalCaseName: string
) {
  const container = getValue(record, outerKeys)

  return isRecord(container)
    ? getNumber(container, snakeCaseName, pascalCaseName)
    : null
}

function getNumber(record: OuraRecord, ...keys: string[]) {
  const value = getValue(record, keys)

  if (typeof value === "number" && Number.isFinite(value)) {
    return value
  }

  if (typeof value === "string" && value.trim() !== "") {
    const numericValue = Number(value)

    return Number.isFinite(numericValue) ? numericValue : null
  }

  return null
}

function getString(record: OuraRecord, ...keys: string[]) {
  const value = getValue(record, keys)

  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : null
}

function getValue(record: OuraRecord, keys: string[]) {
  for (const key of keys) {
    const value = parseRecordValue(record[key])

    if (value != null && value !== "") {
      return value
    }
  }

  for (const key of keys) {
    const normalizedKey = normalizeRecordKey(key)

    for (const [recordKey, value] of Object.entries(record)) {
      const parsedValue = parseRecordValue(value)

      if (
        normalizeRecordKey(recordKey) === normalizedKey &&
        parsedValue != null &&
        parsedValue !== ""
      ) {
        return parsedValue
      }
    }
  }

  return null
}

const directDateKeys = [
    "day",
    "Day",
    "date",
    "Date",
    "calendar_date",
    "CalendarDate",
    "summary_date",
    "SummaryDate",
    "start_day",
    "StartDay",
  "sleep_day",
  "SleepDay"
]
const timestampDateKeys = [
  "timestamp",
  "Timestamp",
  "start_datetime",
  "StartTime",
  "bedtime_start",
  "BedtimeStart"
]

function getRawRecordDay(record: OuraRecord) {
  const value =
    getString(record, ...directDateKeys) ??
    getString(record, ...timestampDateKeys)

  if (!value) {
    return null
  }

  // Only a bare date or a date followed by a time part yields its first ten
  // characters. Anything else ("2026-01-05garbage") is returned whole, so
  // the calendar check rejects it instead of accepting a truncated prefix.
  return /^\d{4}-\d{2}-\d{2}(?:$|[T ])/.test(value) ? value.slice(0, 10) : value
}

// A record's calendar day, or null when it has none or its date is not a
// real YYYY-MM-DD calendar day ("not-a-date", "2026-02-30"). Rows with an
// invalid date are dropped so they can never reach storage or the views.
export function getRecordDay(record: OuraRecord) {
  const day = getRawRecordDay(record)

  return day !== null && isCalendarDate(day) ? day : null
}

export function hasInvalidRecordDay(record: OuraRecord) {
  const day = getRawRecordDay(record)

  return day !== null && !isCalendarDate(day)
}


function normalizeRecordKey(key: string) {
  return key
    .replace(/^\uFEFF/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
}

function isRecord(value: unknown): value is OuraRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function parseRecordValue(value: unknown) {
  if (typeof value !== "string") {
    return value
  }

  const trimmedValue = value.trim()

  if (!trimmedValue.startsWith("{") || !trimmedValue.endsWith("}")) {
    return value
  }

  try {
    return JSON.parse(trimmedValue)
  } catch {
    return parseOuraObjectLiteral(trimmedValue) ?? value
  }
}

function parseOuraObjectLiteral(value: string) {
  const jsonLikeValue = value
    .replace(/'/g, '"')
    .replace(/\bNone\b/g, "null")
    .replace(/\bTrue\b/g, "true")
    .replace(/\bFalse\b/g, "false")

  try {
    return JSON.parse(jsonLikeValue)
  } catch {
    return null
  }
}

export function normalizeTagLabel(value: string | null, toKey = getTagKey) {
  if (!value) {
    return null
  }

  const label = value
    .replace(/^tag_/, "")
    .replace(/_/g, " ")
    .trim()
  const genericLabel = label.replace(/^generic\s+(?=\S)/i, "").trim()
  const sleepLabel = genericLabel.replace(/^sleep\s+(?=\S)/i, "").trim()

  if (
    sleepLabel !== genericLabel &&
    sleepPrefixedUniversalTagKeys.has(toKey(sleepLabel))
  ) {
    return getCanonicalOuraTagLabel(sleepLabel, toKey)
  }

  return getCanonicalOuraTagLabel(genericLabel, toKey)
}

function getCanonicalOuraTagLabel(label: string, toKey: typeof getTagKey) {
  return canonicalOuraTagLabels.get(toKey(label)) ?? label
}

// Ignores spacing and punctuation only. Dropping other characters would turn
// a custom tag like "Stress на роботі" or "Dreams 👍" into Oura's own tag.
function getTagKey(label: string) {
  return label.toLowerCase().replace(/[\s\p{P}]/gu, "")
}

// How labels were matched at first. Stored ids contain labels matched this
// way, so changing it would add those rows again and undo their deletion.
function getFirstTagKey(label: string) {
  return label.toLowerCase().replace(/[^a-z0-9]/g, "")
}

function secondsToMinutes(value: number | null) {
  return value === null ? null : Math.round(value / 60)
}
