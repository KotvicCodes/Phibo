import "fake-indexeddb/auto"

import { afterEach, expect, it, vi } from "vitest"
import { db } from "../db"
import { syncOuraRange } from "./sync"

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all([
    db.dailyMetrics.clear(),
    db.tagEntries.clear(),
    db.importRuns.clear()
  ])
})

function stubFetch(handler: (path: string) => Response) {
  const fetchMock = vi.fn(async (input: URL | string) => {
    const url = new URL(String(input))

    return handler(url.pathname.split("/").pop() ?? "")
  })

  vi.stubGlobal("fetch", fetchMock)

  return fetchMock
}

it("persists only the status of a failed sync, not Oura's error text", async () => {
  stubFetch(() =>
    Response.json(
      { title: "Bad", detail: "SENSITIVE-MARKER detail" },
      { status: 400 }
    )
  )

  await expect(
    syncOuraRange("token", "2026-01-01", "2026-01-01")
  ).rejects.toThrow()

  expect((await db.importRuns.toArray()).map((run) => run.errorMessage)).toEqual([
    "Oura sync failed (HTTP 400)."
  ])
})
