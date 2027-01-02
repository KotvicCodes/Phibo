import { compareTimes } from "../calendarDate"
import { db, type PhiboTables } from "../db"
import type { DeletedTagIdRow, TagEntryRow } from "../db/types"
import { getCustomTagId, isUnnamedCustomTag } from "../oura/normalizer"
import { getTagIdentityKey, isSameTag } from "./identity"

type TagTables = Pick<PhiboTables, "deletedTagIds" | "tagEntries">

const tagTableNames = ["tagEntries", "deletedTagIds"] as const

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
// label or an edited note stays, while fields the user never touched take the
// source's latest values. A row older than the stored one changes nothing.
export function mergeIncomingTagEntry(
  stored: TagEntryRow | undefined,
  incoming: TagEntryRow
): TagEntryRow {
  if (!stored) {
    return incoming
  }

  const { localEdits, restoredAt } = stored
  const isOlder = compareTimes(incoming.sourceUpdatedAt, stored.sourceUpdatedAt) < 0
  // Null for a row renamed before the source's name was kept.
  const storedSource = stored.sourceTag ?? (localEdits?.tag ? null : stored.tag)
  // An export without the custom tag's name has only a placeholder for it.
  const keepSource =
    storedSource !== null &&
    !isUnnamedCustomTag(storedSource) &&
    (isOlder || isUnnamedCustomTag(incoming.tag))
  const sourceTag = keepSource ? storedSource : incoming.tag
  const tag = localEdits?.tag ? stored.tag : sourceTag
  const { sourceTag: _sourceTag, ...base } = isOlder ? stored : incoming

  return {
    ...base,
    tag,
    comment: localEdits?.comment ? stored.comment : base.comment,
    ...(localEdits ? { localEdits } : {}),
    ...(restoredAt ? { restoredAt } : {}),
    ...(sourceTag !== tag ? { sourceTag } : {})
  }
}

// Writes imported or synced tag rows within the caller's transaction, which
// covers tagEntries and deletedTagIds. Rows the user deleted stay deleted,
// and rows the user edited keep their local label and note.
export async function writeIncomingTagEntries(
  tx: TagTables,
  entries: TagEntryRow[]
) {
  const storedRows = await tx.tagEntries.toArray()
  const tombstones = await tx.deletedTagIds.toArray()
  const incomingById = new Map<string, TagEntryRow>()

  // Two exports selected together can both hold a row.
  for (const entry of entries) {
    incomingById.set(entry.id, mergeIncomingTagEntry(incomingById.get(entry.id), entry))
  }

  // A deleted row's snapshot follows the source too, so restoring it later
  // does not bring back an outdated note.
  await tx.deletedTagIds.bulkPut(
    tombstones.flatMap((row) => {
      const incoming = incomingById.get(row.id)

      return row.entry && incoming
        ? [{ ...row, entry: mergeIncomingTagEntry(row.entry, incoming) }]
        : []
    })
  )

  const deletedIds = new Set(tombstones.map((row) => row.id))
  const storedById = new Map(storedRows.map((row) => [row.id, row]))
  const liveEntries = filterTombstonedTagEntries([...incomingById.values()], deletedIds)
  const updatedRows = liveEntries.flatMap((entry) => {
    const stored = storedById.get(entry.id)

    return stored ? [mergeIncomingTagEntry(stored, entry)] : []
  })

  updatedRows.forEach((row) => storedById.set(row.id, row))

  const snapshots = tombstones.flatMap((row) => row.entry ?? [])
  const knownRows = [...snapshots, ...storedById.values()]
  const names = getCustomTagNames(knownRows)
  const renames = getTagRenames(knownRows)
  const newEntries = liveEntries.filter((entry) => !storedById.has(entry.id))
  const noteEdits = getNoteEdits([...storedRows, ...snapshots], incomingById)

  // Written first, so the day notes below include the notes that arrive now.
  await tx.tagEntries.bulkPut(updatedRows)

  const dayNotes = await getDayNoteStates(tx, newEntries.map((entry) => entry.date))

  await tx.tagEntries.bulkPut(
    newEntries.map((entry) => {
      const name = names.get(getCustomTagId(entry.id) ?? "")
      const named = name && isUnnamedCustomTag(entry.tag) ? { ...entry, tag: name } : entry

      return withKnownNote(withKnownRename(named, renames), noteEdits, dayNotes)
    })
  )
}

// Names of custom tags by id, for rows from an export that lacks them.
function getCustomTagNames(rows: TagEntryRow[]) {
  const names = new Map<string, string>()

  for (const row of rows) {
    const id = getCustomTagId(row.id)
    const name = row.sourceTag ?? (row.localEdits?.tag ? null : row.tag)

    if (id && name && !isUnnamedCustomTag(name)) {
      names.set(id, name)
    }
  }

  return names
}

