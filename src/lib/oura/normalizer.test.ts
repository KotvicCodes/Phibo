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

  it("skips tags with a malformed day", () => {
    const entries = mapTagEntries([
      { id: "a", day: "2026-03-01", tag_type_code: "alcohol" },
      { id: "b", day: "2026/03/02", tag_type_code: "alcohol" }
    ])
    expect(entries.map((entry) => entry.id)).toEqual(["a"])
  })
})

describe("sleep efficiency across sessions", () => {
  it("combines several sessions as total sleep over total time in bed", () => {
    const [row] = mergeDailyMetrics({
      ...emptyInput,
      sleepSessions: [
        {
          id: "night",
          day: "2026-03-01",
          type: "long_sleep",
          efficiency: 87.5,
          total_sleep_duration: 420 * 60,
          time_in_bed: 480 * 60
        },
        {
          id: "nap",
          day: "2026-03-01",
          type: "late_nap",
          efficiency: 33,
          total_sleep_duration: 20 * 60,
          time_in_bed: 60 * 60
        }
      ]
    })
    // 440 / 540, not the sleep-weighted 85.0 of the two ratios.
    expect(row.sleepEfficiency).toBe(81.5)
  })

  it("keeps Oura's value for a single session", () => {
    const [row] = mergeDailyMetrics({
      ...emptyInput,
      sleepSessions: [
        {
          id: "night",
          day: "2026-03-01",
          type: "long_sleep",
          efficiency: 88,
          total_sleep_duration: 420 * 60,
          time_in_bed: 480 * 60
        }
      ]
    })
    expect(row.sleepEfficiency).toBe(88)
  })

  it("falls back to the weighted average when a session lacks time in bed", () => {
    const [row] = mergeDailyMetrics({
      ...emptyInput,
      sleepSessions: [
        {
          id: "night",
          day: "2026-03-01",
          type: "long_sleep",
          efficiency: 90,
          total_sleep_duration: 300 * 60,
          time_in_bed: 330 * 60
        },
        {
          id: "nap",
          day: "2026-03-01",
          type: "late_nap",
          efficiency: 60,
          total_sleep_duration: 100 * 60
        }
      ]
    })
    expect(row.sleepEfficiency).toBe(82.5)
  })
})
