import "fake-indexeddb/auto"

import { afterEach, describe, expect, it, vi } from "vitest"
import { createZip } from "../../../scripts/zipWriter.mjs"
import { db } from "../db"
import {
  getSafeImportErrorMessage,
  importOuraFiles,
  OuraImportError,
  UNEXPECTED_IMPORT_ERROR_MESSAGE
} from "./import"
import { isCalendarDate } from "../calendarDate"
import { mapTagEntries, mergeDailyMetrics } from "./normalizer"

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
    // Fails only the metric write, so the error status can still be saved.
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["put"]>
    ) {
      if (this.name === "dailyMetrics") {
        throw new Error(`disk failure near ${marker}`)
      }

      return put.apply(this, args)
    })

    const error = await importOuraFiles([
      jsonFile("dailysleep.json", [{ day: "2026-01-01", score: 80 }])
    ]).catch((caught) => caught)

    expect(error.message).toContain(marker)
    expect(getSafeImportErrorMessage(error)).toBe(UNEXPECTED_IMPORT_ERROR_MESSAGE)
    expect(await persistedErrors()).toEqual([UNEXPECTED_IMPORT_ERROR_MESSAGE])
    expect(await db.dailyMetrics.count()).toBe(0)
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

  it("rejects a date with trailing text instead of truncating it", async () => {
    const result = await importOuraFiles([
      jsonFile("dailysleep.json", [
        { day: "2026-01-05garbage", score: 70 },
        { day: "2026-01-06", score: 75 },
        { timestamp: "2026-01-07T21:00:00+01:00", score: 80 }
      ])
    ])

    expect(result.invalidDateRows).toBe(1)
    expect((await db.dailyMetrics.toArray()).map((row) => row.date)).toEqual([
      "2026-01-06",
      "2026-01-07"
    ])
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

describe("archive metadata", () => {
  it("ignores macOS metadata entries instead of reporting them as unreadable", async () => {
    const bytes = createZip([
      { name: "export/", data: "", method: "store" },
      { name: "export/dailysleep.csv", data: "day;score\n2026-01-01;80\n" },
      {
        name: "__MACOSX/export/._dailysleep.csv",
        data: new Uint8Array([0, 5, 22, 7, 0, 2, 0, 0, 77, 97, 99])
      },
      { name: "export/._enhancedtag.json", data: new Uint8Array([0, 5, 22, 7]) },
      { name: "export/.DS_Store", data: new Uint8Array([0, 0, 0, 1]) }
    ])

    const result = await importOuraFiles([new File([bytes], "export.zip")])

    expect(result.filesImported).toBe(1)
    expect(result.skippedFiles).toBe(0)
    expect(result.unsupportedFiles).toBe(0)
    expect(result.ignoredFiles).toBe(0)
  })

  it("reports a corrupt archive with the fixed message only", async () => {
    const bytes = createZip([{ name: "dailysleep.csv", data: `day;score\n${marker};80\n` }])
    // Damage the compressed body while keeping the archive structure intact.
    const compressedStart = 30 + "dailysleep.csv".length
    bytes.fill(0xff, compressedStart, compressedStart + 4)

    const error = await importOuraFiles([new File([bytes], `${marker}.zip`)]).catch(
      (caught) => caught
    )

    expect(error).toBeInstanceOf(OuraImportError)
    expect(error.message).toBe("Could not read that Oura export ZIP file.")
  })

  it("rejects inconsistent archive counts without importing a subset", async () => {
    const bytes = createZip([
      { name: "dailysleep.csv", data: "day;score\n2026-01-01;80\n" },
      { name: "dailyreadiness.csv", data: "day;score\n2026-01-01;90\n" }
    ])
    bytes.writeUInt16LE(1, bytes.length - 22 + 8)
    bytes.writeUInt16LE(1, bytes.length - 22 + 10)

    await expect(importOuraFiles([new File([bytes], "export.zip")])).rejects.toMatchObject({
      code: "unreadable_archive",
      message: "Could not read that Oura export ZIP file."
    })
    expect(await db.dailyMetrics.count()).toBe(0)
    expect(await db.tagEntries.count()).toBe(0)
    expect(await persistedErrors()).toEqual(["Could not read that Oura export ZIP file."])
  })
})

describe("CSV delimiter compatibility", () => {
  it.each([",", ";", "\t", "|", "\u001e", "\u001f"])(
    "imports metric rows separated by %j",
    async (delimiter) => {
      const text = [
        ["day", "score"],
        ["2026-01-01", "80"],
        ["2026-01-02", "81"]
      ].map((row) => row.join(delimiter)).join("\n")

      const result = await importOuraFiles([new File([text], "dailysleep.csv")])

      expect(result.filesImported).toBe(1)
      expect(result.skippedFiles).toBe(0)
      expect(result.dailyMetrics.map(({ date, sleepScore }) => ({ date, sleepScore }))).toEqual([
        { date: "2026-01-01", sleepScore: 80 },
        { date: "2026-01-02", sleepScore: 81 }
      ])
      expect((await db.dailyMetrics.toArray()).map((row) => row.sleepScore)).toEqual([80, 81])
    }
  )

  it("keeps primary delimiters ahead of fallback characters in quoted headers", async () => {
    const result = await importOuraFiles([
      new File(['day,score,"note|with|pipes|inside"\n2026-01-01,80,ignored\n'], "dailysleep.csv")
    ])

    expect(result.dailyMetrics).toMatchObject([{ date: "2026-01-01", sleepScore: 80 }])
  })

  it.each([",", "|"])("keeps quoted %j headers after a sep directive and BOM", async (delimiter) => {
    const text = `sep=${delimiter}\r\n\uFEFF"note${delimiter}details"${delimiter}day${delimiter}score\r\nignored${delimiter}2026-01-01${delimiter}80\r\n`
    const result = await importOuraFiles([new File([text], "dailysleep.csv")])

    expect(result.dailyMetrics).toMatchObject([{ date: "2026-01-01", sleepScore: 80 }])
    expect((await db.dailyMetrics.get("2026-01-01"))?.sleepScore).toBe(80)
  })

  it.each([["|", "\u001e"], ["\u001e", "\u001f"], ["\u001f", "|"]])(
    "guesses %j separators despite quoted %j header characters",
    async (delimiter, quotedCharacter) => {
      const header = `day${delimiter}score${delimiter}"note${quotedCharacter}a${quotedCharacter}b${quotedCharacter}c"`
      const text = `${header}\n2026-01-01${delimiter}80${delimiter}ignored\n`
      const result = await importOuraFiles([new File([text], "dailysleep.csv")])

      expect(result.dailyMetrics).toMatchObject([{ date: "2026-01-01", sleepScore: 80 }])
      expect((await db.dailyMetrics.get("2026-01-01"))?.sleepScore).toBe(80)
    }
  )

  it.each([",", "|"])("guesses %j after a quoted multiline header", async (delimiter) => {
    const text = `"note\ntext"${delimiter}day${delimiter}score\nignored${delimiter}2026-01-01${delimiter}80\n`
    const result = await importOuraFiles([new File([text], "dailysleep.csv")])

    expect(result.dailyMetrics).toMatchObject([{ date: "2026-01-01", sleepScore: 80 }])
    expect((await db.dailyMetrics.get("2026-01-01"))?.sleepScore).toBe(80)
  })

  it("keeps unit-separated scores when quoted LF differs from CRLF rows", async () => {
    const text = 'day\u001fscore\u001f"note|a|b"\r\n2026-01-01\u001f80\u001f"x|y|z\nx|y|z"\r\n'
    const result = await importOuraFiles([new File([text], "dailysleep.csv")])

    expect(result.dailyMetrics).toMatchObject([{ date: "2026-01-01", sleepScore: 80 }])
    expect((await db.dailyMetrics.get("2026-01-01"))?.sleepScore).toBe(80)
  })

  it.each(['"80', '"80"tail'])("still rejects malformed fallback quoting %j", async (value) => {
    const error = await importOuraFiles([
      new File([`day|score\n2026-01-01|${value}\n`], "dailysleep.csv")
    ]).catch((caught) => caught)

    expect(error).toBeInstanceOf(OuraImportError)
    expect(error.message).toContain("Skipped 1 unreadable file.")
    expect(await db.dailyMetrics.count()).toBe(0)
  })

  it("still rejects a CSV without a detectable delimiter", async () => {
    const error = await importOuraFiles([
      new File(["day\n2026-01-01\n"], "dailysleep.csv")
    ]).catch((caught) => caught)

    expect(error).toBeInstanceOf(OuraImportError)
    expect(error.message).toContain("Skipped 1 unreadable file.")
    expect(await db.dailyMetrics.count()).toBe(0)
  })
})

describe("stable source records", () => {
  const workout = {
    id: "workout-1",
    day: "2026-01-01",
    calories: 300,
    start_datetime: "2026-01-01T10:00:00Z",
    end_datetime: "2026-01-01T11:00:00Z"
  }
  const sleep = {
    id: "sleep-1",
    day: "2026-01-01",
    type: "long_sleep",
    total_sleep_duration: 28800
  }

  it("counts an entity present in overlapping files once", async () => {
    await importOuraFiles([
      jsonFile("workout.json", [workout]),
      jsonFile("oura_workout.json", [workout]),
      jsonFile("sleepmodel.json", [sleep]),
      jsonFile("oura_sleepmodel.json", [sleep])
    ])

    expect(await db.dailyMetrics.get("2026-01-01")).toMatchObject({
      totalSleepMinutes: 480,
      workoutCalories: 300,
      workoutCount: 1,
      workoutMinutes: 60
    })
  })

  it("stores zero workouts inside the workout file's span only when one was read", async () => {
    await importOuraFiles([
      jsonFile("workout.json", [
        workout,
        { ...workout, id: "workout-3", day: "2026-01-03" }
      ]),
      jsonFile("dailysleep.json", [
        { day: "2026-01-01", score: 80 },
        { day: "2026-01-02", score: 70 },
        { day: "2026-01-04", score: 72 }
      ])
    ])
    expect(await db.dailyMetrics.get("2026-01-02")).toMatchObject({
      workoutCalories: 0,
      workoutCount: 0,
      workoutMinutes: 0
    })
    // Past the last workout the file says nothing.
    expect((await db.dailyMetrics.get("2026-01-04"))?.workoutCount).toBeNull()

    await importOuraFiles([
      jsonFile("dailysleep.json", [{ day: "2026-01-05", score: 75 }])
    ])
    expect((await db.dailyMetrics.get("2026-01-05"))?.workoutCount).toBeNull()
    // A later import without workouts keeps the stored zeros.
    expect((await db.dailyMetrics.get("2026-01-02"))?.workoutCount).toBe(0)
  })

  it("keeps distinct same-day workouts and naps", () => {
    const [row] = mergeDailyMetrics({
      cardiovascularAge: [],
      dailyActivity: [],
      dailyReadiness: [],
      dailyResilience: [],
      dailySleep: [],
      dailySpo2: [],
      dailyStress: [],
      sleepSessions: [
        sleep,
        { ...sleep, id: "nap-1", type: "sleep", total_sleep_duration: 1800 }
      ],
      smoothedCardiovascularAge: [],
      vo2Max: [],
      workouts: [workout, { ...workout, id: "workout-2", calories: 100 }, { ...workout, id: undefined }]
    })

    expect(row).toMatchObject({
      totalSleepMinutes: 510,
      workoutCalories: 700,
      workoutCount: 3
    })
  })

  it("keeps the most recently updated copy of a conflicting entity", () => {
    const [row] = mergeDailyMetrics({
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
      workouts: [
        { ...workout, calories: 350, updated_at: "2026-01-02T00:00:00Z" },
        { ...workout, calories: 300, updated_at: "2026-01-01T12:00:00Z" }
      ]
    })

    expect(row).toMatchObject({ workoutCalories: 350, workoutCount: 1 })
  })
})

describe("tag record shapes", () => {
  it("maps the enhanced tag API shape", () => {
    expect(
      mapTagEntries([
        {
          id: "e1",
          start_day: "2026-01-01",
          tag_type_code: "tag_generic_alcohol",
          custom_name: null,
          comment: "two glasses"
        },
        {
          id: "e2",
          start_day: "2026-01-02",
          tag_type_code: "custom",
          custom_name: "Sauna",
          comment: null
        }
      ]).map(({ id, date, tag, comment }) => ({ id, date, tag, comment }))
    ).toEqual([
      { id: "e1", date: "2026-01-01", tag: "alcohol", comment: "two glasses" },
      { id: "e2", date: "2026-01-02", tag: "Sauna", comment: null }
    ])
  })

  it("reads labels from a legacy tags array instead of the note", () => {
    expect(
      mapTagEntries([
        {
          id: "t1",
          day: "2026-01-01",
          text: null,
          tags: ["tag_generic_alcohol"],
          timestamp: "2026-01-01T21:00:00+01:00"
        },
        {
          id: "t2",
          day: "2026-01-01",
          text: "two glasses",
          tags: ["tag_generic_alcohol", "tag_generic_late_meal"],
          timestamp: "2026-01-01T21:00:00+01:00"
        }
      ]).map(({ id, tag, comment }) => ({ id, tag, comment }))
    ).toEqual([
      { id: "t1:tag_generic_alcohol", tag: "alcohol", comment: null },
      { id: "t2:tag_generic_alcohol", tag: "alcohol", comment: "two glasses" },
      { id: "t2:tag_generic_late_meal", tag: "late meal", comment: "two glasses" }
    ])
  })

  it("keeps each legacy label's id when an updated record reorders or drops labels", () => {
    const ids = (labels: string[]) =>
      new Map(
        mapTagEntries([{ id: "t2", day: "2026-01-01", tags: labels }]).map(
          (entry) => [entry.tag, entry.id]
        )
      )
    const original = ids(["tag_generic_alcohol", "tag_generic_late_meal"])

    expect(ids(["tag_generic_late_meal", "tag_generic_alcohol"])).toEqual(original)
    expect(ids(["tag_generic_late_meal"]).get("late meal")).toBe(
      original.get("late meal")
    )
  })
})

describe("tags.csv in an export ZIP", () => {
  async function importZip(entries: Record<string, string>) {
    const bytes = createZip(
      Object.entries(entries).map(([name, data]) => ({ name, data }))
    )

    return importOuraFiles([new File([bytes], "export.zip")])
  }

  const legacyHeader = "id;day;text;timestamp;tags"

  it.each([
    ["Python list literal", "['tag_generic_alcohol', 'tag_generic_late_meal']"],
    ["JSON array", '["tag_generic_alcohol","tag_generic_late_meal"]']
  ])("expands a legacy tags column serialized as a %s", async (_label, tags) => {
    const result = await importZip({
      "export/tags.csv": [
        legacyHeader,
        `t1;2026-01-01;two glasses;2026-01-01T21:00:00+01:00;"${tags.replace(/"/g, '""')}"`,
        `t2;2026-01-02;;2026-01-02T21:00:00+01:00;"${tags.replace(/"/g, '""')}"`
      ].join("\n")
    })

    expect(
      result.tagEntries.map(({ id, date, tag, comment }) => ({ id, date, tag, comment }))
    ).toEqual([
      { id: "t1:tag_generic_alcohol", date: "2026-01-01", tag: "alcohol", comment: "two glasses" },
      { id: "t1:tag_generic_late_meal", date: "2026-01-01", tag: "late meal", comment: "two glasses" },
      { id: "t2:tag_generic_alcohol", date: "2026-01-02", tag: "alcohol", comment: null },
      { id: "t2:tag_generic_late_meal", date: "2026-01-02", tag: "late meal", comment: null }
    ])
    expect(await db.tagEntries.count()).toBe(4)
  })

  it.each(["tags.csv", "tag.csv", "oura_tags.csv", "enhancedtags.csv"])(
    "recognizes %s as a tag file",
    async (fileName) => {
      const result = await importZip({
        [fileName]: `${legacyHeader}\nt1;2026-01-01;;2026-01-01T21:00:00+01:00;['tag_generic_alcohol']\n`
      })

      expect(result.filesImported).toBe(1)
      expect(result.tagEntries.map((entry) => entry.tag)).toEqual(["alcohol"])
    }
  )
})

describe("custom tags in an export ZIP", () => {
  // Real Oura exports are tab-separated; these use made-up ids and names.
  const tagHeader = "id\tday\tmigrated_note_id\ttags\ttext\ttimestamp"
  const customTagHeader = "id\tname"
  const sauna = "9057793a-a0e4-4645-831b-556970851d7d"
  const coldPlunge = "0132e5fd-c4fd-4b3d-a633-7eff941aa835"
  const tagCsv = [
    tagHeader,
    `t1\t2026-01-01\t\t["${sauna}"]\t\t2026-01-01T21:00:00+01:00`,
    `t2\t2026-01-02\t\t["tag_generic_tea","${coldPlunge.toUpperCase()}"]\tfelt good\t2026-01-02T21:00:00+01:00`
  ].join("\n")
  const customTagCsv = [
    customTagHeader,
    `${sauna}\tSauna`,
    `${coldPlunge}\tCold plunge`
  ].join("\n")

  function importZip(entries: Record<string, string>) {
    const bytes = createZip(
      Object.entries(entries).map(([name, data]) => ({ name, data }))
    )

    return importOuraFiles([new File([bytes], "export.zip")])
  }

  async function storedTags() {
    return (await db.tagEntries.toArray())
      .map(({ id, tag, comment }) => ({ id, tag, comment }))
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  it("names custom tags from customtagtype.csv", async () => {
    const result = await importZip({
      "App Data/tag.csv": tagCsv,
      "App Data/customtagtype.csv": customTagCsv
    })

    expect(result.filesImported).toBe(2)
    expect(result.unsupportedFiles).toBe(0)
    expect(await storedTags()).toEqual([
      { id: `t1:${sauna}`, tag: "Sauna", comment: null },
      { id: `t2:${coldPlunge.toUpperCase()}`, tag: "Cold plunge", comment: "felt good" },
      { id: "t2:tag_generic_tea", tag: "tea", comment: "felt good" }
    ])
  })

  it("shows a short placeholder instead of the raw id when no name is known", async () => {
    await importZip({ "App Data/tag.csv": tagCsv })

    expect((await storedTags()).map((entry) => entry.tag)).toEqual([
      "Custom tag 9057793a",
      "Custom tag 0132e5fd",
      "tea"
    ])
  })

  it("never replaces a known name with a placeholder (#123)", async () => {
    const named = { "App Data/tag.csv": tagCsv, "App Data/customtagtype.csv": customTagCsv }
    const unnamed = {
      "App Data/tag.csv": `${tagCsv}\nt3\t2026-01-03\t\t["${sauna}"]\t\t2026-01-03T21:00:00+01:00`,
      "App Data/customtagtype.csv": `${customTagHeader}\n${coldPlunge}\tCold plunge`
    }

    await importZip(named)
    await importZip(unnamed)
    expect((await storedTags()).map((entry) => entry.tag)).toEqual([
      "Sauna", "Cold plunge", "tea", "Sauna"
    ])

    // A later import that does know the name replaces a stored placeholder.
    await db.tagEntries.clear()
    await importZip(unnamed)
    expect((await db.tagEntries.get(`t1:${sauna}`))?.tag).toBe("Custom tag 9057793a")
    await importZip(named)
    expect((await db.tagEntries.get(`t1:${sauna}`))?.tag).toBe("Sauna")
  })

  it("renames rows stored under the raw id but keeps the user's own rename", async () => {
    await db.tagEntries.bulkPut([
      {
        id: `t1:${sauna}`,
        date: "2026-01-01",
        tag: sauna,
        comment: null,
        source: "oura",
        sourceUpdatedAt: null,
        syncedAt: "2026-01-01T00:00:00.000Z"
      },
      {
        id: `t2:${coldPlunge.toUpperCase()}`,
        date: "2026-01-02",
        tag: "Ice bath",
        comment: "felt good",
        source: "oura",
        sourceUpdatedAt: null,
        syncedAt: "2026-01-01T00:00:00.000Z",
        localEdits: { tag: true }
      }
    ])

    await importZip({
      "App Data/tag.csv": tagCsv,
      "App Data/customtagtype.csv": customTagCsv
    })

    expect(await db.tagEntries.count()).toBe(3)
    expect((await db.tagEntries.get(`t1:${sauna}`))?.tag).toBe("Sauna")
    expect(
      (await db.tagEntries.get(`t2:${coldPlunge.toUpperCase()}`))?.tag
    ).toBe("Ice bath")
  })
})
