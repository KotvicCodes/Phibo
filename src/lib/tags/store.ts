import { db } from "../db"
import type { DeletedTagIdRow, TagEntryRow } from "../db/types"
import { normalizeTagLabel } from "../oura/normalizer"

export async function getDeletedTagIdSet() {
  const ids = await db.deletedTagIds.toCollection().primaryKeys()

  return new Set(ids)
}

export function filterTombstonedTagEntries(
  entries: TagEntryRow[],
  deletedIds: Set<string>
) {
  if (deletedIds.size === 0) {
    return entries
  }

  return entries.filter((entry) => !deletedIds.has(entry.id))
}

// Keeps the user's own edits when a source row arrives again: a renamed
// label or an edited day note stays, while fields the user never touched
// take the source's latest values.
export function mergeIncomingTagEntry(
  stored: TagEntryRow | undefined,
  incoming: TagEntryRow
): TagEntryRow {
  const localEdits = stored?.localEdits

  if (!stored || !localEdits) {
    return incoming
  }

  return {
    ...incoming,
    ...(localEdits.tag ? { tag: stored.tag } : {}),
    ...(localEdits.comment ? { comment: stored.comment } : {}),
    localEdits
  }
}

// Writes imported or synced tag rows. Must run inside a transaction that
// covers tagEntries and deletedTagIds. Rows the user deleted stay deleted,
// and rows the user edited keep their local label and note.
export async function writeIncomingTagEntries(entries: TagEntryRow[]) {
  const deletedIds = await getDeletedTagIdSet()
  const liveEntries = filterTombstonedTagEntries(entries, deletedIds)
  const storedRows = await db.tagEntries.bulkGet(
    liveEntries.map((entry) => entry.id)
  )
  const editedDayNotes = await getEditedDayNotes(
    liveEntries.filter((_, index) => !storedRows[index]).map((entry) => entry.date)
  )

  await db.tagEntries.bulkPut(
    liveEntries.map((entry, index) => {
      const stored = storedRows[index]

      if (stored) {
        return mergeIncomingTagEntry(stored, entry)
      }

      // The note belongs to the whole day: a new row joining a day whose
      // note the user edited (or cleared) takes that note, not the source's.
      return editedDayNotes.has(entry.date)
        ? {
            ...entry,
            comment: editedDayNotes.get(entry.date) ?? null,
            localEdits: { comment: true }
          }
        : entry
    })
  )
}

// The current note of each given day whose note the user edited locally.
async function getEditedDayNotes(dates: string[]) {
  const notes = new Map<string, string | null>()

  for (const [date, state] of await getDayNoteStates(dates)) {
    if (state.edited) {
      notes.set(date, state.note)
    }
  }

  return notes
}

// The current note of each given day and whether the user edited it. Active
// entries are authoritative; a day whose entries were all deleted falls back
// to its tombstone snapshots, which note edits also update, so a cleared or
// edited note survives deleting the day's last tag. Days with neither are
// absent from the map. Must run inside a transaction covering tagEntries
// and deletedTagIds when called from one.
export async function getDayNoteStates(dates: string[]) {
  const states = new Map<string, { note: string | null; edited: boolean }>()
  const wanted = new Set(dates)

  if (wanted.size === 0) {
    return states
  }

  const dayEntries = await db.tagEntries
    .where("date")
    .anyOf(Array.from(wanted))
    .toArray()

  for (const date of wanted) {
    const entries = dayEntries.filter((entry) => entry.date === date)

    if (entries.length > 0) {
      states.set(date, {
        note: getDayNote(entries),
        edited: entries.some((entry) => entry.localEdits?.comment)
      })
    }
  }

  const missing = Array.from(wanted).filter((date) => !states.has(date))

  if (missing.length > 0) {
    const missingSet = new Set(missing)
    const snapshots = (await db.deletedTagIds.toArray())
      .map((row) => row.entry)
      .filter(
        (entry): entry is TagEntryRow =>
          entry !== undefined &&
          missingSet.has(entry.date) &&
          entry.localEdits?.comment === true
      )

    for (const date of missing) {
      const edited = snapshots.filter((entry) => entry.date === date)

      if (edited.length > 0) {
        states.set(date, { note: getDayNote(edited), edited: true })
      }
    }
  }

  return states
}

