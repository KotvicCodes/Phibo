// fake-indexeddb must load before the db module so it finds indexedDB.
import "fake-indexeddb/auto"

import { beforeEach, describe, expect, it } from "vitest"

import { buildAllKnownTags } from "../../dashboard/tagDays"
import { db } from "../db"
import { importOuraFiles } from "../oura/import"
import { buildTagBackup, parseTagBackup, restoreTagBackup } from "./backup"
import { mapTagEntries } from "../oura/normalizer"
import {
  addUserTagEntry,
  deleteDuplicateTagEntries,
  deleteTagEntries,
  filterTombstonedTagEntries,
  findDuplicateTagEntryIds,
  renameTag,
  restoreTagEntries,
  restoreTagEntriesExact,
  updateDayComment
} from "./store"

function csvFile(name: string, lines: string[]) {
  return new File([lines.join("\n")], name, { type: "text/csv" })
}

function enhancedTagCsv(
  rows: Array<{ id: string; day: string; code: string; comment?: string }>
) {
  return csvFile("enhancedtag.csv", [
    "id,day,tag_type_code,custom_tag_name,comment",
    ...rows.map(
      (row) => `${row.id},${row.day},${row.code},,${row.comment ?? ""}`
    )
  ])
}

const sampleTags = [
  { id: "oura-1", day: "2026-01-01", code: "tag_generic_alcohol" },
  { id: "oura-2", day: "2026-01-02", code: "tag_generic_alcohol" },
  { id: "oura-3", day: "2026-01-02", code: "tag_generic_caffeine" }
]

async function importSampleTags() {
  return importOuraFiles([enhancedTagCsv(sampleTags)])
}

async function storedTagLabels() {
  const entries = await db.tagEntries.toArray()
  return entries.map((entry) => `${entry.date}:${entry.tag}`).sort()
}

beforeEach(async () => {
  await Promise.all([
    db.dailyMetrics.clear(),
    db.tagEntries.clear(),
    db.deletedTagIds.clear(),
    db.importRuns.clear(),
    db.authTokens.clear()
  ])
})

