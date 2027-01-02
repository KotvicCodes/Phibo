import { db } from "../db"
import { parseExperiments, type Experiment } from "../experiments"
import { compareTimes, getRangeEnd, isCalendarDate } from "../calendarDate"
import { assertImportRunActive, ImportRunCancelledError } from "../oura/importRun"
import {
  getDayNoteStates,
  getNoteEdits,
  getTagRenames,
  toDayNoteState,
  userTagIdPrefix,
  wasRestoredAfter,
  withDayNote,
  withKnownNote,
  withKnownRename,
  type NoteEdits
} from "./store"
import { getTagIdentityKey } from "./identity"
import { isPhoneTagId } from "./phoneTransfer"
import type { DeletedTagIdRow, TagEntryRow } from "../db/types"

interface PhiboTagBackup {
  schema: "phibo-tag-backup"
  version: 1
  exportedAt: string
  tagEntries: TagEntryRow[]
  deletedTagIds: DeletedTagIdRow[]
  // Left out without any, so such a backup reads the same as before.
  experiments?: Experiment[]
}

interface TagRestoreResult {
  added: number
  // Tags already here that took a rename or note edit from the backup.
  updated: number
  skipped: number
  deleted: number
  invalidRows: number
}

// Restore errors stay privacy-safe: file shape and counts only, never tag
// labels, comments, or dates.
export class TagBackupError extends Error {}


export function buildTagBackup(
  tagEntries: TagEntryRow[],
  deletedTagIds: DeletedTagIdRow[],
  experiments: Experiment[] = []
): PhiboTagBackup {
  return {
    schema: "phibo-tag-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    tagEntries,
    deletedTagIds,
    ...(experiments.length > 0 ? { experiments } : {})
  }
}

export function parseTagBackup(text: string) {
  let parsed: unknown

  try {
    parsed = JSON.parse(text)
  } catch {
    throw new TagBackupError("Could not read that file as JSON.")
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as Record<string, unknown>).schema !== "phibo-tag-backup"
  ) {
    throw new TagBackupError("This file is not a Phibo tag backup.")
  }

  const backup = parsed as Record<string, unknown>

  if (backup.version !== 1) {
    throw new TagBackupError("This backup was made by a newer Phibo version.")
  }

  if (!Array.isArray(backup.tagEntries) || !Array.isArray(backup.deletedTagIds)) {
    throw new TagBackupError("This tag backup file is incomplete.")
  }

  let invalidRows = 0
  const tagEntries: TagEntryRow[] = []

  for (const row of backup.tagEntries) {
    const entry = parseTagEntryRow(row)

    if (entry) {
      tagEntries.push(entry)
    } else {
      invalidRows += 1
    }
  }

  const deletedTagIds: DeletedTagIdRow[] = []

  for (const row of backup.deletedTagIds) {
    const tombstone = parseDeletedTagIdRow(row)

    if (tombstone) {
      deletedTagIds.push(tombstone)
    } else {
      invalidRows += 1
    }
  }

  return {
    backup: buildTagBackup(tagEntries, deletedTagIds, parseExperiments(backup.experiments)),
    invalidRows
  }
}

function parseTagEntryRow(row: unknown): TagEntryRow | null {
  if (typeof row !== "object" || row === null) {
    return null
  }

  const record = row as Record<string, unknown>

  if (
    typeof record.id !== "string" ||
    record.id.length === 0 ||
    typeof record.date !== "string" ||
    !isCalendarDate(record.date) ||
    typeof record.tag !== "string" ||
    record.tag.trim().length === 0
  ) {
    return null
  }

  const endDate = getRangeEnd(record.date, getText(record.endDate))
  const sourceTag = getText(record.sourceTag)
  const restoredAt = getText(record.restoredAt)

  return {
    id: record.id,
    date: record.date,
    tag: record.tag,
    comment: typeof record.comment === "string" ? record.comment : null,
    source: record.source === "user" ? "user" : "oura",
    sourceUpdatedAt:
      typeof record.sourceUpdatedAt === "string" ? record.sourceUpdatedAt : null,
    syncedAt:
      typeof record.syncedAt === "string"
        ? record.syncedAt
        : new Date().toISOString(),
    ...parseLocalEdits(record.localEdits),
    ...(endDate ? { endDate } : {}),
    ...(sourceTag ? { sourceTag } : {}),
    ...(restoredAt ? { restoredAt } : {})
  }
}

