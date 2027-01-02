// Adds the phone app's tags to the computer's database. Safe to repeat, and
// files may arrive in any order.
import { db, type PhiboTables } from "../db"
import type { TagEntryRow } from "../db/types"
import { assertImportRunActive, ImportRunCancelledError } from "../oura/importRun"
import {
  decryptPhoneTags,
  PhoneTransferError,
  type PhoneTag,
  type PhoneTags
} from "./phoneTransfer"
import {
  getDayNoteStates,
  getTagRenames,
  toDayNoteState,
  wasRestoredAfter,
  withDayNote,
  withKnownRename,
  type DayNoteState
} from "./store"

export interface PhoneImportResult {
  added: number
  updatedNotes: number
  removed: number
  // Phone notes that lost to a note the user edited on this computer.
  keptNotes: number
  // Tags removed on the phone that stay, because without them a note the user
  // edited on this computer would have nowhere to live.
  keptTags: number
}

export async function importPhoneTags(
  { tags: fileTags, removed: fileRemoved, notes }: PhoneTags,
  importRunId?: string
): Promise<PhoneImportResult> {
  const result = { added: 0, updatedNotes: 0, removed: 0, keptNotes: 0, keptTags: 0 }
  const noteByDate = new Map(notes.map((note) => [note.date, note]))
  const syncedAt = new Date().toISOString()

  await db.transaction(
    "rw",
    ["tagEntries", "deletedTagIds", "importRuns"],
    async (tx) => {
      if (importRunId) await assertImportRunActive(tx, importRunId)

      // A phone file may only change rows that came from a phone.
      const foreignIds = new Set(
        (await tx.tagEntries.bulkGet([...fileTags, ...fileRemoved].map((row) => row.id)))
          .filter((row) => row && row.source !== "user")
          .map((row) => row!.id)
      )
      const tags = fileTags.filter((tag) => !foreignIds.has(tag.id))
      const removed = fileRemoved.filter((row) => !foreignIds.has(row.id))
      const deletedIds = new Set(await tx.deletedTagIds.primaryKeys())
      const storedById = new Map(
        (
          await tx.tagEntries.bulkGet([...tags, ...removed].map((row) => row.id))
        ).flatMap((row) => (row ? [[row.id, row] as const] : []))
      )
      const isNew = (tag: PhoneTag) => !deletedIds.has(tag.id) && !storedById.has(tag.id)
      // A tag brought back on this computer after the phone removed it stays.
      const requested = removed.filter(
        (row) =>
          !deletedIds.has(row.id) &&
          !wasRestoredAfter(storedById.get(row.id), row.removedAt)
      )
      const { keptIds, movedNotes } = await findLastNoteHolders(
        tx,
        new Set(requested.map((row) => row.id)),
        new Set(tags.filter(isNew).map((tag) => tag.date))
      )
      const newRemovals = requested.filter((row) => !keptIds.has(row.id))
      const removedRows = newRemovals.map((row) => storedById.get(row.id))

      // Kept for rows never seen here too, so an older file cannot add them.
      await tx.deletedTagIds.bulkPut(
        newRemovals.map((row, index) => {
          const entry = removedRows[index]

          return { id: row.id, deletedAt: row.removedAt, ...(entry ? { entry } : {}) }
        })
      )
      await tx.tagEntries.bulkDelete(newRemovals.map((row) => row.id))
      result.removed = removedRows.filter(Boolean).length
      result.keptTags = keptIds.size
      newRemovals.forEach((row) => deletedIds.add(row.id))

      const liveTags = tags.filter((tag) => !deletedIds.has(tag.id))
      const renames = getTagRenames([
        ...(await tx.deletedTagIds.toArray()).flatMap((row) => row.entry ?? []),
        ...(await tx.tagEntries.toArray())
      ])
      const dayNotes = new Map([
        ...(await getDayNoteStates(tx, liveTags.map((tag) => tag.date))),
        ...movedNotes
      ])
      const changedNoteDates = new Set<string>()
      const keptNoteDates = new Set<string>()
      const rows: TagEntryRow[] = []

      liveTags.forEach((tag) => {
        const stored = storedById.get(tag.id)
        const note = noteByDate.get(tag.date)
        const comment = note?.note || null

        if (stored) {
          // Dates decide which note is newer, so an older file changes nothing.
          if (!note || note.updatedAt <= (stored.sourceUpdatedAt ?? "")) {
            return
          }

          if (stored.localEdits?.comment) {
            if (stored.comment !== comment) keptNoteDates.add(tag.date)
            return
          }

          if (stored.comment !== comment) changedNoteDates.add(tag.date)
          rows.push({ ...stored, comment, sourceUpdatedAt: note.updatedAt, syncedAt })
          return
        }

        const row = withKnownRename({
          id: tag.id,
          date: tag.date,
          tag: tag.tag,
          comment,
          source: "user",
          sourceUpdatedAt: note?.updatedAt ?? null,
          syncedAt
        }, renames)
        const dayNote = dayNotes.get(tag.date)

        // A note edited here covers the whole day, unless its tags hold several.
        // An unedited one belongs to the Oura tag it came with, so the phone's
        // note stays beside it.
        if (dayNote?.edited && dayNote.shared) {
          if (comment && dayNote.note !== comment) keptNoteDates.add(tag.date)
          rows.push(withDayNote(row, dayNote))
        } else {
          rows.push(row)
        }
        result.added += 1
      })

      await tx.tagEntries.bulkPut(rows)
      result.updatedNotes = changedNoteDates.size
      result.keptNotes = keptNoteDates.size
    }
  )

  return result
}