describe("import and tombstone round trips", () => {
  it("imports enhanced tags with stable ids and normalized labels", async () => {
    await importSampleTags()
    const entries = await db.tagEntries.toArray()
    expect(entries.map((entry) => entry.id).sort()).toEqual([
      "oura-1",
      "oura-2",
      "oura-3"
    ])
    expect(await storedTagLabels()).toEqual([
      "2026-01-01:alcohol",
      "2026-01-02:alcohol",
      "2026-01-02:caffeine"
    ])
  })

  it("is idempotent: re-importing the same file changes nothing", async () => {
    await importSampleTags()
    const before = await storedTagLabels()
    await importSampleTags()
    expect(await storedTagLabels()).toEqual(before)
  })

  it("does not resurrect a deleted Oura tag on re-import", async () => {
    await importSampleTags()
    await deleteTagEntries(["oura-1", "oura-2"])
    expect(await storedTagLabels()).toEqual(["2026-01-02:caffeine"])

    await importSampleTags()
    // The alcohol rows share ids with the tombstones, so the re-import
    // must skip them while still importing everything else.
    expect(await storedTagLabels()).toEqual(["2026-01-02:caffeine"])
  })

  it("keeps blocking resurrection after a reload (tombstones only, no session state)", async () => {
    await importSampleTags()
    await deleteTagEntries(["oura-3"])
    // A reload keeps only the database: tombstones persist, session rows
    // do not. Reading fresh from the tables and re-importing must still
    // keep the tag out.
    const tombstones = await db.deletedTagIds.toArray()
    expect(tombstones.map((row) => row.id)).toEqual(["oura-3"])
    await importSampleTags()
    expect(await storedTagLabels()).toEqual([
      "2026-01-01:alcohol",
      "2026-01-02:alcohol"
    ])
  })

  it("still blocks resurrection after the tag was renamed", async () => {
    await importSampleTags()
    await renameTag("alcohol", "wine")
    await deleteTagEntries(["oura-1"])
    await importSampleTags()
    const labels = await storedTagLabels()
    expect(labels).not.toContain("2026-01-01:alcohol")
    expect(labels).not.toContain("2026-01-01:wine")
  })

  it("lets a restored tag come back and stay on re-import", async () => {
    await importSampleTags()
    const { sessionRows } = await deleteTagEntries(["oura-1"])
    await restoreTagEntries(sessionRows)
    expect(await db.deletedTagIds.count()).toBe(0)
    expect(await storedTagLabels()).toContain("2026-01-01:alcohol")
    await importSampleTags()
    expect(
      (await storedTagLabels()).filter((label) => label === "2026-01-01:alcohol")
    ).toHaveLength(1)
  })

  it("does not restore a crossed-out tag after its tombstone was wiped", async () => {
    await importSampleTags()
    const { sessionRows } = await deleteTagEntries(["oura-1"])
    await db.transaction("rw", ["tagEntries", "deletedTagIds"], async (tx) => {
      await tx.tagEntries.clear()
      await tx.deletedTagIds.clear()
    })
    const { restoredEntries, removedTombstoneIds } = await restoreTagEntries(sessionRows)
    expect(restoredEntries).toEqual([])
    expect(removedTombstoneIds).toEqual(["oura-1"])
    expect(await db.tagEntries.count()).toBe(0)
  })

  it("tombstones user-created tags too, and restore removes the tombstone", async () => {
    const entry = await addUserTagEntry({
      date: "2026-01-05",
      tag: "sauna",
      comment: null
    })
    const { tombstones, sessionRows } = await deleteTagEntries([entry.id])
    expect(tombstones.map((row) => row.id)).toEqual([entry.id])
    expect(await db.deletedTagIds.count()).toBe(1)
    expect(sessionRows).toHaveLength(1)
    await restoreTagEntries(sessionRows)
    expect(await storedTagLabels()).toEqual(["2026-01-05:sauna"])
    expect(await db.deletedTagIds.count()).toBe(0)
  })

  it("restore does not duplicate an already-active tag, and keeps the skipped tombstone", async () => {
    await importSampleTags()
    const { sessionRows } = await deleteTagEntries(["oura-1"])
    // The same label returns on the same day as a user tag before restore.
    await addUserTagEntry({ date: "2026-01-01", tag: "Alcohol", comment: null })
    const { restoredEntries, removedTombstoneIds } =
      await restoreTagEntries(sessionRows)
    expect(restoredEntries).toHaveLength(0)
    expect(removedTombstoneIds).toEqual([])
    const alcoholOnDay = async () =>
      (await db.tagEntries.toArray()).filter(
        (entry) =>
          entry.date === "2026-01-01" && entry.tag.toLowerCase() === "alcohol"
      )
    expect(await alcoholOnDay()).toHaveLength(1)
    // The kept tombstone stops a re-import from adding the duplicate back.
    await importSampleTags()
    expect(await alcoholOnDay()).toHaveLength(1)
  })

  it("restoreTagEntriesExact brings duplicates back verbatim for the cleanup undo", async () => {
    await importOuraFiles([
      enhancedTagCsv([
        ...sampleTags,
        { id: "oura-4", day: "2026-01-01", code: "tag_generic_alcohol" }
      ])
    ])
    const duplicateIds = findDuplicateTagEntryIds(
      await db.tagEntries.getAllByIndex("date")
    )
    expect(duplicateIds).toEqual(["oura-4"])
    await deleteTagEntries(duplicateIds)
    expect(await db.tagEntries.count()).toBe(3)
    await restoreTagEntriesExact(duplicateIds)
    expect(await db.tagEntries.count()).toBe(4)
    expect(await db.deletedTagIds.count()).toBe(0)
  })

  it("merges metric imports instead of clobbering other files' fields", async () => {
    await importOuraFiles([
      csvFile("dailysleep.csv", ["day,score", "2026-01-01,82"])
    ])
    await importOuraFiles([enhancedTagCsv(sampleTags)])
    const day = await db.dailyMetrics.get("2026-01-01")
    expect(day?.sleepScore).toBe(82)
  })
})

describe("store helpers", () => {
  it("filterTombstonedTagEntries returns the same array when nothing is deleted", () => {
    const entries = [
      { id: "a" } as never,
      { id: "b" } as never
    ]
    expect(filterTombstonedTagEntries(entries, new Set())).toBe(entries)
    expect(
      filterTombstonedTagEntries(entries, new Set(["a"])).map(
        (entry: { id: string }) => entry.id
      )
    ).toEqual(["b"])
  })

  it("renameTag rewrites tombstone snapshots too", async () => {
    await importSampleTags()
    await deleteTagEntries(["oura-1"])
    await renameTag("alcohol", "wine")
    const tombstone = await db.deletedTagIds.get("oura-1")
    expect(tombstone?.entry?.tag).toBe("wine")
    const active = await db.tagEntries.get("oura-2")
    expect(active?.tag).toBe("wine")
  })

  it("updateDayComment writes a first note onto every entry of the day", async () => {
    await importSampleTags()
    await updateDayComment("2026-01-02", "rough night")
    const dayEntries = await db.tagEntries.getAllByIndex("date", "2026-01-02")
    expect(dayEntries).toHaveLength(2)
    expect(dayEntries.every((entry) => entry.comment === "rough night")).toBe(
      true
    )
    const otherDay = await db.tagEntries.get("oura-1")
    expect(otherDay?.comment).toBeNull()
  })

  it("mapTagEntries keeps fallback ids stable so tombstones still match", () => {
    const rows = [
      { day: "2026-01-01", tag_type_code: "tag_generic_alcohol" },
      { day: "2026-01-01", tag_type_code: "tag_generic_alcohol" }
    ]
    const first = mapTagEntries(rows)
    const second = mapTagEntries(rows)
    expect(first.map((entry) => entry.id)).toEqual(
      second.map((entry) => entry.id)
    )
    // The first occurrence keeps the unsuffixed id; the duplicate gets a
    // suffix instead of colliding in bulkPut.
    expect(first[0].id).not.toBe(first[1].id)
    expect(first[1].id.startsWith(first[0].id)).toBe(true)
  })
})

