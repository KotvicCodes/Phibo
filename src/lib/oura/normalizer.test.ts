import { describe, expect, it } from "vitest"

import { mapTagEntries, mergeDailyMetrics, type OuraMetricInput } from "./normalizer"

const emptyInput: OuraMetricInput = {
  cardiovascularAge: [],
  dailyActivity: [],
  dailyReadiness: [],
  dailyResilience: [],
  dailySleep: [],
  dailySpo2: [],
  dailyStress: [],
  sleepSessions: [],
  smoothedCardiovascularAge: [],
  vo2Max: [],
  workouts: []
}

describe("imported record days", () => {
  it("keeps only records whose day is a real YYYY-MM-DD calendar day", () => {
    const rows = mergeDailyMetrics({
      ...emptyInput,
      dailySleep: [
        { day: "2026-03-01", score: 80 },
        { day: "2026/03/02", score: 60 },
        { day: "2026-02-30", score: 61 },
        { day: "03-04-2026", score: 62 },
        { day: "2026-03-05T08:00:00+02:00", score: 70 }
      ]
    })
    expect(rows.map((row) => [row.date, row.sleepScore])).toEqual([
      ["2026-03-01", 80],
      ["2026-03-05", 70]
    ])
  })

  it("falls back to a timestamp when the day field is malformed", () => {
    const rows = mergeDailyMetrics({
      ...emptyInput,
      dailySleep: [{ day: "2026/03/02", timestamp: "2026-03-02T07:00:00Z", score: 75 }]
    })
    expect(rows.map((row) => row.date)).toEqual(["2026-03-02"])
  })

  it("skips tags with a malformed day", () => {
    const entries = mapTagEntries([
      { id: "a", day: "2026-03-01", tag_type_code: "alcohol" },
      { id: "b", day: "2026/03/02", tag_type_code: "alcohol" }
    ])
    expect(entries.map((entry) => entry.id)).toEqual(["a"])
  })
})