// The user's names by the source's name, read from the renamed rows
// themselves, so they follow every rename, deletion, and backup.
export function getTagRenames(rows: TagEntryRow[]) {
  return new Map(
    rows.flatMap((row) =>
      row.sourceTag ? [[getTagIdentityKey(row.sourceTag), row.tag] as const] : []
    )
  )
}

export function withKnownRename(entry: TagEntryRow, renames: Map<string, string>) {
  const tag = entry.localEdits?.tag ? undefined : renames.get(getTagIdentityKey(entry.tag))

  return tag === undefined || tag === entry.tag ? entry : withRenamedTag(entry, tag)
}

export interface NoteEdits {
  // The user's version of each source note they edited, per day.
  notes: Map<string, string | null>
  // Days where the source text of an edited note is known.
  dates: Set<string>
}

// Compares the rows the user edited with their source versions. Oura repeats
// a note on several tags of a day, so an edit also covers its other copies.
export function getNoteEdits(
  editedRows: TagEntryRow[],
  sourceById: Map<string, TagEntryRow>
): NoteEdits {
  const edits: NoteEdits = { notes: new Map(), dates: new Set() }

  for (const row of editedRows) {
    const source = sourceById.get(row.id)

    if (source && row.localEdits?.comment) {
      edits.notes.set(getNoteKey(source), row.comment)
      edits.dates.add(source.date)
    }
  }

  return edits
}

function getNoteKey(entry: TagEntryRow) {
  return `${entry.date}|${entry.comment ?? ""}`
}

// The note of a row joining a day: the user's version of the same note, or
// for a row without a note the one the user wrote for the whole day. A note
// of its own stays, except on a day whose note the user cleared, when nothing
// tells whether this is that note.
export function withKnownNote(
  entry: TagEntryRow,
  noteEdits: NoteEdits,
  dayNotes: Map<string, DayNoteState>
) {
  const edited = noteEdits.notes.get(getNoteKey(entry))

  if (edited !== undefined) {
    return withEditedNote(entry, edited)
  }

  const dayNote = dayNotes.get(entry.date)

  if (!dayNote?.edited) {
    return entry
  }

  const takesDayNote = entry.comment
    ? dayNote.note === null && !noteEdits.dates.has(entry.date)
    : !entry.localEdits?.comment

  return takesDayNote ? withDayNote(entry, dayNote) : entry
}

export interface DayNoteState {
  // The day's note, or null when it has none or its tags hold several.
  note: string | null
  // True when the user edited or cleared a note of the day.
  edited: boolean
  // False when tags of the day hold different notes. Each note then belongs
  // to its own tag and nothing else may take it over.
  shared: boolean
}

export function toDayNoteState(rows: TagEntryRow[]): DayNoteState {
  // A cleared note counts too: the note left on another tag is not the day's.
  const notes = new Set(
    rows.flatMap((row) => row.comment || (row.localEdits?.comment ? "" : []))
  )
  const shared = notes.size <= 1

  return {
    note: shared ? ([...notes][0] || null) : null,
    edited: rows.some((row) => row.localEdits?.comment),
    shared
  }
}

// The current note of each given day and whether the user edited it. Active
// entries are authoritative; a day whose entries were all deleted falls back
// to its tombstone snapshots, which note edits also update, so a cleared or
// edited note survives deleting the day's last tag. Days with neither are
// absent from the map. Reads through the caller's transaction (or `db`).
export async function getDayNoteStates(tx: TagTables, dates: string[]) {
  const states = new Map<string, DayNoteState>()
  const wanted = new Set(dates)

  if (wanted.size === 0) {
    return states
  }

  const addStates = (rows: TagEntryRow[]) => {
    for (const date of wanted) {
      const dayRows = states.has(date) ? [] : rows.filter((row) => row.date === date)

      if (dayRows.length > 0) {
        states.set(date, toDayNoteState(dayRows))
      }
    }
  }

  addStates(
    (
      await Promise.all(
        Array.from(wanted, (date) => tx.tagEntries.getAllByIndex("date", date))
      )
    ).flat()
  )

  if (states.size < wanted.size) {
    addStates(
      (await tx.deletedTagIds.toArray()).flatMap((row) =>
        row.entry?.localEdits?.comment ? row.entry : []
      )
    )
  }

  return states
}

// Marks the ids of tags typed in the dashboard, apart from Oura's and the phone's.
export const userTagIdPrefix = "user-"

export async function addUserTagEntry(input: {
  date: string
  tag: string
  comment: string | null
}) {
  let entry: TagEntryRow = {
    id: `${userTagIdPrefix}${crypto.randomUUID()}`,
    date: input.date,
    tag: input.tag,
    comment: input.comment || null,
    source: "user",
    sourceUpdatedAt: null,
    syncedAt: new Date().toISOString()
  }

  await db.transaction("rw", ["tagEntries", "deletedTagIds"], async (tx) => {
    const state = (await getDayNoteStates(tx, [input.date])).get(input.date)
    if (state) entry = withDayNote(entry, state)
    await tx.tagEntries.put(entry)
  })

  return entry
}

