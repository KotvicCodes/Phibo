import { describe, expect, it } from "vitest"
import type { DeletedTagIdRow, TagEntryRow } from "../lib/db/types"
import {
  buildTagDays,
  getEffectiveTagEntries,
  reconcileSessionDeletedRows,
  reconcileTagFilter
} from "./tagDays"

function entry(id: string, tag: string, source?: "user"): TagEntryRow {
  return {
    id,
    date: "2026-11-20",
    tag,
    comment: null,
    sourceUpdatedAt: null,
    syncedAt: "2026-11-20T08:00:00Z",
    ...(source ? { source } : {})
  } as TagEntryRow
}

function row(tagEntry: TagEntryRow): DeletedTagIdRow {
  return { id: tagEntry.id, deletedAt: "2026-11-21T08:00:00Z", entry: tagEntry }
}

describe("refreshing session state after another tab's change", () => {
  it("gives a retained Oura chip the label another tab renamed it to", () => {
    const sessionRows = [row(entry("oura-1", "Tea"))]
    const tombstones = [row(entry("oura-1", "Coffee"))]

    const refreshed = reconcileSessionDeletedRows(sessionRows, [], tombstones)

    expect(refreshed.map((item) => item.entry?.tag)).toEqual(["Coffee"])
  })

  it("keeps user deletions, which have no tombstone, and drops restored or untombstoned ones", () => {
    const userRow = row(entry("user-1", "Tea", "user"))
    const restored = row(entry("user-2", "Nap", "user"))
    const goneOura = row(entry("oura-2", "Wine"))

    const refreshed = reconcileSessionDeletedRows(
      [userRow, restored, goneOura],
      [entry("user-2", "Nap", "user")],
      []
    )

    expect(refreshed).toEqual([userRow])
  })

  it("drops filter selections whose label no longer exists", () => {
    expect(
      reconcileTagFilter(
        ["Tea", "Run"],
        [entry("oura-1", "Coffee"), entry("oura-3", "Run")],
        []
      )
    ).toEqual(["Run"])
  })

  it("keeps a selection on a fully deleted label the filter still offers", () => {
    expect(
      reconcileTagFilter(["Wine"], [], [row(entry("oura-2", "Wine"))])
    ).toEqual(["Wine"])
  })
})

describe("tags lasting several days (#126)", () => {
  const vacation = { ...entry("v", "Vacation"), endDate: "2026-11-23" }

  it("count on every day of the range in both timing modes", () => {
    const dates = (mode: "morning" | "sameDay") =>
      getEffectiveTagEntries([vacation, entry("t", "Tea")], mode).map((row) => `${row.tag} ${row.date}`)

    expect(dates("morning")).toEqual([
      "Vacation 2026-11-20", "Vacation 2026-11-21", "Vacation 2026-11-22", "Vacation 2026-11-23",
      "Tea 2026-11-20"
    ])
    expect(dates("sameDay")).toEqual([
      "Vacation 2026-11-21", "Vacation 2026-11-22", "Vacation 2026-11-23", "Vacation 2026-11-24",
      "Tea 2026-11-21"
    ])
  })

  it("show on each day as the same stored tag, active or deleted", () => {
    const active = buildTagDays([vacation], [])
    expect(active.map((day) => day.date)).toEqual(["2026-11-23", "2026-11-22", "2026-11-21", "2026-11-20"])
    expect(active.every((day) => day.activeGroups[0].entries[0] === vacation)).toBe(true)
    expect(buildTagDays([], [row(vacation)]).filter((day) => day.deletedGroups.length === 1)).toHaveLength(4)
  })
})
