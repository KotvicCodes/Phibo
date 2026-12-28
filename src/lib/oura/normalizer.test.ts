import { describe, expect, it } from "vitest"

import {
  mapTagEntries,
  mapTagRecords,
  mergeDailyMetrics,
  type OuraMetricInput
} from "./normalizer"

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

describe("labels that contain a built-in name (#128)", () => {
  it.each(["Stress на роботі", "Dreams 👍", "Dreams 👎"])("keeps %s from an import", (label) => {
    expect(mapTagEntries([{ id: "t", day: "2026-01-02", tag_type_code: label }])[0].tag).toBe(label)
  })

  it("still resolves built-in codes", () => {
    const [row] = mapTagEntries([{ id: "t", day: "2026-01-02", tag_type_code: "tag_generic_late_meal" }])

    expect(row.tag).toBe("late meal")
  })
})

describe("tag records without an id", () => {
  it("keep the id of earlier versions when their label is corrected", () => {
    const rows = mapTagEntries([
      { day: "2026-01-02", tag_type_code: "Dreams 👍" },
      { day: "2026-01-02", tag_type_code: "tag_generic_dreams" }
    ])

    expect(rows.map((row) => [row.id, row.tag])).toEqual([
      ["2026-01-02-dreams-", "Dreams 👍"],
      ["2026-01-02-dreams--2", "dreams"]
    ])
  })
})

describe("legacy tag lists", () => {
  const read = (tags: string) =>
    mapTagRecords([{ id: "t", day: "2026-01-02", text: "my private note", tags }])

  it.each([
    [`["kid's party", 'tag_generic_travel']`, ["kid's party", "travel"]],
    [`['kid\\'s party', 'say \\"hi\\"']`, ["kid's party", 'say "hi"']],
    [`['caf\\xe9', '\\u0161um', 'back\\\\slash']`, ["café", "šum", "back\\slash"]],
    [`['one', None, "two",]`, ["one", "two"]],
    [`["kid's party", "a \\"b\\""]`, ["kid's party", 'a "b"']]
  ])("reads %s (#112)", (tags, labels) => {
    const { entries, notesWithoutTag, unreadableTags } = read(tags)

    expect(entries.map((entry) => entry.tag)).toEqual(labels)
    expect(entries.every((entry) => entry.comment === "my private note")).toBe(true)
    expect([notesWithoutTag, unreadableTags]).toEqual([0, 0])
  })

  it.each([`['open`, `['a' 'b']`, `['a'`, "tag_generic_alcohol", "{'a': 1}", "7"])(
    "counts the unreadable list %s and never uses the note as a label (#112)",
    (tags) => {
      expect(read(tags)).toEqual({ entries: [], notesWithoutTag: 0, unreadableTags: 1 })
    }
  )
})

describe("notes without a tag (#127)", () => {
  it("counts enhanced and legacy records that hold only a note", () => {
    const { entries, ...counts } = mapTagRecords([
      { id: "a", start_day: "2026-01-02", tag_type_code: null, comment: "only a note" },
      { id: "b", day: "2026-01-02", text: "only a note", tags: "[]" },
      { id: "c", day: "2026-01-02", text: "only a note", tags: [] },
      { id: "d", day: "2026-01-02", text: "", tags: [] },
      { id: "e", day: "not a day", text: "only a note", tags: [] },
      { id: "f", start_day: "2026-01-02", tag_type_code: "tag_generic_tea", comment: "green" }
    ])

    expect(entries.map((entry) => entry.id)).toEqual(["f"])
    expect(counts).toEqual({ notesWithoutTag: 3, unreadableTags: 0 })
  })
})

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

describe("resting heart rate across sessions (#51)", () => {
  const session = (id: string, minutes: number, lowest?: number) => ({
    id,
    day: "2026-03-01",
    total_sleep_duration: minutes * 60,
    ...(lowest ? { lowest_heart_rate: lowest } : {})
  })
  const restingHeartRate = (...sleepSessions: object[]) =>
    mergeDailyMetrics({
      ...emptyInput,
      sleepSessions: sleepSessions as OuraMetricInput["sleepSessions"]
    })[0].restingHeartRate

  it("comes from the main sleep, not from a nap", () => {
    expect(restingHeartRate(session("nap", 30, 44), session("night", 420, 50))).toBe(50)
  })

  it("falls back to another session when the main one has no value", () => {
    expect(restingHeartRate(session("nap", 30, 44), session("night", 420))).toBe(44)
  })
})

describe("workout days", () => {
  const sleep = [
    { day: "2026-03-01", score: 80 },
    { day: "2026-03-02", score: 75 },
    { day: "2026-03-03", score: 78 },
    { day: "2026-03-04", score: 77 }
  ]
  const workout = (id: string, day: string) => ({
    id,
    day,
    calories: 300,
    start_datetime: `${day}T07:00:00+00:00`,
    end_datetime: `${day}T07:45:00+00:00`
  })

  it("records zero workouts on days inside the workout data's span", () => {
    const rows = mergeDailyMetrics({
      ...emptyInput,
      dailySleep: sleep,
      workouts: [workout("w1", "2026-03-01"), workout("w2", "2026-03-03")],
      workoutSpans: [["2026-03-01", "2026-03-03"]]
    })
    expect(
      rows.map((row) => [
        row.date,
        row.workoutCount,
        row.workoutMinutes,
        row.workoutCalories
      ])
    ).toEqual([
      ["2026-03-01", 1, 45, 300],
      ["2026-03-02", 0, 0, 0],
      ["2026-03-03", 1, 45, 300],
      // After the last workout the source says nothing, so it stays
      // unknown and cannot overwrite a stored total with zero.
      ["2026-03-04", null, null, null]
    ])
  })

  it("leaves workout fields unknown when no workout source was read", () => {
    const [row] = mergeDailyMetrics({ ...emptyInput, dailySleep: sleep })
    expect(row.workoutCount).toBeNull()
    expect(row.workoutMinutes).toBeNull()
    expect(row.workoutCalories).toBeNull()
  })

  it("leaves every day unknown for a workout source with no workouts", () => {
    const rows = mergeDailyMetrics({
      ...emptyInput,
      dailySleep: sleep,
      workoutSpans: []
    })
    expect(rows.every((row) => row.workoutCount === null)).toBe(true)
  })

  it("keeps unknown minutes on a workout day whose record has no times", () => {
    const rows = mergeDailyMetrics({
      ...emptyInput,
      dailySleep: sleep,
      workouts: [{ id: "w3", day: "2026-03-01" }, workout("w4", "2026-03-03")],
      workoutSpans: [["2026-03-01", "2026-03-03"]]
    })
    expect(rows[0].workoutCount).toBe(1)
    expect(rows[0].workoutMinutes).toBeNull()
    expect(rows[1].workoutCount).toBe(0)
  })
})
