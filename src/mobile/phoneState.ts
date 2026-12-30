// What the phone app stores, and every change to it. Pure functions: each
// one returns a new state, so a change that cannot be saved is just dropped.
import {
  createTransferCode,
  newPhoneTagId,
  parsePhoneTags,
  readTransferCode,
  type PhoneTags
} from "../lib/tags/phoneTransfer"
import { getTagIdentityKey, isSameTag } from "../lib/tags/identity"

export interface PhoneState extends PhoneTags {
  version: 1
  // Protects the files this phone makes. Stays the same between files, so
  // the user can keep it with their passwords.
  code: string
}

export const createPhoneState = (): PhoneState => ({
  version: 1,
  code: createTransferCode(),
  tags: [],
  removed: [],
  notes: []
})

// Throws on anything unexpected, so the app never saves over data it could
// not read.
export function readPhoneState(text: string): PhoneState {
  const value = JSON.parse(text) as Record<string, unknown>
  const tags = parsePhoneTags(value)
  const code = typeof value.code === "string" ? readTransferCode(value.code) : null

  if (value.version !== 1 || !tags || !code) {
    throw new Error("The stored tags could not be read.")
  }

  return { version: 1, code, ...tags }
}

export const getDayTags = (state: PhoneTags, date: string) =>
  state.tags.filter((tag) => tag.date === date)

export const getDayNote = (state: PhoneTags, date: string) =>
  state.notes.find((note) => note.date === date)?.note ?? ""

export function addTag(state: PhoneState, date: string, tag: string): PhoneState {
  if (getDayTags(state, date).some((row) => isSameTag(row.tag, tag))) {
    return state
  }

  const createdAt = new Date().toISOString()

  return {
    ...state,
    tags: [...state.tags, { id: newPhoneTagId(), date, tag, createdAt }]
  }
}

export function removeTag(state: PhoneState, id: string): PhoneState {
  return {
    ...state,
    tags: state.tags.filter((tag) => tag.id !== id),
    removed: [...state.removed, { id, removedAt: new Date().toISOString() }]
  }
}

export function setNote(state: PhoneState, date: string, text: string): PhoneState {
  const note = text.trim()

  if (note === getDayNote(state, date)) {
    return state
  }

  // Always later than the note it replaces, even if the clock was set back.
  const previous = state.notes.find((row) => row.date === date)
  const updatedAt = new Date(
    Math.max(Date.now(), previous ? Date.parse(previous.updatedAt) + 1 : 0)
  ).toISOString()

  return {
    ...state,
    notes: [
      ...state.notes.filter((row) => row.date !== date),
      { date, note, updatedAt }
    ]
  }
}

// Notes travel on their day's tags, so these cannot reach the computer yet.
export function countNotesWithoutTags(state: PhoneTags) {
  const taggedDates = new Set(state.tags.map((tag) => tag.date))

  return state.notes.filter((row) => row.note && !taggedDates.has(row.date)).length
}

// Known names, most used first, then Oura's own tags in their usual order.
export function rankTagNames(state: PhoneTags, builtIn: readonly string[]) {
  const names = new Map<string, { name: string; count: number }>()

  for (const { tag } of state.tags) {
    const key = getTagIdentityKey(tag)
    const known = names.get(key)

    if (known) {
      known.count += 1
    } else {
      names.set(key, { name: tag, count: 1 })
    }
  }

  const used = [...names.values()]
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name))
    .map(({ name }) => name)

  return [
    ...used,
    ...builtIn.filter((name) => !names.has(getTagIdentityKey(name)))
  ]
}

// Brings a saved file back, for a new phone or after a reinstall. Removals
// from either side win, and the newer note of each day stays. The file's code
// is kept, because it is the one the user has.
export function restoreTags(
  state: PhoneState,
  file: PhoneTags,
  code: string
): PhoneState {
  const unique = <T, K>(rows: T[], key: (row: T) => K) => [
    ...new Map(rows.map((row) => [key(row), row])).values()
  ]
  const alreadyRemoved = new Set(
    [...file.removed, ...state.removed].map((row) => row.id)
  )
  // The same tag on the same day stays once. The file's row is kept, because
  // the computer may already have it, unless it was removed since.
  const isInFile = new Set(file.tags.map((tag) => tag.id))
  const doubled = state.tags.filter(
    (tag) =>
      !isInFile.has(tag.id) &&
      getDayTags(file, tag.date).some(
        (other) => !alreadyRemoved.has(other.id) && isSameTag(other.tag, tag.tag)
      )
  )
  const removedAt = new Date().toISOString()
  const removed = unique(
    [
      ...doubled.map(({ id }) => ({ id, removedAt })),
      ...file.removed,
      ...state.removed
    ],
    (row) => row.id
  )
  const removedIds = new Set(removed.map((row) => row.id))
  const notes = [...file.notes, ...state.notes].sort((left, right) =>
    left.updatedAt.localeCompare(right.updatedAt)
  )

  return {
    version: 1,
    code: readTransferCode(code) ?? state.code,
    tags: unique([...file.tags, ...state.tags], (tag) => tag.id).filter(
      (tag) => !removedIds.has(tag.id)
    ),
    removed,
    notes: unique(notes, (row) => row.date)
  }
}