// Extra same-day instances of a tag that hold nothing another copy lacks:
// a copy with its own note or a longer range stays. Used by the opt-in
// duplicate cleanup in Settings; some users log the same tag several times a
// day on purpose, so this must never run automatically.
export function findDuplicateTagEntryIds(entries: TagEntryRow[]) {
  const groups = new Map<string, TagEntryRow[]>()

  for (const entry of entries) {
    const key = `${entry.date}|${getTagIdentityKey(entry.tag)}`

    groups.set(key, [...(groups.get(key) ?? []), entry])
  }

  return Array.from(groups.values()).flatMap((group) =>
    group
      .filter((entry, index) =>
        group.some(
          (other, otherIndex) =>
            otherIndex !== index &&
            isCoveredBy(entry, other) &&
            // Of equal copies, the first one stays.
            (otherIndex < index || !isCoveredBy(other, entry))
        )
      )
      .map((entry) => entry.id)
  )
}

function isCoveredBy(entry: TagEntryRow, other: TagEntryRow) {
  return (
    entry.date === other.date &&
    isSameTag(entry.tag, other.tag) &&
    (!entry.comment || entry.comment === other.comment) &&
    (entry.endDate ?? entry.date) <= (other.endDate ?? other.date)
  )
}

// Renames every entry carrying a label, including deletion tombstone
// snapshots so crossed-out tags follow the rename. A name another tag uses
// merges the two; the Settings UI asks before doing that.
export async function renameTag(fromLabel: string, toLabel: string) {
  const fromKey = fromLabel.toLocaleLowerCase()

  return db.transaction("rw", tagTableNames, async (tx) => {
    const renamedEntries = (await tx.tagEntries.toArray())
      .filter((entry) => entry.tag.toLocaleLowerCase() === fromKey)
      .map((entry) => withRenamedTag(entry, toLabel))
    const renamedTombstones = (await tx.deletedTagIds.toArray()).flatMap(
      (row) =>
        row.entry && row.entry.tag.toLocaleLowerCase() === fromKey
          ? [{ ...row, entry: withRenamedTag(row.entry, toLabel) }]
          : []
    )

    await tx.tagEntries.bulkPut(renamedEntries)
    await tx.deletedTagIds.bulkPut(renamedTombstones)

    return { entries: renamedEntries, tombstones: renamedTombstones }
  })
}

// Remembers the source's name. Renaming back to it ends the mapping but
// stays the user's choice, so an older backup cannot rename the tag again.
function withRenamedTag(entry: TagEntryRow, tag: string): TagEntryRow {
  const { sourceTag = entry.localEdits?.tag ? undefined : entry.tag, ...rest } = entry

  return {
    ...rest,
    tag,
    localEdits: { ...entry.localEdits, tag: true },
    ...(sourceTag && sourceTag !== tag ? { sourceTag } : {})
  }
}

function withEditedNote(
  entry: TagEntryRow,
  comment: string | null
): TagEntryRow {
  return { ...entry, comment, localEdits: { ...entry.localEdits, comment: true } }
}

// Oura keeps a note on each tag and repeats it when the note was written for
// several tags of a day. Editing it changes every copy of that note and
// leaves other notes of the day alone. Deleted entries that hold the note get
// the new text too, so restoring one later (a crossed-out chip or the
// duplicate cleanup undo) cannot bring the old text back. `previous` is the
// note being edited, by default the first one of the day.
export async function updateDayComment(
  date: string,
  comment: string | null,
  previous?: string | null
) {
  return db.transaction("rw", tagTableNames, async (tx) => {
    const dayEntries = (
      await tx.tagEntries.getAllByIndex("date", IDBKeyRange.upperBound(date))
    ).filter((entry) => isEntryOnDay(entry, date))
    const edited = previous === undefined ? getFirstNote(dayEntries) : previous || null
    const editNote = (entry: TagEntryRow) =>
      isEntryOnDay(entry, date) && (entry.comment || null) === edited
        ? [withEditedNote(entry, comment)]
        : []
    const entries = dayEntries.flatMap(editNote)
    const tombstones = (await tx.deletedTagIds.toArray()).flatMap((row) =>
      row.entry ? editNote(row.entry).map((entry) => ({ ...row, entry })) : []
    )

    await tx.tagEntries.bulkPut(entries)
    await tx.deletedTagIds.bulkPut(tombstones)

    return { entries, tombstones }
  })
}

// True for the tag's own day and, for a tag that lasts longer, every day up
// to its last one.
export function isEntryOnDay(entry: TagEntryRow, date: string) {
  return entry.date <= date && date <= (entry.endDate ?? entry.date)
}

