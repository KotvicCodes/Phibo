import "fake-indexeddb/auto"
import { beforeEach, expect, it, vi } from "vitest"
import { db } from "../db"
import { importOuraFiles } from "../oura/import"
import { buildTagBackup, parseTagBackup, restoreTagBackup, restoreTagBackupFile } from "./backup"
import { addUserTagEntry, deleteTagEntries, renameTag, updateDayComment } from "./store"

const exportFile = () =>
  new File(
    [
      "id,start_day,tag_type_code,comment\n",
      "a,2025-01-01,tag_generic_alcohol,source note\n",
      "b,2025-01-02,tag_generic_stress,\n"
    ],
    "enhancedtag.csv"
  )

async function clear() {
  await Promise.all([db.tagEntries.clear(), db.deletedTagIds.clear(), db.importRuns.clear()])
}

const stored = async () =>
  (await db.tagEntries.toArray())
    .map(({ date, tag, comment }) => ({ date, tag, comment }))
    .sort((left, right) => left.tag.localeCompare(right.tag))

beforeEach(clear)

const restore = (file: string) => restoreTagBackup(parseTagBackup(file).backup)

it("keeps tag edits whether the backup or the export comes first (#119)", async () => {
  await importOuraFiles([exportFile()])
  await renameTag((await db.tagEntries.get("a"))!.tag, "wine")
  await updateDayComment("2025-01-01", "my note")
  await addUserTagEntry({ date: "2025-01-01", tag: "sauna", comment: null })
  await deleteTagEntries(["b"])
  const before = await stored()
  const file = JSON.stringify(
    buildTagBackup(await db.tagEntries.toArray(), await db.deletedTagIds.toArray())
  )

  for (const steps of [
    [() => restore(file), () => importOuraFiles([exportFile()])],
    [() => importOuraFiles([exportFile()]), () => restore(file)],
    [() => importOuraFiles([exportFile()]), () => restore(file), () => restore(file)]
  ]) {
    await clear()
    for (const step of steps) await step()
    expect(await stored()).toEqual(before)
  }

  expect(before).toEqual([
    { date: "2025-01-01", tag: "sauna", comment: "my note" },
    { date: "2025-01-01", tag: "wine", comment: "my note" }
  ])
})

it("keeps changes made here after the backup (#119)", async () => {
  await importOuraFiles([exportFile()])
  await renameTag("alcohol", "wine")
  await updateDayComment("2025-01-01", "note in the backup")
  const file = JSON.stringify(buildTagBackup(await db.tagEntries.toArray(), []))

  await renameTag("wine", "red wine")
  await updateDayComment("2025-01-01", "newer note")

  expect(await restore(file)).toMatchObject({ added: 0, updated: 0, skipped: 2 })
  expect(await db.tagEntries.get("a")).toMatchObject({ tag: "red wine", comment: "newer note" })
})

it("renames rows that only a newer export holds, in both orders (#119, #121)", async () => {
  const newerExport = () =>
    new File(
      [
        "id,start_day,tag_type_code,comment\n",
        "a,2025-01-01,tag_generic_alcohol,\n",
        "c,2025-01-08,tag_generic_alcohol,\n"
      ],
      "enhancedtag.csv"
    )

  await importOuraFiles([exportFile()])
  await renameTag("alcohol", "wine")
  const file = JSON.stringify(buildTagBackup(await db.tagEntries.toArray(), []))

  for (const steps of [
    [() => restore(file), () => importOuraFiles([newerExport()])],
    [() => importOuraFiles([newerExport()]), () => restore(file)]
  ]) {
    await clear()
    for (const step of steps) await step()
    expect((await stored()).map((row) => row.tag)).toEqual(["stress", "wine", "wine"])
  }
})

it("carries experiments along with the tags", async () => {
  const experiment = { id: "one", name: "No late coffee", startDate: "2025-01-01", plan: "1001" }
  const text = JSON.stringify(buildTagBackup([], [], [experiment]))

  const save = vi.fn((experiments: unknown[]) => experiments.length)

  expect((await restoreTagBackupFile({ text: async () => text }, save)).addedExperiments).toBe(1)
  expect(save).toHaveBeenLastCalledWith([experiment])
  // A backup from before experiments restores as it did.
  expect(buildTagBackup([], [])).not.toHaveProperty("experiments")
  await restoreTagBackupFile({ text: async () => JSON.stringify(buildTagBackup([], [])) }, save)
  expect(save).toHaveBeenLastCalledWith([])
})
