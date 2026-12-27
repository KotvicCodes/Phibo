import "fake-indexeddb/auto"
import { beforeEach, expect, it } from "vitest"
import { db } from "../db"
import { importOuraFiles } from "../oura/import"
import { buildTagBackup, parseTagBackup, restoreTagBackup } from "./backup"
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

// The order the README gives for moving from the extension to the desktop
// app. Importing first would make the restore skip the user's own edits.
it("keeps tag edits when a backup is restored before the export is imported", async () => {
  await importOuraFiles([exportFile()])
  await renameTag((await db.tagEntries.get("a"))!.tag, "wine")
  await updateDayComment("2025-01-01", "my note")
  await addUserTagEntry({ date: "2025-01-01", tag: "sauna", comment: null })
  await deleteTagEntries(["b"])
  const before = await stored()
  const file = JSON.stringify(
    buildTagBackup(await db.tagEntries.toArray(), await db.deletedTagIds.toArray())
  )

  await clear()
  await restoreTagBackup(parseTagBackup(file).backup)
  await importOuraFiles([exportFile()])

  expect(await stored()).toEqual(before)
  expect(before).toEqual([
    { date: "2025-01-01", tag: "sauna", comment: "my note" },
    { date: "2025-01-01", tag: "wine", comment: "my note" }
  ])
})