function getText(value: unknown) {
  return typeof value === "string" && value.trim() !== "" ? value : null
}

function parseLocalEdits(value: unknown): Pick<TagEntryRow, "localEdits"> {
  if (typeof value !== "object" || value === null) {
    return {}
  }

  const record = value as Record<string, unknown>
  const localEdits = {
    ...(record.tag === true ? { tag: true as const } : {}),
    ...(record.comment === true ? { comment: true as const } : {})
  }

  return Object.keys(localEdits).length > 0 ? { localEdits } : {}
}

function parseDeletedTagIdRow(row: unknown): DeletedTagIdRow | null {
  if (typeof row !== "object" || row === null) {
    return null
  }

  const record = row as Record<string, unknown>

  if (typeof record.id !== "string" || record.id.length === 0) {
    return null
  }

  const entry = parseTagEntryRow(record.entry)

  return {
    id: record.id,
    deletedAt:
      typeof record.deletedAt === "string"
        ? record.deletedAt
        : new Date().toISOString(),
    ...(entry ? { entry } : {})
  }
}

// Merges a backup into the local tags. It adds what is missing, takes the
// backup's renames and note edits for rows that have none here, and applies
// its deletions, so restoring and importing give the same tags in any order.
// Edits, deletions, and restores made here win, and running the same restore
// twice changes nothing.
export async function restoreTagBackup(
  backup: PhiboTagBackup,
  importRunId?: string
): Promise<Omit<TagRestoreResult, "invalidRows">> {
  const result = { added: 0, updated: 0, skipped: 0, deleted: 0 }

  await db.transaction("rw", ["tagEntries", "deletedTagIds", "importRuns"], async (tx) => {
    if (importRunId) await assertImportRunActive(tx, importRunId)

    const backupTagById = new Map(backup.tagEntries.map((row) => [row.id, row]))
    const [revokedRemovals, localTombstones] = partition(
      await tx.deletedTagIds.toArray(),
      (row) => isRevokedRemoval(row, backupTagById.get(row.id))
    )

    await tx.deletedTagIds.bulkDelete(revokedRemovals.map((row) => row.id))

    const localById = new Map((await tx.tagEntries.toArray()).map((row) => [row.id, row]))
    const localTombstoneById = new Map(localTombstones.map((row) => [row.id, row]))
    const locallyDeletedIds = new Set(localTombstoneById.keys())
    const backupRows = [
      ...backup.deletedTagIds.flatMap((row) => row.entry ?? []),
      ...backup.tagEntries
    ]
    const backupRowById = new Map(backupRows.map((row) => [row.id, row]))
    const knownRows = [
      ...localTombstones.flatMap((row) => row.entry ?? []),
      ...localById.values()
    ]
    // Read before the backup changes anything, so a day's note that was
    // edited or cleared here covers the rows the backup adds to the day.
    const localNoteEdits = getNoteEdits(knownRows, backupRowById)
    const dayNotes = await getDayNoteStates(tx, backupRows.map((row) => row.date))
    const localRenames = getTagRenames(knownRows)
    const withLocalEdits = (entry: TagEntryRow) =>
      withKnownNote(
        withKnownRename(entry, localRenames),
        localNoteEdits,
        dayNotes
      )

    // Local tombstones win on id collisions, so a backup made before a rename
    // cannot drag the old label back into the label lists.
    const deletions = backup.deletedTagIds.filter((row) => {
      const local = localById.get(row.id)

      return !locallyDeletedIds.has(row.id) && !(local && outlivesDeletion(local, row))
    })

    // The tombstone keeps the row as it was here, so nothing is lost.
    await tx.deletedTagIds.bulkPut(
      deletions.map((row) => {
        const local = localById.get(row.id)
        const entry = local
          ? withBackupEdits(local, row.entry)
          : row.entry && withLocalEdits(row.entry)

        return { ...row, ...(entry ? { entry } : {}) }
      })
    )

    const removedIds = deletions.flatMap((row) => (localById.has(row.id) ? [row.id] : []))

    await tx.tagEntries.bulkDelete(removedIds)
    removedIds.forEach((id) => localById.delete(id))
    result.deleted = removedIds.length

    const deletedIds = new Set([...locallyDeletedIds, ...deletions.map((row) => row.id)])
    const addedRows = backup.tagEntries
      .filter((row) => !deletedIds.has(row.id) && !localById.has(row.id))
      .map(withLocalEdits)
    // Rows here can come from a newer export than the backup, so its renames
    // and note edits reach the ones it does not list too.
    const backupRenames = getTagRenames(backupRows)

    // A tag renamed back to the source's name here stays that way.
    for (const row of knownRows) {
      if (row.localEdits?.tag && !row.sourceTag) {
        backupRenames.delete(getTagIdentityKey(row.tag))
      }
    }

    const backupNoteEdits = getNoteEdits(
      backupRows,
      new Map([...localById].filter(([, row]) => !hasOwnNote(row)))
    )
    const updatedRows = [...localById.values()].flatMap((local) => {
      const listed = backupRowById.get(local.id)
      // The backup says itself whether it renamed or edited a row it lists, so
      // only the others follow what it did to rows like them.
      const edited = listed
        ? withBackupEdits(local, listed)
        : withSimilarBackupEdits(local, backupRenames, backupNoteEdits)

      return isSameRow(local, edited) ? [] : [edited]
    })

    const liveRows = new Map(
      [...localById.values(), ...updatedRows, ...addedRows].map((row) => [row.id, row])
    )
    const { heirs, holders } = findMissingNoteHolders(
      backup.tagEntries.filter((row) => isUnknownPhoneRemoval(localTombstoneById.get(row.id))),
      [...liveRows.values()],
      backup.tagEntries
    )

    await tx.deletedTagIds.bulkDelete(holders.map((row) => row.id))
    addedRows.push(...holders.map(withLocalEdits))

    await tx.tagEntries.bulkPut([...addedRows, ...updatedRows, ...heirs])
    result.added = addedRows.length
    result.updated = updatedRows.length

    // Only the backup's tags count here, not the deleted ones it remembers.
    const backupTagIds = new Set(backup.tagEntries.map((row) => row.id))

    result.skipped =
      backup.tagEntries.length -
      addedRows.length -
      updatedRows.filter((row) => backupTagIds.has(row.id)).length
  })

  return result
}

