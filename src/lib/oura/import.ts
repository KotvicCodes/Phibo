import { guessCsvDelimiter, parseCsvRecords } from "../csv/parseCsv"
import { db } from "../db"
import type { DateSpan, TagEntryRow } from "../db/types"
import { writeIncomingTagEntries } from "../tags/store"
import { readZip } from "../zip/readZip"
import { assertImportRunActive, ImportRunCancelledError } from "./importRun"
import {
  buildCustomTagNames,
  getRecordDay,
  getWorkoutSpan,
  hasInvalidRecordDay,
  mapTagRecords,
  mergeDailyMetrics,
  type OuraMetricInput,
  type OuraRecord,
  type OuraTag
} from "./normalizer"
import { writeDailyMetrics } from "./storedMetrics"

type ImportKind =
  | "cardiovascularAge"
  | "customTagTypes"
  | "dailyActivity"
  | "dailyReadiness"
  | "dailyResilience"
  | "dailySleep"
  | "dailySpo2"
  | "dailyStress"
  | "sleepSessions"
  | "smoothedCardiovascularAge"
  | "tags"
  | "vo2Max"
  | "workouts"

interface ImportFileRecord {
  kind: ImportKind
  name: string
  text: string
}

export interface OuraImportResult {
  dailyMetrics: ReturnType<typeof mergeDailyMetrics>
  filesImported: number
  // Rows skipped because their date is malformed or not a real calendar day.
  invalidDateRows: number
  // Known Oura export files Phibo deliberately does not import
  // (raw time series, device data, recommendations, location).
  ignoredFiles: number
  // Days that kept a saved value because this export is older than it.
  keptDays: number
  skippedFiles: number
  // Notes in the export that belong to no tag, so there is nowhere to keep
  // them, and legacy tag records whose label list could not be read.
  notesWithoutTag: number
  unreadableTags: number
  tagEntries: TagEntryRow[]
  unsupportedFiles: number
}

// Import errors carry a fixed code and a message built only from constant
// text and counts. File names, paths, headers, cell values, and parser or
// exception text can contain personal data, so none of them ever reach a
// displayed or persisted error.
export type OuraImportErrorCode =
  | "no_files"
  | "no_supported_files"
  | "no_usable_rows"
  | "unreadable_archive"

const importErrorMessages: Record<OuraImportErrorCode, string> = {
  no_files: "Choose an Oura export ZIP, JSON, or CSV file.",
  no_supported_files:
    "No supported Oura personal export files found. Import the export ZIP or files named dailyactivity.csv, dailyreadiness.csv, dailysleep.csv, dailyspo2.csv, dailystress.csv, dailyresilience.csv, dailycardiovascularage.csv, sleepmodel.csv, workout.csv, vo2max.csv, enhancedtag.csv, tags.csv, or their Oura-prefixed JSON/CSV equivalents.",
  no_usable_rows:
    "The selected Oura files did not include usable daily metric or tag rows.",
  unreadable_archive: "Could not read that Oura export ZIP file."
}

export const UNEXPECTED_IMPORT_ERROR_MESSAGE =
  "Could not import that Oura export. Check the file and try again."

export class OuraImportError extends Error {
  readonly code: OuraImportErrorCode

  constructor(code: OuraImportErrorCode, counts: ImportFailureCounts = {}) {
    super(`${importErrorMessages[code]}${formatFailureCounts(counts)}`)
    this.name = "OuraImportError"
    this.code = code
  }
}

interface ImportFailureCounts {
  invalidDateRows?: number
  notesWithoutTag?: number
  parsedFiles?: number
  unreadableFiles?: number
  unreadableTags?: number
  unsupportedFiles?: number
}

