import "fake-indexeddb/auto"

import { afterEach, describe, expect, it, vi } from "vitest"
import { db } from "../db"
import {
  getSafeImportErrorMessage,
  importOuraFiles,
  OuraImportError,
  UNEXPECTED_IMPORT_ERROR_MESSAGE
} from "./import"
import { isCalendarDate } from "./normalizer"

const marker = "SENSITIVE-MARKER-7f3a"

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all([
    db.dailyMetrics.clear(),
    db.tagEntries.clear(),
    db.deletedTagIds.clear(),
    db.importRuns.clear()
  ])
})

function jsonFile(name: string, value: unknown) {
  return new File([JSON.stringify(value)], name, { type: "application/json" })
}

async function persistedErrors() {
  return (await db.importRuns.toArray()).map((run) => run.errorMessage)
}

describe("import error privacy", () => {
  it("keeps file names and file content out of displayed and persisted errors", async () => {
    const files = [
      new File([`{"${marker}": [`], `oura_dailyactivity-${marker}.json`),
      new File([`day;score\n"${marker}`], `dailysleep-${marker}.csv`)
    ]
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    const error = await importOuraFiles(files).catch((caught) => caught)

    expect(error).toBeInstanceOf(OuraImportError)
    expect(error.code).toBe("no_usable_rows")
    expect(error.message).not.toContain(marker)
    expect(error.message).toContain("Skipped 1 unreadable file.")
    const [persisted] = await persistedErrors()
    expect(persisted).toBe(error.message)
    expect(logSpy).not.toHaveBeenCalled()
  })

  it("never persists or shows raw exception text from unexpected failures", async () => {
    vi.spyOn(db.dailyMetrics, "bulkPut").mockRejectedValue(
      new Error(`disk failure near ${marker}`)
    )

    const error = await importOuraFiles([
      jsonFile("dailysleep.json", [{ day: "2026-01-01", score: 80 }])
    ]).catch((caught) => caught)

    expect(error.message).toContain(marker)
    expect(getSafeImportErrorMessage(error)).toBe(UNEXPECTED_IMPORT_ERROR_MESSAGE)
    expect(await persistedErrors()).toEqual([UNEXPECTED_IMPORT_ERROR_MESSAGE])
  })

  it("still reports partial success with counts only", async () => {
    const result = await importOuraFiles([
      jsonFile("dailysleep.json", [{ day: "2026-01-01", score: 80 }]),
      new File(["{broken"], `oura_dailyreadiness_${marker}.json`),
      new File(["x"], `notes-${marker}.txt`)
    ])

    expect(result.filesImported).toBe(1)
    expect(result.skippedFiles).toBe(1)
    expect(result.unsupportedFiles).toBe(1)
    expect(await persistedErrors()).toEqual([null])
    expect(await db.dailyMetrics.get("2026-01-01")).toMatchObject({ sleepScore: 80 })
  })
})

describe("invalid dates", () => {
  it("recognizes only real calendar days", () => {
    expect(isCalendarDate("2026-01-05")).toBe(true)
    expect(isCalendarDate("2024-02-29")).toBe(true)
    expect(isCalendarDate("2026-02-30")).toBe(false)
    expect(isCalendarDate("2026-13-01")).toBe(false)
    expect(isCalendarDate("not-a-date")).toBe(false)
    expect(isCalendarDate("2026-1-5")).toBe(false)
  })

  it("skips rows with malformed or impossible dates and counts them", async () => {
    const result = await importOuraFiles([
      jsonFile("enhancedtag.json", [
        { id: "bad-date", day: "not-a-date", custom_tag_name: "example" },
        { id: "impossible", day: "2026-02-30", custom_tag_name: "example" },
        { id: "ok", day: "2026-01-05", custom_tag_name: "example" }
      ]),
      jsonFile("dailysleep.json", [
        { day: "2026-99-01", score: 70 },
        { day: "2026-01-05", score: 80 }
      ])
    ])

    expect(result.invalidDateRows).toBe(3)
    expect((await db.tagEntries.toArray()).map((entry) => entry.id)).toEqual(["ok"])
    expect((await db.dailyMetrics.toArray()).map((row) => row.date)).toEqual([
      "2026-01-05"
    ])
  })

  it("explains an import whose only rows have invalid dates", async () => {
    const error = await importOuraFiles([
      jsonFile("enhancedtag.json", [
        { id: "bad", day: marker, custom_tag_name: "example" }
      ])
    ]).catch((caught) => caught)

    expect(error.message).toContain("Skipped 1 row with an invalid date.")
    expect(error.message).not.toContain(marker)
  })
})