// A phone file can list a removal before the tag itself was ever here. The
// backup then decides, as the computer it came from did.
function isUnknownPhoneRemoval(removal: DeletedTagIdRow | undefined) {
  return removal !== undefined && removal.entry === undefined && isPhoneTagId(removal.id)
}

// The user brought this tag back after the phone had removed it.
function isRevokedRemoval(removal: DeletedTagIdRow, backup: TagEntryRow | undefined) {
  return (
    backup !== undefined &&
    isUnknownPhoneRemoval(removal) &&
    wasRestoredAfter(backup, removal.deletedAt)
  )
}

// A note edited on the computer outlives the tags the phone removed, as in a
// phone import: a tag the phone added since takes over the day's only note,
// and otherwise one of the removed tags stays to hold it.
function findMissingNoteHolders(
  removed: TagEntryRow[],
  live: TagEntryRow[],
  backupRows: TagEntryRow[]
) {
  const noteKey = (row: TagEntryRow) => `${row.date} ${row.comment}`
  const held = new Set(live.map(noteKey))
  const backupIds = new Set(backupRows.map((row) => row.id))
  const heirs: TagEntryRow[] = []
  const holders: TagEntryRow[] = []

  for (const row of [...removed].sort((left, right) => compareTimes(left.id, right.id))) {
    if (!hasOwnNote(row) || !row.comment || held.has(noteKey(row))) {
      continue
    }

    const dayNote = toDayNoteState(backupRows.filter((other) => other.date === row.date))
    const newTags = live.filter(
      (other) =>
        other.date === row.date &&
        isPhoneTagId(other.id) &&
        !backupIds.has(other.id) &&
        !hasOwnNote(other)
    )

    if (dayNote.shared && newTags.length > 0) {
      heirs.push(...newTags.map((other) => withDayNote(other, dayNote)))
    } else {
      holders.push(row)
    }

    held.add(noteKey(row))
  }

  return { heirs, holders }
}

