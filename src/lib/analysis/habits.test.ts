import { describe, expect, it } from "vitest"
import type { DailyMetricRow } from "../db/types"
import { getHabits } from "./habits"
import { isoDate } from "./testHelpers"

const nights = (count: number, night: (index: number) => Partial<DailyMetricRow>) =>
  Array.from(
    { length: count },
    (_, index) => ({ date: isoDate(index), sleepScore: 80, ...night(index) }) as DailyMetricRow
  )
const find = (rows: DailyMetricRow[], key: string) =>
  getHabits(rows).find((habit) => habit.key === key)

describe("habits", () => {
  it("splits at the person's own usual bedtime and steps", () => {
    const rows = nights(10, (index) => ({
      bedtimeStartHour: index < 5 ? 22.9 : 24.6,
      steps: index % 2 === 0 ? 4100 : 12_300
    }))

    expect(find(rows, "earlyBedtime")).toMatchObject({ threshold: 23.75 })
    expect([...find(rows, "earlyBedtime")!.dates]).toEqual(rows.slice(0, 5).map((row) => row.date))
    expect(find(rows, "steps")).toMatchObject({ threshold: 8000 })
    expect(find(rows, "steps")!.dates.size).toBe(5)
  })

  it("calls a bedtime steady when it is close to the nights before it", () => {
    // The person moves from 23:00 to 01:00 halfway, which is usual again after
    // a while.
    const rows = nights(40, (index) => ({ bedtimeStartHour: index < 20 ? 23 : 25 }))
    const steady = find(rows, "regularBedtime")!

    expect(steady.knownDates.has(isoDate(3))).toBe(false)
    expect(steady.dates.has(isoDate(15))).toBe(true)
    expect(steady.dates.has(isoDate(20))).toBe(false)
    expect(steady.dates.has(isoDate(35))).toBe(true)
  })

  it("leaves out what Oura did not record on most nights", () => {
    const rows = nights(20, (index) => ({
      steps: index < 12 ? 8000 : null,
      workoutCount: index % 3 === 0 ? 1 : 0
    }))

    expect(getHabits(rows).map((habit) => habit.key)).toEqual(["workout"])
  })
})