function getFirstNote(entries: TagEntryRow[]) {
  return entries.find((entry) => entry.comment)?.comment ?? null
}

// Removes the confirmed duplicates that still are ones: a copy stays when
// the entry that made it redundant is gone, for example deleted in another
// tab while the backup was being saved.
export async function deleteDuplicateTagEntries(ids: string[]) {
  return deleteTagEntries(ids, true)
}

export async function deleteTagEntries(ids: string[], onlyDuplicates = false) {
  const tombstones: DeletedTagIdRow[] = []
  const sessionRows: DeletedTagIdRow[] = []

  await db.transaction("rw", tagTableNames, async (tx) => {
    const deletedAt = new Date().toISOString()

    for (const id of ids) {
      const entry = await tx.tagEntries.get(id)

      if (!entry) {
        continue
      }

      if (onlyDuplicates) {
        const dayEntries = await tx.tagEntries.getAllByIndex("date", entry.date)

        if (!dayEntries.some((other) => other.id !== id && isCoveredBy(entry, other))) {
          continue
        }
      }

      await tx.tagEntries.delete(id)

      // Every deletion gets a session row so the UI can show a crossed-out
      // chip until the dashboard closes, whatever the tag's source.
      sessionRows.push({ id, deletedAt, entry })

      // Tombstones are backend-only; nothing displays them. They keep a
      // re-import, resync, or older backup restore from resurrecting the
      // entry, and their snapshot lets the duplicate cleanup undo restore
      // it exactly, after a reload too. User-created entries need both as
      // much as Oura ones: a backup restore would otherwise bring them back.
      const tombstone = { id, deletedAt, entry }

      await tx.deletedTagIds.put(tombstone)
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

  await db.transaction("rw", tagTableNames, async (tx) => {
    for (const row of rows) {
      const tombstone = await tx.deletedTagIds.get(row.id)
      // Prefer the stored snapshot: renames and note edits since the
      // deletion updated it (with their localEdits flags), while the
      // in-memory session row can be older. A missing tombstone means the
      // row was already restored or the local data was wiped (possibly in
      // another tab), so the stale chip is cleared without writing.
      const entry = tombstone ? (tombstone.entry ?? row.entry) : undefined

      if (!entry) {
        if (tombstone) await tx.deletedTagIds.delete(row.id)
        removedTombstoneIds.push(row.id)
        continue
      }

      // If the same tag is already active on the day, re-adding would
      // duplicate it. This also collapses a restored group of identical tags
      // into a single active entry. A skipped entry keeps its tombstone, so
      // the next re-import or sync cannot bring it back and undo the
      // collapse.
      const dayEntries = await tx.tagEntries.getAllByIndex("date", entry.date)
      const hasDuplicate = dayEntries.some(
        (dayEntry) => dayEntry.tag.toLowerCase() === entry.tag.toLowerCase()
      )

      if (hasDuplicate) {
        continue
      }

      const restoredEntry = withRestoreTime(entry)

      await tx.deletedTagIds.delete(row.id)
      await tx.tagEntries.put(restoredEntry)
      removedTombstoneIds.push(row.id)
      restoredEntries.push(restoredEntry)
    }
  })

  return { removedTombstoneIds, restoredEntries }
}

// True when the user brought the row back after the given deletion.
export function wasRestoredAfter(entry: TagEntryRow | undefined, deletedAt: string) {
  return (
    entry?.restoredAt !== undefined && compareTimes(entry.restoredAt, deletedAt) >= 0
  )
}

function withRestoreTime(entry: TagEntryRow): TagEntryRow {
  return { ...entry, restoredAt: new Date().toISOString() }
}

// Gives an entry joining a day that day's note state. A note adopted from an
// edited day is marked as a local edit, so a re-import cannot bring the
// source note back. There is nothing to adopt on a day with no note that the
// user never cleared, or with several notes: the entry keeps its own.
export function withDayNote(
  entry: TagEntryRow,
  state: DayNoteState
): TagEntryRow {
  if (!state.shared || (state.note === null && !state.edited)) {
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
// active on that day. Used by the duplicate cleanup undo, where every
// restored row is by definition a duplicate of a surviving entry.
export async function restoreTagEntriesExact(ids: string[]) {
  const restoredEntries: TagEntryRow[] = []

  await db.transaction("rw", tagTableNames, async (tx) => {
    for (const id of ids) {
      const snapshot = (await tx.deletedTagIds.get(id))?.entry

      await tx.deletedTagIds.delete(id)

      if (snapshot) {
        const entry = withRestoreTime(snapshot)

        await tx.tagEntries.put(entry)
        restoredEntries.push(entry)
      }
    }
  })

  return { removedTombstoneIds: ids, restoredEntries }
}