// Finds where each note that the user edited on this computer goes when the
// phone removes its tags. Another tag of the day may hold the same note, and a
// new tag takes over a note that the whole day shares. Otherwise one of the
// removed tags stays to hold it.
async function findLastNoteHolders(
  tx: Pick<PhiboTables, "tagEntries">,
  removedIds: Set<string>,
  newTagDates: Set<string>
) {
  const keptIds = new Set<string>()
  const movedNotes = new Map<string, DayNoteState>()
  const removedRows = await tx.tagEntries.bulkGet([...removedIds])
  const dates = new Set(
    removedRows.flatMap((row) => (row && hasEditedNote(row) ? row.date : []))
  )

  for (const date of dates) {
    const dayRows = await tx.tagEntries.getAllByIndex("date", date)
    const remaining = dayRows.filter((row) => !removedIds.has(row.id))
    const dayNote = toDayNoteState(dayRows)

    if (newTagDates.has(date) && dayNote.shared) {
      movedNotes.set(date, dayNote)
      continue
    }

    const heldNotes = new Set(remaining.map((row) => row.comment))

    for (const row of dayRows) {
      if (hasEditedNote(row) && !heldNotes.has(row.comment)) {
        heldNotes.add(row.comment)
        keptIds.add(row.id)
      }
    }
  }

  return { keptIds, movedNotes }
}

const hasEditedNote = (row: TagEntryRow) =>
  Boolean(row.comment && row.localEdits?.comment)

// Registers a run first, so deleting all local data while the file is being
// read cancels the import instead of being undone by it.
export async function importPhoneFile(file: Pick<File, "text">, code: string) {
  const id = crypto.randomUUID()
  const now = new Date().toISOString()

  await db.importRuns.add({
    id, startedAt: now, finishedAt: null, status: "running",
    startDate: now.slice(0, 10), endDate: now.slice(0, 10),
    recordsSynced: 0, errorMessage: null
  })

  try {
    return await importPhoneTags(await decryptPhoneTags(await file.text(), code), id)
  } catch (error) {
    if (error instanceof ImportRunCancelledError) {
      throw new PhoneTransferError("Import stopped because local data was deleted.")
    }
    throw error
  } finally {
    await db.importRuns.delete(id)
  }
}