describe("local edits survive re-imports (#4)", () => {
  it("keeps a renamed label and an edited note when the same export is imported again", async () => {
    await importOuraFiles([
      enhancedTagCsv([
        { id: "oura-1", day: "2026-01-01", code: "tag_generic_alcohol", comment: "original note" },
        { id: "oura-9", day: "2026-01-03", code: "tag_generic_caffeine", comment: "source note" }
      ])
    ])
    await renameTag("alcohol", "wine")
    await updateDayComment("2026-01-01", "edited note")

    await importOuraFiles([
      enhancedTagCsv([
        { id: "oura-1", day: "2026-01-01", code: "tag_generic_alcohol", comment: "original note" },
        { id: "oura-9", day: "2026-01-03", code: "tag_generic_caffeine", comment: "updated source note" }
      ])
    ])

    expect(await db.tagEntries.get("oura-1")).toMatchObject({
      tag: "wine",
      comment: "edited note"
    })
    // Untouched rows still take the source's latest values.
    expect(await db.tagEntries.get("oura-9")).toMatchObject({
      tag: "caffeine",
      comment: "updated source note"
    })
  })

  it("keeps only the edited field local", async () => {
    await importOuraFiles([
      enhancedTagCsv([
        { id: "oura-1", day: "2026-01-01", code: "tag_generic_alcohol", comment: "first" }
      ])
    ])
    await renameTag("alcohol", "wine")
    await importOuraFiles([
      enhancedTagCsv([
        { id: "oura-1", day: "2026-01-01", code: "tag_generic_alcohol", comment: "second" }
      ])
    ])

    expect(await db.tagEntries.get("oura-1")).toMatchObject({
      tag: "wine",
      comment: "second"
    })
  })
})

describe("user-created deletions (#6, #10)", () => {
  it("keeps a deleted user-created tag deleted when an older backup is restored", async () => {
    const entry = await addUserTagEntry({ date: "2026-01-05", tag: "sauna", comment: null })
    const olderBackup = buildTagBackup(
      await db.tagEntries.toArray(),
      await db.deletedTagIds.toArray()
    )
    await deleteTagEntries([entry.id])

    const result = await restoreTagBackup(olderBackup)

    expect(result.added).toBe(0)
    expect(await db.tagEntries.count()).toBe(0)
  })

  it("lets the duplicate cleanup undo restore removed user-created entries exactly", async () => {
    await importSampleTags()
    const userDuplicate = await addUserTagEntry({
      date: "2026-01-01",
      tag: "alcohol",
      comment: null
    })
    const duplicateIds = findDuplicateTagEntryIds(
      await db.tagEntries.getAllByIndex("date")
    )
    expect(duplicateIds).toEqual([userDuplicate.id])

    const { tombstones } = await deleteTagEntries(duplicateIds)
    // The undo keeps these ids, also across reloads via the tombstones.
    const undoIds = tombstones.map((row) => row.id)
    expect(undoIds).toEqual([userDuplicate.id])

    await restoreTagEntriesExact(undoIds)
    expect(await db.tagEntries.get(userDuplicate.id)).toEqual({
      ...userDuplicate,
      restoredAt: expect.any(String)
    })
  })

  it("drops a fully deleted user-created label from the known labels, but keeps an Oura one", async () => {
    await importSampleTags()
    const entry = await addUserTagEntry({ date: "2026-01-05", tag: "sauna", comment: null })
    await deleteTagEntries([entry.id, "oura-3"])

    const labels = buildAllKnownTags(
      await db.tagEntries.toArray(),
      await db.deletedTagIds.toArray()
    )

    expect(labels).toContain("caffeine")
    expect(labels).not.toContain("sauna")
  })
})

