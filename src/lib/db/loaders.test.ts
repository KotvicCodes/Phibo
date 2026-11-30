import "fake-indexeddb/auto"

import { afterEach, expect, it } from "vitest"
import { db } from "."
import { loadStoredDailyMetrics, loadStoredTagEntries } from "./loaders"

afterEach(async () => {
  await Promise.all([db.dailyMetrics.clear(), db.tagEntries.clear()])
})

it("keeps rows with invalid stored dates out of the loaded data", async () => {
  const tag = {
    tag: "example",
    comment: null,
    source: "oura" as const,
    sourceUpdatedAt: null,
    syncedAt: "2026-01-01T00:00:00Z"
  }
  await db.tagEntries.bulkPut([
    { ...tag, id: "bad", date: "not-a-date" },
    { ...tag, id: "impossible", date: "2026-02-30" },
    { ...tag, id: "ok", date: "2026-01-05" }
  ])
  await db.dailyMetrics.bulkPut([
    { date: "2026-13-01" },
    { date: "2026-01-05" }
  ] as never)

  expect((await loadStoredTagEntries()).map((entry) => entry.id)).toEqual(["ok"])
  expect((await loadStoredDailyMetrics()).map((row) => row.date)).toEqual([
    "2026-01-05"
  ])
  // The rows stay stored; only the views skip them.
  expect(await db.tagEntries.count()).toBe(3)
})
