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
    Response.json({ data: responses[path] ?? [], next_token: null })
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

it("fills every daily metric group the API offers", async () => {
  const fetchMock = stubFetch((path) =>
    Response.json({
      data:
        {
          daily_sleep: [{ day: "2026-01-02", score: 70 }],
          daily_spo2: [
            {
              id: "s",
              day: "2026-01-02",
              spo2_percentage: { average: 96.5 },
              breathing_disturbance_index: 3
            }
          ],
          daily_stress: [
            { id: "t", day: "2026-01-02", stress_high: 1800, recovery_high: 3600 }
          ],
          daily_resilience: [
            {
              id: "r",
              day: "2026-01-02",
              level: "solid",
              contributors: { sleep_recovery: 60, daytime_recovery: 40, stress: 50 }
            }
          ],
          daily_cardiovascular_age: [
            { id: "c", day: "2026-01-02", vascular_age: 31, pulse_wave_velocity: 6.4 }
          ],
          vO2_max: [
            { id: "v", day: "2026-01-02", timestamp: "2026-01-02T08:00:00+00:00", vo2_max: 44 }
          ],
          workout: [
            {
              id: "w",
              day: "2026-01-02",
              activity: "running",
              calories: 300,
              start_datetime: "2026-01-02T07:00:00+00:00",
              end_datetime: "2026-01-02T07:45:00+00:00"
            }
          ]
        }[path] ?? [],
      next_token: null
    })
  )

  const result = await syncOuraRange("token", "2026-01-02", "2026-01-02")

  expect(
    fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname).sort()
  ).toEqual(
    [
      "daily_activity",
      "daily_cardiovascular_age",
      "daily_readiness",
      "daily_resilience",
      "daily_sleep",
      "daily_spo2",
      "daily_stress",
      "enhanced_tag",
      "sleep",
      "vO2_max",
      "workout"
    ].map((path) => `/v2/usercollection/${path}`)
  )
  expect(result.skippedCollections).toEqual([])
  expect(await db.dailyMetrics.get("2026-01-02")).toMatchObject({
    sleepScore: 70,
    spo2AveragePercentage: 96.5,
    breathingDisturbanceIndex: 3,
    stressHighMinutes: 30,
    recoveryHighMinutes: 60,
    resilienceLevelScore: 3,
    cardiovascularAge: 31,
    pulseWaveVelocity: 6.4,
    vo2Max: 44,
    workoutCount: 1,
    workoutCalories: 300,
    workoutMinutes: 45
  })
})

it("skips collections whose scope was not granted but keeps the rest", async () => {
  stubFetch((path) =>
    path === "daily_spo2" || path === "workout"
      ? Response.json({ detail: "scope" }, { status: 403 })
      : Response.json({
          data: path === "daily_sleep" ? [{ day: "2026-01-03", score: 75 }] : [],
          next_token: null
        })
  )

  const result = await syncOuraRange("token", "2026-01-03", "2026-01-03")

  expect([...result.skippedCollections].sort()).toEqual(["daily_spo2", "workout"])
  expect((await db.dailyMetrics.get("2026-01-03"))?.sleepScore).toBe(75)
  expect((await db.importRuns.toArray()).map((run) => run.status)).toEqual([
    "success"
  ])
})

it("fails the sync when a required collection is forbidden", async () => {
  stubFetch((path) =>
    path === "enhanced_tag"
      ? Response.json({}, { status: 403 })
      : Response.json({ data: [], next_token: null })
  )

  await expect(
    syncOuraRange("token", "2026-01-03", "2026-01-03")
  ).rejects.toMatchObject({ status: 403 })
  expect((await db.importRuns.toArray()).map((run) => run.status)).toEqual([
    "error"
  ])
})

// Oura leaves out the end date itself: its sandbox answers 1 to 3 December
// with the 1st and 2nd, and a single-day request with nothing.
function stubExclusiveEndDate(records: Record<string, { day: string; [field: string]: unknown }[]>) {
  const fetchMock = vi.fn(async (input: URL | string) => {
    const url = new URL(String(input))
    const start = url.searchParams.get("start_date") ?? ""
    const end = url.searchParams.get("end_date") ?? ""
    const path = url.pathname.split("/").pop() ?? ""

    return Response.json({
      data: (records[path] ?? []).filter(
        ({ day }) => day >= start && day < end
      ),
      next_token: null
    })
  })

  vi.stubGlobal("fetch", fetchMock)
}

it("includes the chosen end date although Oura excludes it", async () => {
  stubExclusiveEndDate({
    daily_sleep: [
      { day: "2026-02-27", score: 70 },
      { day: "2026-02-28", score: 80 },
      { day: "2026-03-01", score: 90 }
    ]
  })

  await syncOuraRange("token", "2026-02-27", "2026-02-28")

  expect((await db.dailyMetrics.toArray()).map((row) => row.date)).toEqual([
    "2026-02-27",
    "2026-02-28"
  ])
})

it("drops days after the end date if Oura returns them", async () => {
  stubFetch((path) =>
    Response.json({
      data:
        {
          daily_sleep: [
            { day: "2026-12-31", score: 80 },
            { day: "2027-01-01", score: 90 }
          ],
          enhanced_tag: [
            { id: "in", start_day: "2026-12-31", tag_type_code: "tag_generic_alcohol" },
            { id: "out", start_day: "2027-01-01", tag_type_code: "tag_generic_alcohol" }
          ]
        }[path] ?? [],
      next_token: null
    })
  )

  await syncOuraRange("token", "2026-12-31", "2026-12-31")

  expect((await db.dailyMetrics.toArray()).map((row) => row.date)).toEqual([
    "2026-12-31"
  ])
  expect((await db.tagEntries.toArray()).map((entry) => entry.id)).toEqual(["in"])
})

const workoutWeek = {
  daily_sleep: ["2026-01-05", "2026-01-06", "2026-01-07"].map((day) => ({
    day,
    score: 80
  })),
  workout: ["2026-01-05", "2026-01-07"].map((day) => ({
    id: `w-${day}`,
    day,
    calories: 100
  }))
}

it("records zero workouts on synced days between workouts", async () => {
  stubExclusiveEndDate(workoutWeek)

  await syncOuraRange("token", "2026-01-05", "2026-01-07")

  expect(
    (await db.dailyMetrics.toArray()).map((row) => row.workoutCount)
  ).toEqual([1, 0, 1])
})

it("leaves workouts unknown when Oura does not share them", async () => {
  stubFetch((path) =>
    path === "workout"
      ? Response.json({}, { status: 403 })
      : Response.json({
          data: path === "daily_sleep" ? workoutWeek.daily_sleep : [],
          next_token: null
        })
  )

  await syncOuraRange("token", "2026-01-05", "2026-01-07")

  expect(
    (await db.dailyMetrics.toArray()).map((row) => row.workoutCount ?? null)
  ).toEqual([null, null, null])
})