function formatFailureCounts(counts: ImportFailureCounts) {
  const parts = [
    counts.parsedFiles !== undefined
      ? ` Parsed ${counts.parsedFiles} supported ${pluralFiles(counts.parsedFiles)}.`
      : "",
    counts.unreadableFiles
      ? ` Skipped ${counts.unreadableFiles} unreadable ${pluralFiles(counts.unreadableFiles)}.`
      : "",
    counts.invalidDateRows
      ? ` Skipped ${counts.invalidDateRows} ${counts.invalidDateRows === 1 ? "row" : "rows"} with an invalid date.`
      : "",
    formatSkippedTagRecords(counts),
    counts.unsupportedFiles
      ? ` Ignored ${counts.unsupportedFiles} unrecognized ${pluralFiles(counts.unsupportedFiles)}.`
      : ""
  ]

  return parts.join("")
}

// Also part of the message after a successful import.
export function formatSkippedTagRecords(counts: {
  notesWithoutTag?: number
  unreadableTags?: number
}) {
  const { notesWithoutTag = 0, unreadableTags = 0 } = counts

  return [
    notesWithoutTag > 0
      ? ` Left out ${notesWithoutTag} ${notesWithoutTag === 1 ? "note that has" : "notes that have"} no tag.`
      : "",
    unreadableTags > 0
      ? ` Skipped ${unreadableTags} unreadable tag ${unreadableTags === 1 ? "record" : "records"}.`
      : ""
  ].join("")
}

function pluralFiles(count: number) {
  return count === 1 ? "file" : "files"
}

// The only text an import run may persist: an import error's controlled
// message, or a fixed fallback for anything unexpected.
export function getSafeImportErrorMessage(error: unknown) {
  return error instanceof OuraImportError
    ? error.message
    : UNEXPECTED_IMPORT_ERROR_MESSAGE
}

