import { describe, expect, it } from "vitest"
import type { DeletedTagIdRow, TagEntryRow } from "../lib/db/types"
import { reconcileSessionDeletedRows, reconcileTagFilter } from "./tagDays"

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
