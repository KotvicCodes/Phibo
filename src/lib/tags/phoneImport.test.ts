import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it } from "vitest"
import { db } from "../db"
import type { TagEntryRow } from "../db/types"
import { buildTagBackup, restoreTagBackup } from "./backup"
import { importPhoneFile, importPhoneTags } from "./phoneImport"
import { createTransferCode, encryptPhoneTags, type PhoneTags } from "./phoneTransfer"
import { deleteTagEntries, renameTag, restoreTagEntries, updateDayComment } from "./store"

const date = "2026-01-02"
const id = (n: number) => `phone-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const time = (hour: number) => `2026-01-02T${String(hour).padStart(2, "0")}:00:00.000Z`
const tag = (n: number, name: string) => ({ id: id(n), date, tag: name, createdAt: time(1) })
const file = (patch: Partial<PhoneTags>): PhoneTags => ({ tags: [], removed: [], notes: [], ...patch })
const note = (text: string, hour: number) => ({ date, note: text, updatedAt: time(hour) })
const oura: TagEntryRow = {
  id: "oura-1", date, tag: "stress", comment: "deadline", source: "oura",
  sourceUpdatedAt: null, syncedAt: time(0)
}
const stored = async () =>
  Object.fromEntries((await db.tagEntries.toArray()).map((row) => [row.tag, row.comment]))

beforeEach(async () => {
  await Promise.all([db.tagEntries.clear(), db.deletedTagIds.clear(), db.importRuns.clear()])
})

describe("phone tag import", () => {
  it("adds tags as the user's own, and repeating it changes nothing", async () => {
    const data = file({ tags: [tag(1, "wine"), tag(2, "sauna")], notes: [note("tired", 2)] })

    expect(await importPhoneTags(data)).toEqual({ added: 2, removed: 0, updatedNotes: 0, keptNotes: 0, keptTags: 0 })
    const rows = await db.tagEntries.toArray()
    expect(rows.map((row) => row.source)).toEqual(["user", "user"])
    expect(await importPhoneTags(data)).toEqual({ added: 0, removed: 0, updatedNotes: 0, keptNotes: 0, keptTags: 0 })
    expect(await db.tagEntries.toArray()).toEqual(rows)
  })

  it("brings over later note edits and removals", async () => {
    await importPhoneTags(file({ tags: [tag(1, "wine"), tag(2, "sauna")], notes: [note("tired", 2)] }))

    expect(
      await importPhoneTags(
        file({ tags: [tag(1, "wine")], removed: [{ id: id(2), removedAt: time(3) }], notes: [note("rested", 4)] })
      )
    ).toEqual({ added: 0, removed: 1, updatedNotes: 1, keptNotes: 0, keptTags: 0 })
    expect(await stored()).toEqual({ wine: "rested" })

    await importPhoneTags(file({ tags: [tag(1, "wine")], notes: [note("", 5)] }))
    expect(await stored()).toEqual({ wine: null })
  })

  it("never touches a row that did not come from a phone, even with a phone's id", async () => {
    const rows = [1, 2].map((n) => ({ ...oura, id: id(n) }))
    await db.tagEntries.bulkPut(rows)

    expect(
      await importPhoneTags(
        file({ tags: [tag(1, "wine")], removed: [{ id: id(2), removedAt: time(3) }], notes: [note("phone", 4)] })
      )
    ).toEqual({ added: 0, removed: 0, updatedNotes: 0, keptNotes: 0, keptTags: 0 })
    expect(await db.tagEntries.toArray()).toEqual(rows)
    expect(await db.deletedTagIds.toArray()).toEqual([])
  })

  it("gives the same result when files arrive in the wrong order", async () => {
    const older = file({ tags: [tag(1, "wine"), tag(2, "sauna")], notes: [note("old", 2)] })
    const newer = file({ tags: [tag(1, "wine")], removed: [{ id: id(2), removedAt: time(3) }], notes: [note("new", 4)] })

    await importPhoneTags(newer)
    await importPhoneTags(older)
    expect(await stored()).toEqual({ wine: "new" })
  })

  it("adds a tag that was removed and tagged again on the phone", async () => {
    await importPhoneTags(file({ tags: [tag(1, "wine")] }))
    await importPhoneTags(file({ tags: [tag(2, "wine")], removed: [{ id: id(1), removedAt: time(3) }] }))

    expect((await db.tagEntries.toArray()).map((row) => row.id)).toEqual([id(2)])
  })

  it("keeps what the user changed on the computer", async () => {
    await importPhoneTags(file({ tags: [tag(1, "wine"), tag(2, "sauna")], notes: [note("phone", 2)] }))
    await renameTag("wine", "red wine")
    await updateDayComment(date, "computer")
    await deleteTagEntries([id(2)])

    const result = await importPhoneTags(
      file({ tags: [tag(1, "wine"), tag(2, "sauna"), tag(3, "walk")], notes: [note("phone again", 5)] })
    )

    expect(result).toEqual({ added: 1, removed: 0, updatedNotes: 0, keptNotes: 1, keptTags: 0 })
    expect(await stored()).toEqual({ "red wine": "computer", walk: "computer" })
  })

  it("leaves the comment of an Oura tag alone and keeps the phone's note", async () => {
    await db.tagEntries.put(oura)
    await importPhoneTags(file({ tags: [tag(1, "wine")], notes: [note("tired", 2)] }))

    expect(await stored()).toEqual({ stress: "deadline", wine: "tired" })
    expect(await db.tagEntries.get("oura-1")).toEqual(oura)
  })
})

describe("rows the user changed on the computer", () => {
  it("updates the note of a renamed tag without undoing the rename", async () => {
    await importPhoneTags(file({ tags: [tag(1, "wine")], notes: [note("old", 2)] }))
    await renameTag("wine", "red wine")
    await importPhoneTags(file({ tags: [tag(1, "wine")], notes: [note("new", 3)] }))

    expect(await db.tagEntries.get(id(1))).toMatchObject({
      tag: "red wine", comment: "new", localEdits: { tag: true }
    })
  })

  it("keeps a removed tag's content, so nothing is lost for good", async () => {
    await importPhoneTags(file({ tags: [tag(1, "wine")], notes: [note("tired", 2)] }))
    await importPhoneTags(file({ removed: [{ id: id(1), removedAt: time(3) }] }))

    expect(await db.deletedTagIds.get(id(1))).toMatchObject({ entry: { tag: "wine", comment: "tired" } })
  })

  const removeAll = file({ removed: [1, 2].map((n) => ({ id: id(n), removedAt: time(5) })) })

  it("keeps the day's last tag while it holds a note edited here", async () => {
    await importPhoneTags(file({ tags: [tag(1, "wine"), tag(2, "sauna")] }))
    await updateDayComment(date, "computer")

    expect(await importPhoneTags(removeAll)).toMatchObject({ removed: 1, keptTags: 1 })
    expect(Object.values(await stored())).toEqual(["computer"])
    expect(await importPhoneTags(removeAll)).toMatchObject({ removed: 0, keptTags: 1 })
  })

  it.each([
    ["another tag stays", async () => { await db.tagEntries.put({ ...oura, comment: "computer", localEdits: { comment: true } }); return removeAll }],
    ["the phone adds another tag", async () => ({ ...removeAll, tags: [tag(3, "walk")] })]
  ])("removes the tag when %s to hold that note", async (_name, prepare) => {
    await importPhoneTags(file({ tags: [tag(1, "wine")] }))
    await updateDayComment(date, "computer")

    expect(await importPhoneTags(await prepare())).toMatchObject({ removed: 1, keptTags: 0 })
    expect(Object.values(await stored())).toEqual(["computer"])
  })
})

describe("removals on the phone against decisions made here", () => {
  const removeFirst = (patch: Partial<PhoneTags> = {}) =>
    file({ removed: [{ id: id(1), removedAt: time(3) }], ...patch })

  it("keeps a tag the user deleted and brought back after the phone removed it", async () => {
    await importPhoneTags(file({ tags: [tag(1, "wine")] }))
    const { sessionRows } = await deleteTagEntries([id(1)])
    await restoreTagEntries(sessionRows)

    expect(await importPhoneTags(removeFirst())).toMatchObject({ removed: 0, keptTags: 0 })
    expect(await stored()).toEqual({ wine: null })
  })

  it("keeps the edited note when another tag of the day has its own (#120)", async () => {
    await db.tagEntries.put(oura)
    await importPhoneTags(file({ tags: [tag(1, "wine")], notes: [note("phone", 2)] }))
    await updateDayComment(date, "computer", "phone")

    expect(
      await importPhoneTags(removeFirst({ tags: [tag(2, "walk")], notes: [note("phone", 2)] }))
    ).toMatchObject({ added: 1, removed: 0, keptTags: 1 })
    expect(await stored()).toEqual({ stress: "deadline", wine: "computer", walk: "phone" })
  })

  it("moves the edited note to the new tag when the day's other tags have none", async () => {
    await db.tagEntries.put({ ...oura, comment: null })
    await importPhoneTags(file({ tags: [tag(1, "wine")] }))
    await db.tagEntries.update(id(1), { comment: "computer", localEdits: { comment: true } })
    const replaced = removeFirst({ tags: [tag(2, "wine")] })

    expect(await importPhoneTags(replaced)).toMatchObject({ added: 1, removed: 1, keptTags: 0 })
    expect(await stored()).toEqual({ stress: null, wine: "computer" })
  })

  it.each(["backup first", "phone file first"])(
    "brings the edited note to another computer with the %s", async (order) => {
      await importPhoneTags(file({ tags: [tag(1, "wine")] }))
      await updateDayComment(date, "computer")
      await importPhoneTags(removeFirst())
      const backup = buildTagBackup(await db.tagEntries.toArray(), await db.deletedTagIds.toArray())
      await db.tagEntries.clear()
      await db.deletedTagIds.clear()

      const steps = [() => restoreTagBackup(backup), () => importPhoneTags(removeFirst())]
      for (const step of order === "backup first" ? steps : steps.reverse()) await step()

      expect(await stored()).toEqual({ wine: "computer" })
      expect(await db.deletedTagIds.count()).toBe(0)
    }
  )

  // The phone's removal counts as long as another tag holds the note.
  it.each([
    { left: "another tag", tags: [tag(2, "sauna")], removes: [1], result: { sauna: "computer" } },
    { left: "a new tag", tags: [tag(3, "tea")], removes: [1, 2], result: { tea: "computer" } },
    { left: "no tag", tags: [], removes: [1, 2], result: { wine: "computer" } }
  ])("leaves the edited note on $left in either order", async ({ tags, removes, result }) => {
    await importPhoneTags(file({ tags: [tag(1, "wine"), tag(2, "sauna")] }))
    await updateDayComment(date, "computer")
    const backup = buildTagBackup(await db.tagEntries.toArray(), [])
    const later = file({
      tags, removed: removes.map((n) => ({ id: id(n), removedAt: time(3) }))
    })

    for (const order of ["backup first", "phone file first"]) {
      await db.tagEntries.clear()
      await db.deletedTagIds.clear()
      const steps = [() => restoreTagBackup(backup), () => importPhoneTags(later)]
      for (const step of order === "backup first" ? steps : steps.reverse()) await step()

      expect(await stored(), order).toEqual(result)
      // Repeating the phone file confirms the result.
      await importPhoneTags(later)
      expect(await stored(), order).toEqual(result)
    }
  })

  it("does not let a backup bring back an unedited tag the phone removed", async () => {
    await importPhoneTags(file({ tags: [tag(1, "wine")], notes: [note("phone", 2)] }))
    const backup = buildTagBackup(await db.tagEntries.toArray(), [])
    await db.tagEntries.clear()
    await importPhoneTags(removeFirst())
    await restoreTagBackup(backup)

    expect(await db.tagEntries.count()).toBe(0)
  })
})

it("keeps using the computer's name for a tag the phone sends again (#121)", async () => {
  await importPhoneTags(file({ tags: [tag(1, "wine")] }))
  await renameTag("wine", "red wine")
  await importPhoneTags(file({ tags: [tag(1, "wine"), { ...tag(2, "wine"), date: "2026-01-03" }] }))

  expect((await db.tagEntries.toArray()).map((row) => row.tag)).toEqual(["red wine", "red wine"])
})

describe("phone file import", () => {
  it("imports with the right code and leaves no history entry", async () => {
    const code = createTransferCode()
    const text = await encryptPhoneTags(file({ tags: [tag(1, "wine")] }), code)

    await expect(importPhoneFile({ text: async () => text }, createTransferCode())).rejects.toThrow("does not match")
    expect(await db.tagEntries.count()).toBe(0)
    expect(await importPhoneFile({ text: async () => text }, code)).toMatchObject({ added: 1 })
    expect(await db.importRuns.count()).toBe(0)
  })

  it("stays wiped when local data is deleted while the file is read", async () => {
    const code = createTransferCode()
    const text = await encryptPhoneTags(file({ tags: [tag(1, "wine")] }), code)
    const reading = {
      async text() {
        await db.importRuns.clear()
        return text
      }
    }

    await expect(importPhoneFile(reading, code)).rejects.toThrow("Import stopped")
    expect(await db.tagEntries.count()).toBe(0)
  })
})