function partition<T>(rows: T[], matches: (row: T) => boolean) {
  return [rows.filter(matches), rows.filter((row) => !matches(row))] as const
}

// A deletion in a backup only removes a tag that an import brought here after
// it. A tag that was here before, or that the user brought back since, stays.
function outlivesDeletion(local: TagEntryRow, deletion: DeletedTagIdRow) {
  return (
    compareTimes(local.syncedAt, deletion.deletedAt) < 0 ||
    wasRestoredAfter(local, deletion.deletedAt)
  )
}

const hasOwnNote = (row: TagEntryRow) => row.localEdits?.comment === true

// A name typed on this computer is the user's choice, so only tags that came
// from Oura or the phone follow a rename made elsewhere.
function withSimilarBackupEdits(
  local: TagEntryRow,
  renames: Map<string, string>,
  noteEdits: NoteEdits
) {
  const renamed = local.id.startsWith(userTagIdPrefix)
    ? local
    : withKnownRename(local, renames)

  return hasOwnNote(renamed) ? renamed : withKnownNote(renamed, noteEdits, new Map())
}

// Takes a rename or note edit the backup made and the local row did not.
function withBackupEdits(local: TagEntryRow, backup: TagEntryRow | undefined): TagEntryRow {
  const takesTag = Boolean(backup?.localEdits?.tag && !local.localEdits?.tag)
  const takesComment = Boolean(backup?.localEdits?.comment && !local.localEdits?.comment)

  if (!backup || !(takesTag || takesComment)) {
    return local
  }

  return {
    ...local,
    ...(takesTag
      ? {
          tag: backup.tag,
          ...(local.tag !== backup.tag ? { sourceTag: local.tag } : {})
        }
      : {}),
    ...(takesComment ? { comment: backup.comment } : {}),
    localEdits: {
      ...local.localEdits,
      ...(takesTag ? { tag: true as const } : {}),
      ...(takesComment ? { comment: true as const } : {})
    }
  }
}

function isSameRow(left: TagEntryRow, right: TagEntryRow) {
  return (
    left.tag === right.tag &&
    left.comment === right.comment &&
    left.localEdits?.tag === right.localEdits?.tag &&
    left.localEdits?.comment === right.localEdits?.comment
  )
}

// Register before reading the file, and check the run in the write
// transaction. A wipe clears it atomically with the tags, including when
// another tab wipes or the Settings component was replaced meanwhile.
//
// The caller keeps the experiments, outside the database, and says how many
// were new.
export async function restoreTagBackupFile(
  file: Pick<File, "text">,
  saveExperiments: (experiments: Experiment[]) => number = () => 0
) {
  const id = crypto.randomUUID()
  const now = new Date().toISOString()
  await db.importRuns.add({
    id, startedAt: now, finishedAt: null, status: "running",
    startDate: now.slice(0, 10), endDate: now.slice(0, 10),
    recordsSynced: 0, errorMessage: null
  })
  try {
    const { backup, invalidRows } = parseTagBackup(await file.text())
    const result = await restoreTagBackup(backup, id)
    // A wipe waits for this transaction or has removed the run, so it also
    // removes experiments that are saved here.
    const addedExperiments = await db.transaction("rw", ["importRuns"], async (tx) => {
      await assertImportRunActive(tx, id)

      return saveExperiments(backup.experiments ?? [])
    })

    return { ...result, invalidRows, addedExperiments }
  } catch (error) {
    if (error instanceof ImportRunCancelledError) {
      throw new TagBackupError("Restore stopped because local data was deleted.")
    }
    throw error
  } finally {
    // Do not recreate history after a wipe. The temporary row is only a
    // cancellation guard, not an Oura import history entry.
    await db.importRuns.delete(id)
  }
}
