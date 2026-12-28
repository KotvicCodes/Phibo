import { formatSkippedTagRecords, type OuraImportResult } from "../lib/oura/import"

// Added to the result of an import, sync, restore, or phone import that was
// saved, when only showing it failed.
export const refreshFailedNotice =
  " The data is saved, but this page could not refresh. Reopen Phibo to see it."

// The message after a finished import. Counts only: names, notes, and dates
// from the export never appear in it.
export function describeImportResult(result: OuraImportResult) {
  const skippedParts = [
    result.skippedFiles > 0
      ? `${result.skippedFiles} unreadable ${pluralize(result.skippedFiles, "file")}`
      : null,
    result.unsupportedFiles > 0
      ? `${result.unsupportedFiles} unrecognized ${pluralize(result.unsupportedFiles, "file")}`
      : null,
    result.invalidDateRows > 0
      ? `${result.invalidDateRows} ${pluralize(result.invalidDateRows, "row")} with an invalid date`
      : null
  ].filter((part): part is string => part !== null)
  const imported =
    result.tagEntries.length > 0
      ? `Imported ${result.dailyMetrics.length} days and ${result.tagEntries.length} tags from ${result.filesImported} Oura files.`
      : `Imported ${result.dailyMetrics.length} days. No tags were found in this export; existing local tags remain available.`

  return [
    imported,
    skippedParts.length > 0 ? ` Skipped ${skippedParts.join(" and ")}.` : "",
    formatSkippedTagRecords(result),
    result.keptDays > 0
      ? ` This export is older than your saved data: ${result.keptDays} ${pluralize(result.keptDays, "day")} kept newer values.`
      : "",
    result.ignoredFiles > 0
      ? ` ${result.ignoredFiles} other export files hold data Phibo does not use (raw time series, device info, or empty files).`
      : ""
  ].join("")
}

function pluralize(count: number, noun: string) {
  return count === 1 ? noun : `${noun}s`
}