export async function importOuraFiles(files: File[]) {
  if (files.length === 0) {
    throw new OuraImportError("no_files")
  }

  const startedAt = new Date().toISOString()
  const importRunId = crypto.randomUUID()

  await db.importRuns.add({
    id: importRunId,
    startedAt,
    finishedAt: null,
    status: "running",
    startDate: startedAt.slice(0, 10),
    endDate: startedAt.slice(0, 10),
    recordsSynced: 0,
    errorMessage: null,
    source: "file_import"
  })

  try {
    const expandedFiles = await expandImportFiles(files)

    if (expandedFiles.supported.length === 0) {
      throw new OuraImportError("no_supported_files")
    }

    const metricInput: OuraMetricInput = {
      cardiovascularAge: [],
      dailyActivity: [],
      dailyReadiness: [],
      dailyResilience: [],
      dailySleep: [],
      dailySpo2: [],
      dailyStress: [],
      sleepSessions: [],
      smoothedCardiovascularAge: [],
      vo2Max: [],
      workouts: []
    }
    const tags: OuraTag[] = []
    const customTagTypes: OuraRecord[] = []
    let filesImported = 0
    let unreadableFiles = 0
    let invalidDateRows = 0

    const workoutSpans: DateSpan[] = []
    const parsedFiles: { kind: ImportKind; rows: OuraRecord[]; lastDay: string }[] = []

    for (const file of expandedFiles.supported) {
      const rows = tryParseImportRows(file)

      if (!rows) {
        unreadableFiles += 1
        continue
      }

      filesImported += 1
      invalidDateRows += rows.filter(hasInvalidRecordDay).length

      parsedFiles.push({ kind: file.kind, rows, lastDay: getLastRecordDay(rows) })
    }

    // Of two exports selected together, the one that ends later is newer and
    // is applied last, whatever order they were picked in.
    parsedFiles.sort((left, right) => left.lastDay.localeCompare(right.lastDay))

    for (const { kind, rows } of parsedFiles) {
      const target =
        kind === "tags" ? tags : kind === "customTagTypes" ? customTagTypes : metricInput[kind]

      if (kind === "workouts") {
        const span = getWorkoutSpan(rows)

        if (span) workoutSpans.push(span)
      }

      // Append row by row: spreading a large file's rows into push() as
      // arguments overflows the call stack.
      for (const row of rows) {
        target.push(row)
      }
    }

    const dailyMetrics = mergeDailyMetrics({ ...metricInput, workoutSpans })
    const { entries: tagEntries, notesWithoutTag, unreadableTags } = mapTagRecords(
      tags,
      buildCustomTagNames(customTagTypes)
    )

    if (dailyMetrics.length === 0 && tagEntries.length === 0) {
      throw new OuraImportError("no_usable_rows", {
        invalidDateRows,
        notesWithoutTag,
        parsedFiles: filesImported,
        unreadableFiles,
        unreadableTags,
        unsupportedFiles: expandedFiles.unsupported
      })
    }

    let keptDays = 0
    const [startDate, endDate] = getImportDateRange(dailyMetrics, tagEntries)

    await db.transaction(
      "rw",
      ["dailyMetrics", "tagEntries", "deletedTagIds", "importRuns"],
      async (tx) => {
        await assertImportRunActive(tx, importRunId)

        keptDays = await writeDailyMetrics(tx, dailyMetrics, {
          fromExport: true,
          workoutSpans
        })

        if (tagEntries.length > 0) {
          // Skips tags the user deleted and keeps local renames and notes,
          // so a re-import of the same export does not undo app edits.
          await writeIncomingTagEntries(tx, tagEntries)
        }

        await tx.importRuns.update(importRunId, {
          endDate,
          finishedAt: new Date().toISOString(),
          recordsSynced: dailyMetrics.length + tagEntries.length,
          startDate,
          status: "success",
          ...(workoutSpans.length > 0 ? { workoutSpans } : {})
        })
      }
    )

    return {
      dailyMetrics,
      filesImported,
      ignoredFiles: expandedFiles.ignored,
      invalidDateRows,
      keptDays,
      notesWithoutTag,
      skippedFiles: unreadableFiles,
      tagEntries,
      unreadableTags,
      unsupportedFiles: expandedFiles.unsupported
    } satisfies OuraImportResult
  } catch (error) {
    if (error instanceof ImportRunCancelledError) {
      throw error
    }

    await db.importRuns.update(importRunId, {
      errorMessage: getSafeImportErrorMessage(error),
      finishedAt: new Date().toISOString(),
      status: "error"
    })

    throw error
  }
}

function getLastRecordDay(rows: OuraRecord[]) {
  let lastDay = ""

  for (const row of rows) {
    const day = getRecordDay(row)

    if (day && day > lastDay) lastDay = day
  }

  return lastDay
}

function tryParseImportRows(file: ImportFileRecord) {
  try {
    return parseImportRows(file)
  } catch {
    // Parser text can quote file content, so only the failure is counted.
    return null
  }
}

async function expandImportFiles(files: File[]) {
  const supported: ImportFileRecord[] = []
  let ignored = 0
  let unsupported = 0

  const countSkippedFile = (name: string) => {
    if (isKnownIgnoredOuraFile(name)) {
      ignored += 1
    } else {
      unsupported += 1
    }
  }

  for (const file of files) {
    if (file.name.toLowerCase().endsWith(".zip")) {
      try {
        const entries = readZip(await file.arrayBuffer()).filter((entry) => !entry.isDirectory)

        for (const entry of entries) {
          if (isArchiveMetadataEntry(entry.name)) {
            continue
          }

          const kind = classifyOuraFile(entry.name)

          if (!kind) {
            countSkippedFile(entry.name)
            continue
          }

          supported.push({
            kind,
            name: entry.name,
            text: await entry.text()
          })
        }
      } catch {
        throw new OuraImportError("unreadable_archive")
      }

      continue
    }

    const kind = classifyOuraFile(file.name)

    if (!kind) {
      countSkippedFile(file.name)
      continue
    }

    supported.push({
      kind,
      name: file.name,
      text: await file.text()
    })
  }

  return {
    ignored,
    supported,
    unsupported
  }
}

