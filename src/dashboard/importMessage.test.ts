import { expect, it } from "vitest"
import type { OuraImportResult } from "../lib/oura/import"
import { describeImportResult } from "./importMessage"

const result: OuraImportResult = {
  dailyMetrics: [],
  filesImported: 1,
  ignoredFiles: 0,
  invalidDateRows: 0,
  notesWithoutTag: 0,
  skippedFiles: 0,
  tagEntries: [],
  unreadableTags: 0,
  unsupportedFiles: 0
}

it("counts notes without a tag and unreadable tag records (#112, #127)", () => {
  expect(describeImportResult({ ...result, notesWithoutTag: 2, unreadableTags: 1 })).toContain(
    " Left out 2 notes that have no tag. Skipped 1 unreadable tag record."
  )
  expect(describeImportResult({ ...result, notesWithoutTag: 1 })).toContain(
    " Left out 1 note that has no tag."
  )
  expect(describeImportResult(result)).not.toMatch(/Left out|Skipped/)
})
