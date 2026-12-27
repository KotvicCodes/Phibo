import { afterEach, describe, expect, it, vi } from "vitest"
import {
  addTag, countNotesWithoutTags, createPhoneState, getDayNote, getDayTags,
  rankTagNames, readPhoneState, removeTag, restoreTags, setNote
} from "./phoneState"

const day = "2026-01-02"
const names = (state: ReturnType<typeof createPhoneState>, date = day) =>
  getDayTags(state, date).map((row) => row.tag)

afterEach(() => vi.useRealTimers())

describe("phone state", () => {
  it("adds a tag once per day, in any case, without changing the old state", () => {
    const empty = createPhoneState()
    const one = addTag(empty, day, "Wine")

    expect(addTag(one, day, "wine")).toBe(one)
    expect(names(addTag(one, "2026-01-03", "Wine"), "2026-01-03")).toEqual(["Wine"])
    expect(empty.tags).toEqual([])
  })

  it("gives a tag that comes back a new id and remembers the old removal", () => {
    const one = addTag(createPhoneState(), day, "wine")
    const again = addTag(removeTag(one, one.tags[0].id), day, "wine")

    expect(again.removed.map((row) => row.id)).toEqual([one.tags[0].id])
    expect(again.tags[0].id).not.toBe(one.tags[0].id)
  })

  it("keeps one trimmed note per day, and remembers when it was cleared", () => {
    const written = setNote(createPhoneState(), day, " two\nlines ")

    expect(getDayNote(written, day)).toBe("two\nlines")
    expect(setNote(written, day, "two\nlines")).toBe(written)
    expect(setNote(written, day, " ").notes).toMatchObject([{ date: day, note: "" }])
    expect(setNote(createPhoneState(), day, "").notes).toEqual([])
  })

  it("counts notes that have no tag to travel with", () => {
    const state = setNote(createPhoneState(), day, "alone")

    expect(countNotesWithoutTags(state)).toBe(1)
    expect(countNotesWithoutTags(addTag(state, day, "wine"))).toBe(0)
    expect(countNotesWithoutTags(setNote(state, day, ""))).toBe(0)
  })

  it("lists the most used tags first, then the built-in ones not used yet", () => {
    let state = addTag(createPhoneState(), day, "Stress")
    state = addTag(state, day, "sauna")
    state = addTag(state, "2026-01-03", "Sauna")

    expect(rankTagNames(state, ["alcohol", "stress"])).toEqual(["sauna", "Stress", "alcohol"])
  })

  it("survives storage and refuses anything it cannot trust", () => {
    const state = setNote(addTag(createPhoneState(), day, "wine"), day, "note")

    expect(readPhoneState(JSON.stringify(state))).toEqual(state)
    for (const bad of ["", "{}", JSON.stringify({ ...state, code: "x" }), JSON.stringify({ ...state, version: 2 })]) {
      expect(() => readPhoneState(bad)).toThrow()
    }
  })

  it("restores a file into tags made since, keeping removals and newer notes", () => {
    const old = setNote(addTag(addTag(createPhoneState(), day, "wine"), day, "sauna"), day, "old")
    const later = removeTag(old, old.tags[0].id)
    const fresh = addTag(createPhoneState(), day, "walk")
    const newerNote = {
      ...fresh, notes: [{ date: day, note: "new", updatedAt: "2099-01-01T00:00:00.000Z" }]
    }
    const restored = restoreTags(newerNote, later, old.code)

    expect(names(restored).sort()).toEqual(["sauna", "walk"])
    expect(getDayNote(restored, day)).toBe("new")
    expect(restored.code).toBe(old.code)
    expect(restoreTags(restored, old, old.code).tags.map((row) => row.tag)).not.toContain("wine")
  })

  it("takes the file's note when that one is newer", () => {
    const local = setNote(createPhoneState(), day, "local")
    const file = { ...local, notes: [{ date: day, note: "file", updatedAt: "2099-01-01T00:00:00.000Z" }] }

    expect(getDayNote(restoreTags(local, file, local.code), day)).toBe("file")
  })

  it("keeps the latest edit newest when the clock was set back", () => {
    vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z") })
    const first = setNote(createPhoneState(), day, "first")
    vi.setSystemTime(new Date("2026-01-02T00:00:00Z"))
    const second = setNote(first, day, "corrected")

    expect(second.notes[0].updatedAt > first.notes[0].updatedAt).toBe(true)
    expect(getDayNote(restoreTags(second, first, first.code), day)).toBe("corrected")
  })

  it("restores the same tag on the same day once, as the row in the file", () => {
    const file = addTag(createPhoneState(), day, "wine")
    const local = addTag(createPhoneState(), day, "Wine")
    const restored = restoreTags(local, file, file.code)

    expect(restored.tags).toEqual(file.tags)
    // So a computer that already has the other row drops it.
    expect(restored.removed.map((row) => row.id)).toEqual([local.tags[0].id])
  })

  it("keeps a tag that was removed and added again since the file was saved", () => {
    const file = addTag(createPhoneState(), day, "wine")
    const again = addTag(removeTag(file, file.tags[0].id), day, "wine")
    const restored = restoreTags(again, file, file.code)

    expect(restored.tags).toEqual(again.tags)
    expect(restored.removed.map((row) => row.id)).toEqual([file.tags[0].id])
  })
})