// Archive tools add metadata entries that are not export files: macOS
// Finder writes AppleDouble resource forks (`__MACOSX/` and `._name`) and
// `.DS_Store`. Skip them before classification so `._dailysleep.csv` is not
// mistaken for a daily sleep file, and do not count them as skipped files.
function isArchiveMetadataEntry(name: string) {
  const segments = name.split(/[\\/]/)
  const fileName = segments.at(-1) ?? name

  return (
    segments.some((segment) => segment === "__MACOSX") ||
    fileName.startsWith("._") ||
    fileName === ".DS_Store" ||
    fileName === "Thumbs.db"
  )
}

// Oura export files Phibo deliberately does not import: raw time series,
// intraday samples, device/app data, recommendations, location, and files
// that are empty in current exports.
const knownIgnoredOuraFilePrefixes = [
  "applicationdebugstate",
  "behaviorcoaching",
  "bloodglucose",
  "dailycyclephases",
  "dailymetabolicscore",
  "daytimestress",
  "fooditem",
  "glp1settings",
  "heartrate",
  "hormonalcontraception",
  "labtestresult",
  "meal",
  "medication",
  "nonhormonalcontraception",
  "otherreproductivehormone",
  "personalinfo",
  "rawlocation",
  "restmodeperiod",
  "ringbatterylevel",
  "ringconfiguration",
  "session",
  "sleepstorysession",
  "sleeptime",
  "surveyresponse",
  "temperature",
  "userconsentsettings"
]

function isKnownIgnoredOuraFile(name: string) {
  const compactName = getCompactFileName(name)

  return knownIgnoredOuraFilePrefixes.some(
    (prefix) =>
      compactName.startsWith(prefix) || compactName.startsWith(`oura${prefix}`)
  )
}

function getCompactFileName(name: string) {
  const fileName = name.split(/[\\/]/).pop() ?? name
  const baseName = fileName.toLowerCase().replace(/\.(csv|json)$/i, "")

  return baseName.replace(/[^a-z0-9]/g, "")
}

function classifyOuraFile(name: string): ImportKind | null {
  const compactName = getCompactFileName(name)

  if (
    compactName === "dailysleep" ||
    compactName.startsWith("ouradailysleep")
  ) {
    return "dailySleep"
  }

  if (
    compactName === "dailyreadiness" ||
    compactName.startsWith("ouradailyreadiness")
  ) {
    return "dailyReadiness"
  }

  if (
    compactName === "dailyactivity" ||
    compactName.startsWith("ouradailyactivity")
  ) {
    return "dailyActivity"
  }

  if (
    compactName === "sleepmodel" ||
    compactName.startsWith("ourasleepmodel")
  ) {
    return "sleepSessions"
  }

  if (
    compactName === "vo2max" ||
    compactName.startsWith("ouravo2max")
  ) {
    return "vo2Max"
  }

  if (
    compactName === "workout" ||
    compactName === "workouts" ||
    compactName.startsWith("ouraworkout")
  ) {
    return "workouts"
  }

  if (
    compactName === "dailyspo2" ||
    compactName.startsWith("ouradailyspo2")
  ) {
    return "dailySpo2"
  }

  if (
    compactName === "dailystress" ||
    compactName.startsWith("ouradailystress")
  ) {
    return "dailyStress"
  }

  if (
    compactName === "dailyresilience" ||
    compactName.startsWith("ouradailyresilience")
  ) {
    return "dailyResilience"
  }

  if (
    compactName === "dailysmoothedcardiovascularage" ||
    compactName.startsWith("ouradailysmoothedcardiovascularage")
  ) {
    return "smoothedCardiovascularAge"
  }

  if (
    compactName === "dailycardiovascularage" ||
    compactName.startsWith("ouradailycardiovascularage")
  ) {
    return "cardiovascularAge"
  }

  // The names of the user's custom tags, which tag.csv refers to by id.
  if (
    compactName === "customtagtype" ||
    compactName === "customtagtypes" ||
    compactName.startsWith("ouracustomtagtype")
  ) {
    return "customTagTypes"
  }

  if (
    compactName === "enhancedtag" ||
    compactName === "enhancedtags" ||
    compactName === "tag" ||
    compactName === "tags" ||
    compactName.startsWith("ouraenhancedtag") ||
    compactName.startsWith("ouratag")
  ) {
    return "tags"
  }

  return null
}