describe("restoring a deleted group (#26) and its note (#19)", () => {
  it("keeps tombstones for group entries the restore collapses away", async () => {
    const groupFile = () =>
      enhancedTagCsv([
        { id: "a", day: "2026-01-05", code: "tag_generic_alcohol" },
        { id: "b", day: "2026-01-05", code: "tag_generic_alcohol" }
      ])
    await importOuraFiles([groupFile()])
    const { sessionRows } = await deleteTagEntries(["a", "b"])
    await restoreTagEntries(sessionRows)

    expect((await db.tagEntries.toArray()).map((entry) => entry.id)).toEqual(["a"])
    expect(await db.deletedTagIds.primaryKeys()).toEqual(["b"])

    await importOuraFiles([groupFile()])
    expect((await db.tagEntries.toArray()).map((entry) => entry.id)).toEqual(["a"])
  })

  it("does not bring back an old day note when restoring a deleted tag", async () => {
    await importOuraFiles([
      enhancedTagCsv([
        { id: "a", day: "2026-01-05", code: "tag_generic_alcohol", comment: "old note" },
        { id: "b", day: "2026-01-05", code: "tag_generic_caffeine", comment: "old note" }
      ])
    ])
    const { sessionRows } = await deleteTagEntries(["a"])
    await updateDayComment("2026-01-05", "new note")
    await restoreTagEntries(sessionRows)

    const dayNotes = (await db.tagEntries.getAllByIndex("date", "2026-01-05"))
      .map((entry) => entry.comment)
    expect(dayNotes).toEqual(["new note", "new note"])
  })

  it("does not bring back a cleared note", async () => {
    await importOuraFiles([
      enhancedTagCsv([
        { id: "a", day: "2026-01-05", code: "tag_generic_alcohol", comment: "old note" },
        { id: "b", day: "2026-01-05", code: "tag_generic_caffeine", comment: "old note" }
      ])
    ])
    const { sessionRows } = await deleteTagEntries(["a"])
    await updateDayComment("2026-01-05", null)
    await restoreTagEntries(sessionRows)

    expect((await db.tagEntries.get("a"))?.comment).toBeNull()
  })

  it("keeps the cleanup undo from rolling back a note edited after the cleanup", async () => {
    await importOuraFiles([
      enhancedTagCsv([
        { id: "a", day: "2026-01-05", code: "tag_generic_alcohol", comment: "old note" },
        { id: "b", day: "2026-01-05", code: "tag_generic_alcohol", comment: "old note" }
      ])
    ])
    await deleteTagEntries(["b"])
    await updateDayComment("2026-01-05", "new note")
    await restoreTagEntriesExact(["b"])

    expect((await db.tagEntries.get("b"))?.comment).toBe("new note")
  })
})

describe("day note edits stay local across restores and new rows", () => {
  const dayFile = (rows: Array<{ id: string; code: string; comment?: string }>) =>
    enhancedTagCsv(rows.map((row) => ({ ...row, day: "2026-01-05" })))

  it("keeps the edit flag on a restored entry so a re-import cannot revert its note", async () => {
    const file = () =>
      dayFile([
        { id: "a", code: "tag_generic_alcohol", comment: "source note" },
        { id: "b", code: "tag_generic_caffeine", comment: "source note" }
      ])
    await importOuraFiles([file()])
    const { sessionRows } = await deleteTagEntries(["a"])
    await updateDayComment("2026-01-05", null)
    await restoreTagEntries(sessionRows)
    await importOuraFiles([file()])

    expect((await db.tagEntries.get("a"))?.comment).toBeNull()
    expect((await db.tagEntries.get("b"))?.comment).toBeNull()
  })

  it("keeps a rename made after the deletion when restoring from an older session row", async () => {
    await importOuraFiles([dayFile([{ id: "a", code: "tag_generic_alcohol" }])])
    const { sessionRows } = await deleteTagEntries(["a"])
    await renameTag("alcohol", "wine")
    await restoreTagEntries(sessionRows)
    await importOuraFiles([dayFile([{ id: "a", code: "tag_generic_alcohol" }])])

    expect((await db.tagEntries.get("a"))?.tag).toBe("wine")
  })

  it("gives a new source row the day's locally edited or cleared note", async () => {
    await importOuraFiles([
      dayFile([{ id: "a", code: "tag_generic_alcohol", comment: "source note" }])
    ])
    await updateDayComment("2026-01-05", null)
    await importOuraFiles([
      dayFile([
        { id: "a", code: "tag_generic_alcohol", comment: "source note" },
        { id: "new", code: "tag_generic_caffeine", comment: "source note" }
      ])
    ])

    expect((await db.tagEntries.get("new"))?.comment).toBeNull()
  })

  it("leaves new rows on days without a local note edit alone", async () => {
    await importOuraFiles([
      dayFile([{ id: "a", code: "tag_generic_alcohol", comment: "source note" }])
    ])
    await importOuraFiles([
      dayFile([
        { id: "a", code: "tag_generic_alcohol", comment: "source note" },
        { id: "new", code: "tag_generic_caffeine", comment: "other note" }
      ])
    ])

    expect((await db.tagEntries.get("new"))?.comment).toBe("other note")
  })
})

