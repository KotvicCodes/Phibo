import "fake-indexeddb/auto"

import { afterEach, expect, it, vi } from "vitest"
import { db } from "../db"
import { importOuraFiles } from "./import"
import { ImportRunCancelledError } from "./importRun"
import { syncOuraRange } from "./sync"

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all([
    db.dailyMetrics.clear(),
    db.tagEntries.clear(),
    db.deletedTagIds.clear(),
    db.importRuns.clear()
  ])
})

// The same tables and transaction the Settings wipe uses.
async function wipeLocalData() {
  await db.transaction(
    "rw",
    db.dailyMetrics,
    db.tagEntries,
    db.deletedTagIds,
    db.importRuns,
    async () => {
      await db.dailyMetrics.clear()
      await db.tagEntries.clear()
      await db.deletedTagIds.clear()
      await db.importRuns.clear()
    }
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })

  return { promise, resolve }
}

it("drops an import's pending write when local data is wiped mid-import", async () => {
  await db.dailyMetrics.put({ date: "2025-12-31", sleepScore: 70 } as never)
  const fileText = deferred<string>()
  const file = new File([""], "dailysleep.json")
  vi.spyOn(file, "text").mockReturnValue(fileText.promise)

  const pendingImport = importOuraFiles([file])
  await vi.waitFor(async () => expect(await db.importRuns.count()).toBe(1))

  await wipeLocalData()
  fileText.resolve(JSON.stringify([{ day: "2026-01-01", score: 80 }]))

  await expect(pendingImport).rejects.toBeInstanceOf(ImportRunCancelledError)
  expect(await db.dailyMetrics.count()).toBe(0)
  expect(await db.importRuns.count()).toBe(0)
})

it("drops a sync's pending write when local data is wiped mid-sync", async () => {
  const response = deferred<void>()
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL | string) => {
      await response.promise
      const path = new URL(String(input)).pathname.split("/").pop()

      return Response.json({
        data: path === "daily_sleep" ? [{ day: "2026-01-01", score: 80 }] : []
      })
    })
  )

  const pendingSync = syncOuraRange("token", "2026-01-01", "2026-01-01")
  await vi.waitFor(async () => expect(await db.importRuns.count()).toBe(1))

  await wipeLocalData()
  response.resolve()

  await expect(pendingSync).rejects.toBeInstanceOf(ImportRunCancelledError)
  expect(await db.dailyMetrics.count()).toBe(0)
  expect(await db.importRuns.count()).toBe(0)
})

it("covers work done before the sync fetches, such as checking a new key", async () => {
  const keyCheck = deferred<void>()
  const fetchMock = vi.fn(async () => Response.json({ data: [] }))
  vi.stubGlobal("fetch", fetchMock)

  const pendingSync = syncOuraRange("token", "2026-01-01", "2026-01-01", {
    beforeFetch: () => keyCheck.promise
  })
  await vi.waitFor(async () => expect(await db.importRuns.count()).toBe(1))

  await wipeLocalData()
  keyCheck.resolve()

  await expect(pendingSync).rejects.toBeInstanceOf(ImportRunCancelledError)
  expect(await db.importRuns.count()).toBe(0)
})

it("still imports normally when no wipe happens", async () => {
  await importOuraFiles([
    new File([JSON.stringify([{ day: "2026-01-01", score: 80 }])], "dailysleep.json")
  ])

  expect(await db.dailyMetrics.count()).toBe(1)
  expect((await db.importRuns.toArray()).map((run) => run.status)).toEqual([
    "success"
  ])
})