function parseImportRows(file: ImportFileRecord) {
  const extension = file.name.toLowerCase().split(".").pop()

  if (extension === "csv") {
    return parseCsvRows(file)
  }

  if (extension === "json") {
    return parseJsonRows(file)
  }

  throw new Error("Unsupported import file extension")
}

function parseCsvRows(file: ImportFileRecord) {
  const csvText = prepareCsvText(file.text)
  const delimiter = detectCsvDelimiter(csvText)

  // A header without any delimiter cannot describe a dated metric row.
  if (!delimiter) {
    throw new Error("Unreadable CSV file")
  }

  // Malformed quoting throws; rows with too few or too many fields are kept.
  return parseCsvRecords(csvText, {
    delimiter,
    transformHeader: (header) => header.trim().replace(/^\uFEFF/, "")
  }).filter(isImportRow)
}

function detectCsvDelimiter(text: string) {
  const firstDataLine =
    text
      .split(/\r?\n/)
      .find((line) => line.trim() !== "") ?? ""
  const delimiterCounts = [
    { delimiter: ";", count: countOccurrences(firstDataLine, ";") },
    { delimiter: "\t", count: countOccurrences(firstDataLine, "\t") },
    { delimiter: ",", count: countOccurrences(firstDataLine, ",") }
  ].sort((left, right) => right.count - left.count)

  if (delimiterCounts[0].count > 0) {
    return delimiterCounts[0].delimiter
  }

  // PapaParse sampled parsed rows when primary detection found nothing.
  // Include all its candidates: the first physical line may be inside a
  // quoted header and contain none of the actual separators.
  return guessCsvDelimiter(text, [",", "\t", "|", ";", "\u001e", "\u001f"])
}

function countOccurrences(value: string, needle: string) {
  return value.split(needle).length - 1
}

function prepareCsvText(text: string) {
  const normalizedText = text.replace(/^\uFEFF/, "")

  // PapaParse also stripped a leading BOM from the prepared CSV body.
  // A sep directive may precede that BOM and a quoted first header.
  return normalizedText.replace(/^sep=.\r?\n/i, "").replace(/^\uFEFF/, "")
}

function parseJsonRows(file: ImportFileRecord) {
  try {
    return extractJsonRows(JSON.parse(file.text), file.kind).filter(isImportRow)
  } catch {
    throw new Error("Unreadable JSON file")
  }
}

function extractJsonRows(value: unknown, kind: ImportKind): unknown[] {
  if (Array.isArray(value)) {
    return value
  }

  if (!isPlainRecord(value)) {
    return []
  }

  const byKind = value[kind]

  if (Array.isArray(byKind)) {
    return byKind
  }

  const data = value.data ?? value.Data

  if (Array.isArray(data)) {
    return data
  }

  const firstArray = Object.values(value).find(Array.isArray)

  if (Array.isArray(firstArray)) {
    return firstArray
  }

  return [value]
}

function isImportRow(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function getImportDateRange(
  dailyMetrics: OuraImportResult["dailyMetrics"],
  tagEntries: OuraImportResult["tagEntries"]
) {
  const dates = [
    ...dailyMetrics.map((metric) => metric.date),
    ...tagEntries.map((entry) => entry.date)
  ].sort()

  return [dates[0], dates.at(-1) ?? dates[0]] as const
}