export function resolveUserTagLabel(input: string, existingTags: string[]) {
  const trimmed = input.replace(/\s+/g, " ").trim()

  if (!trimmed) {
    return null
  }

  const existingMatch = existingTags.find(
    (tag) => tag.toLowerCase() === trimmed.toLowerCase()
  )

  if (existingMatch) {
    return existingMatch
  }

  return normalizeTagLabel(trimmed.toLowerCase())
}

export async function addUserTagEntry(input: {
  date: string
  tag: string
  comment: string | null
}) {
  let entry: TagEntryRow = {
    id: `user-${crypto.randomUUID()}`,
    date: input.date,
    tag: input.tag,
    comment: input.comment || null,
    source: "user",
    sourceUpdatedAt: null,
    syncedAt: new Date().toISOString()
  }

  await db.transaction("rw", db.tagEntries, db.deletedTagIds, async () => {
    const state = (await getDayNoteStates([input.date])).get(input.date)
    if (state) entry = withDayNote(entry, state)
    await db.tagEntries.put(entry)
  })

  return entry
}

// Extra same-day instances of a tag, keeping the first entry of each tag per
// day. Used by the opt-in duplicate cleanup in Settings; some users log the
// same tag several times a day on purpose, so this must never run
// automatically.
export function findDuplicateTagEntryIds(entries: TagEntryRow[]) {
  const seenKeys = new Set<string>()
  const duplicateIds: string[] = []

  for (const entry of entries) {
    const key = `${entry.date}|${entry.tag.toLocaleLowerCase()}`

    if (seenKeys.has(key)) {
      duplicateIds.push(entry.id)
    } else {
      seenKeys.add(key)
    }
  }

  return duplicateIds
}

// Renames every entry carrying a label, including deletion tombstone
// snapshots so crossed-out tags follow the rename. The Settings UI blocks
// renaming onto another tag's name, so this never has to merge two tags.
export async function renameTag(fromLabel: string, toLabel: string) {
  const fromKey = fromLabel.toLocaleLowerCase()
  let renamedCount = 0

  await db.transaction("rw", db.tagEntries, db.deletedTagIds, async () => {
    await db.tagEntries.toCollection().modify((entry) => {
      if (entry.tag.toLocaleLowerCase() === fromKey) {
        entry.tag = toLabel
        entry.localEdits = { ...entry.localEdits, tag: true }
        renamedCount += 1
      }
    })

    await db.deletedTagIds.toCollection().modify((row) => {
      if (row.entry && row.entry.tag.toLocaleLowerCase() === fromKey) {
        row.entry.tag = toLabel
        row.entry.localEdits = { ...row.entry.localEdits, tag: true }
      }
    })
  })

  return { renamedCount }
}

// Oura keeps the app's single per-day note on the enhanced tag rows of that
// day (there is no separate day-note store), so the day note is written to
// every tag entry of the day, matching what an Oura-native export looks like.
// Deleted entries of the day get the new note too, so restoring one later
// (a crossed-out chip or the duplicate cleanup undo) cannot roll the day's
// note back to what it was at deletion time.
export async function updateDayComment(date: string, comment: string | null) {
  await db.transaction("rw", db.tagEntries, db.deletedTagIds, async () => {
    await db.tagEntries
      .where("date")
      .equals(date)
      .modify((entry) => {
        entry.comment = comment
        entry.localEdits = { ...entry.localEdits, comment: true }
      })
    await db.deletedTagIds
      .filter((row) => row.entry?.date === date)
      .modify((row) => {
        if (row.entry) {
          row.entry.comment = comment
          row.entry.localEdits = { ...row.entry.localEdits, comment: true }
        }
      })
  })
}

export async function deleteTagEntries(ids: string[]) {
  const tombstones: DeletedTagIdRow[] = []
  const sessionRows: DeletedTagIdRow[] = []

  await db.transaction("rw", db.tagEntries, db.deletedTagIds, async () => {
    const deletedAt = new Date().toISOString()

    for (const id of ids) {
      const entry = await db.tagEntries.get(id)

      await db.tagEntries.delete(id)

      if (!entry) {
        continue
      }

      // Every deletion gets a session row so the UI can show a crossed-out
      // chip until the dashboard closes, whatever the tag's source.
      sessionRows.push({ id, deletedAt, entry })

      // Tombstones are backend-only; nothing displays them. They keep a
      // re-import, resync, or older backup restore from resurrecting the
      // entry, and their snapshot lets the duplicate cleanup undo restore
      // it exactly, after a reload too. User-created entries need both as
      // much as Oura ones: a backup restore would otherwise bring them back.
      const tombstone = { id, deletedAt, entry }

      await db.deletedTagIds.put(tombstone)
      tombstones.push(tombstone)
    }
  })

  return { deletedIds: ids, tombstones, sessionRows }
}