describe("day notes against backups and fully deleted days", () => {
  it("gives a restored backup entry the day's current note and edit marker", async () => {
    await importOuraFiles([
      enhancedTagCsv([
        { id: "a", day: "2026-01-05", code: "tag_generic_alcohol", comment: "old note" },
        { id: "b", day: "2026-01-05", code: "tag_generic_caffeine", comment: "old note" }
      ])
    ])
    const olderBackup = buildTagBackup(
      await db.tagEntries.toArray(),
      await db.deletedTagIds.toArray()
    )
    await db.tagEntries.delete("b")
    await updateDayComment("2026-01-05", null)

    await restoreTagBackup(olderBackup)

    expect(await db.tagEntries.get("b")).toMatchObject({
      comment: null,
      localEdits: { comment: true }
    })
  })

  it("keeps the backup's note for a day with no current entries", async () => {
    await importOuraFiles([
      enhancedTagCsv([
        { id: "a", day: "2026-01-05", code: "tag_generic_alcohol", comment: "backup note" }
      ])
    ])
    const backup = buildTagBackup(await db.tagEntries.toArray(), [])
    await db.tagEntries.clear()

    await restoreTagBackup(backup)

    expect((await db.tagEntries.get("a"))?.comment).toBe("backup note")
  })

  it("remembers a cleared note after the day's last tag is deleted", async () => {
    await importOuraFiles([
      enhancedTagCsv([
        { id: "a", day: "2026-01-05", code: "tag_generic_alcohol", comment: "source note" }
      ])
    ])
    await updateDayComment("2026-01-05", null)
    await deleteTagEntries(["a"])

    await importOuraFiles([
      enhancedTagCsv([
        { id: "new", day: "2026-01-05", code: "tag_generic_caffeine", comment: "source note" }
      ])
    ])

    expect(await db.tagEntries.get("new")).toMatchObject({
      comment: null,
      localEdits: { comment: true }
    })
  })

  it("keeps a cleared note when the backup deletes the day's last current entry", async () => {
    await importOuraFiles([
      enhancedTagCsv([
        { id: "a", day: "2026-01-05", code: "tag_generic_alcohol", comment: "old note" },
        { id: "b", day: "2026-01-05", code: "tag_generic_caffeine", comment: "old note" }
      ])
    ])
    const a = (await db.tagEntries.get("a"))!
    const b = (await db.tagEntries.get("b"))!
    // A backup from a session where a was deleted and b was still there.
    const olderBackup = buildTagBackup(
      [b],
      [{ id: "a", deletedAt: "2026-01-06T08:00:00Z", entry: a }]
    )
    await db.tagEntries.delete("b")
    await updateDayComment("2026-01-05", null)

    await restoreTagBackup(olderBackup)

    expect(await db.tagEntries.get("a")).toBeUndefined()
    expect(await db.tagEntries.get("b")).toMatchObject({
      comment: null,
      localEdits: { comment: true }
    })
  })

  it("keeps a cleared note on a fully deleted day when backup tombstones merge in", async () => {
    await importOuraFiles([
      enhancedTagCsv([
        { id: "a", day: "2026-01-05", code: "tag_generic_alcohol", comment: "old note" }
      ])
    ])
    const a = (await db.tagEntries.get("a"))!
    await updateDayComment("2026-01-05", null)
    await deleteTagEntries(["a"])
    const olderBackup = buildTagBackup(
      [],
      [
        {
          id: "b",
          deletedAt: "2026-01-04T08:00:00Z",
          entry: { ...a, id: "b", comment: "old note", localEdits: { comment: true } }
        }
      ]
    )

    await restoreTagBackup(olderBackup)
    await importOuraFiles([
      enhancedTagCsv([
        { id: "new", day: "2026-01-05", code: "tag_generic_caffeine", comment: "source note" }
      ])
    ])

    expect(await db.tagEntries.get("new")).toMatchObject({
      comment: null,
      localEdits: { comment: true }
    })
  })

  it("gives a cleanup undo the day's newer source note", async () => {
    const file = (comment: string) =>
      enhancedTagCsv([
        { id: "a", day: "2026-01-05", code: "tag_generic_alcohol", comment },
        { id: "b", day: "2026-01-05", code: "tag_generic_alcohol", comment }
      ])
    await importOuraFiles([file("old note")])
    await deleteTagEntries(["b"])
    await importOuraFiles([file("new note")])

    await restoreTagEntriesExact(["b"])

    expect((await db.tagEntries.get("a"))?.comment).toBe("new note")
    expect((await db.tagEntries.get("b"))?.comment).toBe("new note")
  })

  it("keeps a restored user tag's own note on a day without a note", async () => {
    await importSampleTags()
    const userEntry = await addUserTagEntry({
      date: "2026-01-01",
      tag: "nap",
      comment: "my own note"
    })
    const backup = buildTagBackup(await db.tagEntries.toArray(), [])
    await db.tagEntries.delete(userEntry.id)

    await restoreTagBackup(backup)

    expect((await db.tagEntries.get(userEntry.id))?.comment).toBe("my own note")
  })
})

