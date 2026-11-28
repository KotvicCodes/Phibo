import "fake-indexeddb/auto"

import { afterEach, expect, it, vi } from "vitest"
import { db } from "../db"
import { syncOuraRange } from "./sync"

// Synthetic responses in the documented Oura v2 shapes. No live API data.
const responses: Record<string, unknown[]> = {
  daily_activity: [],
  daily_readiness: [],
  daily_sleep: [{ day: "2026-01-01", score: 81 }],
  enhanced_tag: [
    {
      id: "enh-1",
      tag_type_code: "tag_generic_alcohol",
      start_time: "2026-01-01T21:00:00+01:00",
      end_time: null,
      start_day: "2026-01-01",
      end_day: null,
      comment: "two glasses",
      custom_name: null
    }
  ],
  sleep: []
}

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

it("syncs tags from the enhanced tag collection the mapper reads", async () => {
  const fetchMock = stubFetch((path) =>
    path in responses
      ? Response.json({ data: responses[path], next_token: null })
      : new Response("{}", { status: 404 })
  )

  await syncOuraRange("token", "2026-01-01", "2026-01-01")

  const requested = fetchMock.mock.calls.map(([url]) =>
    new URL(String(url)).pathname.split("/").pop()
  )
  expect(requested).toContain("enhanced_tag")
  expect(requested).not.toContain("tag")
  expect(
    (await db.tagEntries.toArray()).map(({ id, tag, comment }) => ({
      id,
      tag,
      comment
    }))
  ).toEqual([{ id: "enh-1", tag: "alcohol", comment: "two glasses" }])
})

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