// Takes the session rows (the crossed-out chip's group) rather than ids, so
// the chip can be cleared even for rows whose tombstone is already gone.
export async function restoreTagEntries(rows: DeletedTagIdRow[]) {
  const restoredEntries: TagEntryRow[] = []
  const removedTombstoneIds: string[] = []

  await db.transaction("rw", db.tagEntries, db.deletedTagIds, async () => {
    for (const row of rows) {
      // Prefer the stored snapshot: renames and note edits since the
      // deletion updated it (with their localEdits flags), while the
      // in-memory session row can be older.
      const entry = (await db.deletedTagIds.get(row.id))?.entry ?? row.entry

      if (!entry) {
        await db.deletedTagIds.delete(row.id)
        removedTombstoneIds.push(row.id)
        continue
      }

      // If the same tag is already active on the day, re-adding would
      // duplicate it. This also collapses a restored group of identical tags
      // into a single active entry. A skipped entry keeps its tombstone, so
      // the next re-import or sync cannot bring it back and undo the
      // collapse.
      const dayEntries = await db.tagEntries
        .where("date")
        .equals(entry.date)
        .toArray()
      const hasDuplicate = dayEntries.some(
        (dayEntry) => dayEntry.tag.toLowerCase() === entry.tag.toLowerCase()
      )

      if (hasDuplicate) {
        continue
      }

      const restoredEntry = adoptDayNote(entry, dayEntries)

      await db.deletedTagIds.delete(row.id)
      await db.tagEntries.put(restoredEntry)
      removedTombstoneIds.push(row.id)
      restoredEntries.push(restoredEntry)
    }
  })

  return { removedTombstoneIds, restoredEntries }
}

// The note shown for a day: the first non-empty comment in stored order.
function getDayNote(dayEntries: TagEntryRow[]) {
  return dayEntries.find((entry) => entry.comment)?.comment ?? null
}

// The day has one note, shared by its active entries. A snapshot taken
// before a later note change (a local edit or a newer source note) must not
// bring the old note back. With no active entries the snapshot keeps its
// own note.
function adoptDayNote(entry: TagEntryRow, dayEntries: TagEntryRow[]) {
  if (dayEntries.length === 0) {
    return entry
  }

  return withDayNote(entry, {
    note: getDayNote(dayEntries),
    edited: dayEntries.some((dayEntry) => dayEntry.localEdits?.comment)
  })
}

// Gives an entry joining a day that day's note state. A note adopted from an
// edited day is marked as a local edit, so a re-import cannot bring the
// source note back. A day with no note that the user never cleared has
// nothing to adopt: the entry's own note was (or becomes) the day's note,
// as it is for a user-created tag that brought its own note.
export function withDayNote(
  entry: TagEntryRow,
  state: { note: string | null; edited: boolean }
): TagEntryRow {
  if (state.note === null && !state.edited) {
    return entry
  }

  const { localEdits: previousEdits, ...rest } = entry
  const { comment: _comment, ...otherEdits } = previousEdits ?? {}
  const localEdits = state.edited
    ? { ...otherEdits, comment: true as const }
    : otherEdits

  return {
    ...rest,
    comment: state.note,
    ...(Object.keys(localEdits).length > 0 ? { localEdits } : {})
  }
}

// Restores rows exactly as they were, even when the same tag is already
// active on that day, except for the note, which follows the day's current
// note like any restore. Used by the duplicate cleanup undo, where every
// restored row is by definition a duplicate of a surviving entry.
export async function restoreTagEntriesExact(ids: string[]) {
  const restoredEntries: TagEntryRow[] = []

  await db.transaction("rw", db.tagEntries, db.deletedTagIds, async () => {
    for (const id of ids) {
      const tombstone = await db.deletedTagIds.get(id)

      await db.deletedTagIds.delete(id)

      const snapshot = tombstone?.entry

      if (snapshot) {
        // Every other field comes back exactly; the note follows the day.
        const entry = adoptDayNote(
          snapshot,
          await db.tagEntries.where("date").equals(snapshot.date).toArray()
        )

        await db.tagEntries.put(entry)
        restoredEntries.push(entry)
      }
    }
  })

  return { removedTombstoneIds: ids, restoredEntries }
}