describe("new tags adopt the committed day note", () => {
  it.each(["updated note", null])("adopts a pending note save, including clearing it: %s", async (note) => {
    await db.tagEntries.put({
      id: "existing", date: "2026-01-01", tag: "Existing", comment: "old note",
      source: "user", sourceUpdatedAt: null, syncedAt: "2026-01-01"
    })
    const saving = updateDayComment("2026-01-01", note)
    const adding = addUserTagEntry({ date: "2026-01-01", tag: "New", comment: "old note" })
    const [, added] = await Promise.all([saving, adding])
    expect(added.comment).toBe(note)
    expect(added.localEdits?.comment).toBe(true)
    await deleteTagEntries(["existing"])
    expect((await db.tagEntries.get(added.id))?.comment).toBe(note)
  })
})

async function row(id: string) {
  return db.tagEntries.get(id)
}

async function backUp() {
  return parseTagBackup(
    JSON.stringify(
      buildTagBackup(await db.tagEntries.toArray(), await db.deletedTagIds.toArray())
    )
  ).backup
}

describe("each tag keeps its own note (#120)", () => {
  const day = "2026-01-05"
  const file = (extra: Parameters<typeof enhancedTagCsv>[0] = []) =>
    enhancedTagCsv([
      { id: "a", day, code: "tag_generic_alcohol", comment: "two glasses" },
      { id: "s", day, code: "tag_generic_stress", comment: "deadline" },
      { id: "a2", day, code: "tag_generic_alcohol", comment: "one more" },
      { id: "n", day, code: "tag_generic_nightmares" },
      ...extra
    ])
  const notes = async () =>
    Object.fromEntries((await db.tagEntries.toArray()).map((entry) => [entry.id, entry.comment]))
  const source = { a: "two glasses", s: "deadline", a2: "one more", n: null }

  beforeEach(async () => {
    await importOuraFiles([file()])
  })

  it("edits only the tags that hold the edited note", async () => {
    await updateDayComment(day, "two glasses!")
    expect(await notes()).toEqual({ ...source, a: "two glasses!" })
    await updateDayComment(day, "big deadline", "deadline")
    expect(await notes()).toEqual({ ...source, a: "two glasses!", s: "big deadline" })

    // Importing again keeps both the edits and the notes nobody edited.
    await importOuraFiles([file()])
    expect(await notes()).toEqual({ ...source, a: "two glasses!", s: "big deadline" })
  })

  it("changes nothing when the edited note is gone", async () => {
    const { entries } = await updateDayComment(day, "new", "changed in another tab")
    expect(entries).toEqual([])
    expect(await notes()).toEqual(source)
  })

  it("gives a restored tag its own note back", async () => {
    const { sessionRows } = await deleteTagEntries(["s"])
    await restoreTagEntries(sessionRows)
    expect(await notes()).toEqual(source)
  })

  it("does not copy one tag's note to a tag the user adds", async () => {
    const added = await addUserTagEntry({ date: day, tag: "sauna", comment: null })
    expect(added.comment).toBeNull()
  })

  it("does not copy a note to a new tag after another tag's note was cleared", async () => {
    await deleteTagEntries(["a2"])
    await updateDayComment(day, null, "two glasses")
    expect((await addUserTagEntry({ date: day, tag: "sauna", comment: null })).comment).toBeNull()
  })

  it("does not copy an edited note to a new tag when another note arrives with it", async () => {
    const own = (id: string, code: string, comment?: string) => ({ id, day: "2026-01-09", code, comment })
    const wine = own("w", "tag_generic_alcohol", "a glass")

    await importOuraFiles([enhancedTagCsv([wine, own("t", "tag_generic_stress")])])
    await updateDayComment("2026-01-09", "two glasses")
    await importOuraFiles([
      enhancedTagCsv([wine, own("t", "tag_generic_stress", "deadline"), own("new", "tag_generic_noisy")])
    ])
    expect(await notes()).toMatchObject({ w: "two glasses", t: "deadline", new: null })
  })

  it("keeps the own note of a tag that joins an edited day later", async () => {
    await updateDayComment(day, "two glasses!")
    await importOuraFiles([
      file([
        { id: "new", day, code: "tag_generic_noisy", comment: "party next door" },
        { id: "copy", day, code: "tag_generic_late_meal", comment: "two glasses" }
      ])
    ])
    expect(await notes()).toMatchObject({ new: "party next door", copy: "two glasses!" })
  })
})

describe("duplicate cleanup", () => {
  const copy = (id: string, patch: object = {}) => ({
    id, date: "2026-01-05", tag: "alcohol", comment: null, source: "oura" as const,
    sourceUpdatedAt: null, syncedAt: "2026-01-05", ...patch
  })

  it("keeps the copy with a note, and both when the notes differ (#120)", () => {
    expect(findDuplicateTagEntryIds([copy("a"), copy("b", { comment: "x" })])).toEqual(["a"])
    expect(
      findDuplicateTagEntryIds([
        copy("a", { comment: "x" }), copy("b", { comment: "y" }), copy("c", { comment: "x" })
      ])
    ).toEqual(["c"])
    expect(findDuplicateTagEntryIds([copy("a"), copy("b", { endDate: "2026-01-07" })])).toEqual(["a"])
    expect(findDuplicateTagEntryIds([copy("a"), copy("b"), copy("c")])).toEqual(["b", "c"])
  })

  it("never removes the last copy after another tab removed the others (#81, #92)", async () => {
    await db.tagEntries.bulkPut([copy("a"), copy("b"), copy("c")])
    await deleteTagEntries(["a"])

    const { tombstones } = await deleteDuplicateTagEntries(["b", "c", "gone"])
    expect(tombstones.map((item) => item.id)).toEqual(["b"])
    expect((await db.tagEntries.toArray()).map((entry) => entry.id)).toEqual(["c"])
  })
})

describe("renames cover later exports (#121)", () => {
  const first = { id: "one", day: "2026-01-01", code: "tag_generic_alcohol" }
  const later = { id: "two", day: "2026-01-08", code: "tag_generic_alcohol" }

  it("stores new rows under the user's name, also after a backup round trip", async () => {
    await importOuraFiles([enhancedTagCsv([first])])
    await renameTag("alcohol", "wine")
    const backup = await backUp()

    await importOuraFiles([enhancedTagCsv([first, later])])
    expect((await row("two"))?.tag).toBe("wine")

    await db.tagEntries.clear()
    await restoreTagBackup(backup)
    await importOuraFiles([enhancedTagCsv([later])])
    expect((await row("two"))?.tag).toBe("wine")
  })

  it("ends when the tag is renamed back", async () => {
    await importOuraFiles([enhancedTagCsv([first])])
    await renameTag("alcohol", "wine")
    await renameTag("wine", "red wine")
    await renameTag("red wine", "alcohol")
    expect(await row("one")).not.toHaveProperty("sourceTag")

    await importOuraFiles([enhancedTagCsv([first, later])])
    expect((await row("two"))?.tag).toBe("alcohol")
  })

  it("stays ended when a backup still holds the old name", async () => {
    await importOuraFiles([enhancedTagCsv([first])])
    await renameTag("alcohol", "wine")
    const backup = await backUp()

    await renameTag("wine", "alcohol")
    await importOuraFiles([enhancedTagCsv([first, later])])
    await restoreTagBackup(backup)
    expect(await storedTagLabels()).toEqual(["2026-01-01:alcohol", "2026-01-08:alcohol"])
  })

  it("learns the source name of tags renamed by an earlier version", async () => {
    await db.tagEntries.put({
      id: "one", date: first.day, tag: "wine", comment: null, source: "oura",
      sourceUpdatedAt: null, syncedAt: first.day, localEdits: { tag: true }
    })
    await importOuraFiles([enhancedTagCsv([first, later])])
    expect(await storedTagLabels()).toEqual(["2026-01-01:wine", "2026-01-08:wine"])
  })

  it("follows a renamed tag that was then deleted", async () => {
    await importOuraFiles([enhancedTagCsv([first])])
    await deleteTagEntries(["one"])
    await renameTag("alcohol", "wine")
    await importOuraFiles([enhancedTagCsv([first, later])])
    expect(await storedTagLabels()).toEqual(["2026-01-08:wine"])
  })
})

describe("deletions in a backup (#122)", () => {
  it.each([true, false])("leave a tag the user brought back alone (snapshot: %s)", async (snapshot) => {
    await importSampleTags()
    const { sessionRows } = await deleteTagEntries(["oura-1"])
    const backup = await backUp()
    if (!snapshot) backup.deletedTagIds = backup.deletedTagIds.map(({ entry: _entry, ...rest }) => rest)

    await restoreTagEntries(sessionRows)
    // The new sync time must not make the tag look newly imported.
    await importSampleTags()
    await updateDayComment("2026-01-01", "edited after coming back")

    expect(await restoreTagBackup(backup)).toMatchObject({ deleted: 0 })
    expect((await row("oura-1"))?.comment).toBe("edited after coming back")

    await importSampleTags()
    expect((await row("oura-1"))?.comment).toBe("edited after coming back")
  })

  it("do not count as skipped tags when they change a tag that came back", async () => {
    await importSampleTags()
    const before = await row("oura-1")
    await deleteTagEntries(["oura-1"])
    await renameTag("alcohol", "wine")
    const backup = await backUp()

    await db.deletedTagIds.clear()
    await db.tagEntries.put({ ...before!, restoredAt: "2100-01-01T00:00:00.000Z" })
    expect(await restoreTagBackup(backup)).toMatchObject({ added: 0, deleted: 0, skipped: 2, updated: 1 })
  })

  it("still apply to rows that an import brings, and keep a copy of what they remove", async () => {
    await importSampleTags()
    await deleteTagEntries(["oura-1"])
    const backup = await backUp()
    backup.deletedTagIds = backup.deletedTagIds.map(({ entry: _entry, ...rest }) => ({
      ...rest, deletedAt: "2026-01-02T00:00:00.000Z"
    }))
    const reset = () => Promise.all([db.tagEntries.clear(), db.deletedTagIds.clear()])

    await reset()
    await restoreTagBackup(backup)
    await importSampleTags()
    expect(await row("oura-1")).toBeUndefined()

    await reset()
    await importSampleTags()
    expect(await restoreTagBackup(backup)).toMatchObject({ deleted: 1 })
    expect(await row("oura-1")).toBeUndefined()
    expect((await db.deletedTagIds.get("oura-1"))?.entry?.tag).toBe("alcohol")
  })
})

describe("older tag rows (#124)", () => {
  const version = (updated: string, comment: string, tag = "tag_generic_alcohol") =>
    csvFile("enhancedtag.csv", [
      "id,day,tag_type_code,comment,updated_at",
      `a,2026-01-05,${tag},${comment},${updated}`
    ])
  const newer = () => version("2026-01-06T09:00:00+02:00", "newer")
  const older = () => version("2026-01-05T09:00:00Z", "older", "tag_generic_stress")

  it("keep the newer row in every import order", async () => {
    for (const imports of [
      [[newer()], [older()]], [[older()], [newer()]], [[newer(), older()]], [[older(), newer()]]
    ]) {
      await db.tagEntries.clear()
      for (const files of imports) await importOuraFiles(files)
      expect(await row("a")).toMatchObject({ comment: "newer", tag: "alcohol" })
    }
  })
})

describe("tags lasting several days (#126)", () => {
  const file = (end: string) =>
    csvFile("enhancedtag.csv", [
      "id,start_day,end_day,tag_type_code,custom_name",
      `v,2026-01-01,${end},custom,Vacation`
    ])

  it("store one row with its last day, which survives a backup", async () => {
    await importOuraFiles([file("2026-01-06")])
    expect(await db.tagEntries.toArray()).toMatchObject([{ id: "v", endDate: "2026-01-06" }])

    const backup = await backUp()
    await db.tagEntries.clear()
    await restoreTagBackup(backup)
    expect((await row("v"))?.endDate).toBe("2026-01-06")
  })

  it.each(["", "2026-01-01", "2025-12-30", "2026-02-31", "9999-12-31"])(
    "are single days when they end on %j", async (end) => {
      await importOuraFiles([file(end)])
      expect(await row("v")).not.toHaveProperty("endDate")
    }
  )

  it("take a note written on any of their days", async () => {
    await importOuraFiles([file("2026-01-06")])
    await updateDayComment("2026-01-04", "at the sea")
    expect((await row("v"))?.comment).toBe("at the sea")
    await updateDayComment("2026-01-07", "later")
    expect((await row("v"))?.comment).toBe("at the sea")
  })
})

describe("restoring a backup of the same tags changes nothing", () => {
  it("keeps the name of a tag added under a name that was renamed away", async () => {
    await importSampleTags()
    await renameTag("alcohol", "wine")
    await addUserTagEntry({ date: "2026-01-03", tag: "alcohol", comment: null })
    const before = await db.tagEntries.toArray()

    await restoreTagBackup(await backUp())
    expect(await db.tagEntries.toArray()).toEqual(before)

    // Also one added after the backup was made.
    const backup = await backUp()
    await addUserTagEntry({ date: "2026-01-04", tag: "alcohol", comment: null })
    await restoreTagBackup(backup)
    expect(await storedTagLabels()).toContain("2026-01-04:alcohol")
  })

  it("keeps a tag's own note when it equals the source of another tag's edited note", async () => {
    const tags = (note: string) =>
      enhancedTagCsv([
        { id: "a", day: "2026-01-01", code: "tag_generic_alcohol", comment: note },
        { id: "b", day: "2026-01-01", code: "tag_generic_stress", comment: "late" }
      ])

    await importOuraFiles([tags("early")])
    await updateDayComment("2026-01-01", "edited", "early")
    const backup = await backUp()
    await db.tagEntries.clear()
    await importOuraFiles([tags("late")])
    await restoreTagBackup(backup)

    expect((await row("a"))?.comment).toBe("edited")
    expect((await row("b"))?.comment).toBe("late")
  })
})

it("keeps line breaks in a note through a backup (#132)", async () => {
  await importSampleTags()
  await updateDayComment("2026-01-01", "first line\nsecond line!")
  const backup = await backUp()
  await db.tagEntries.clear()
  await restoreTagBackup(backup)
  expect((await row("oura-1"))?.comment).toBe("first line\nsecond line!")
})
