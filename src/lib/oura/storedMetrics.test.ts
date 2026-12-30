import "fake-indexeddb/auto"

import { afterEach, describe, expect, it } from "vitest"
import { db } from "../db"
import { importOuraFiles } from "./import"

afterEach(async () => {
  await Promise.all([db.dailyMetrics.clear(), db.importRuns.clear()])
})

const file = (name: string, rows: object[]) => new File([JSON.stringify(rows)], name)

async function importInOrder(...imports: File[][]) {
  await Promise.all([db.dailyMetrics.clear(), db.importRuns.clear()])

  const results = []

  for (const files of imports) {
    results.push(await importOuraFiles(files))
  }

  return results
}

const day = (date: string) => db.dailyMetrics.get(date)

describe("days without a workout (#110)", () => {
  const sleep = file(
    "dailysleep.json",
    [1, 2, 3, 4, 5, 6].map((n) => ({ day: `2026-01-0${n}`, score: 80 }))
  )
  const workout = (n: number, calories = 300) => ({ id: `w${n}`, day: `2026-01-0${n}`, calories })
  const workouts = file("workout.json", [workout(1), workout(5)])
  const counts = async () => (await db.dailyMetrics.toArray()).map((row) => row.workoutCount)

  it("counts them as zero whichever file is imported first", async () => {
    for (const order of [[[sleep, workouts]], [[sleep], [workouts]], [[workouts], [sleep]]]) {
      await importInOrder(...order)
      expect(await counts()).toEqual([1, 0, 0, 0, 1, null])
    }
  })

  it("never lets an older or partial workout file replace stored totals", async () => {
    await importInOrder([sleep, workouts], [file("workout.json", [workout(1), workout(3)])])
    expect(await counts()).toEqual([1, 0, 0, 0, 1, null])

    // Days between two separate files stay unknown, also when both are
    // imported together.
    const first = file("workout.json", [workout(1)])
    const last = file("workout.json", [workout(5)])

    for (const order of [[[sleep], [first], [last]], [[sleep, first, last]], [[first, last], [sleep]]]) {
      await importInOrder(...order)
      expect(await counts()).toEqual([1, null, null, null, 1, null])
    }
  })
})

describe("older exports (#124)", () => {
  const activity = (rows: [string, number | string, number | string][]) =>
    file("dailyactivity.json", rows.map(([date, score, steps]) => ({ day: date, score, steps })))
  const newer = activity([["2026-01-01", 85, 9000], ["2026-01-02", 90, 12000], ["2026-01-03", 70, 5000]])
  const older = activity([["2026-01-01", 80, 9000], ["2026-01-02", 60, 3000]])

  it("keeps the newer values in both import orders", async () => {
    for (const imports of [[[newer], [older]], [[older], [newer]], [[newer, older]], [[older, newer]]]) {
      await importInOrder(...imports)
      expect(await day("2026-01-01")).toMatchObject({ activityScore: 85 })
      expect(await day("2026-01-02")).toMatchObject({ activityScore: 90, steps: 12000 })
    }
  })

  it("counts the days that kept a newer value, and still fills gaps", async () => {
    const [, second] = await importInOrder(
      [activity([["2026-01-02", "", 12000], ["2026-01-03", 70, 5000]])],
      [older]
    )

    expect(second.keptDays).toBe(1)
    expect(await day("2026-01-02")).toMatchObject({ activityScore: 60, steps: 12000 })
    expect((await importInOrder([older], [newer]))[1].keptDays).toBe(0)
  })

  it("judges a file's age by the file, not by a blank in its last row", async () => {
    await importInOrder(
      [activity([["2026-01-02", 60, 3000], ["2026-01-03", 70, 5000]])],
      [activity([["2026-01-02", 90, 12000], ["2026-01-03", 71, ""]])]
    )

    expect(await day("2026-01-02")).toMatchObject({ activityScore: 90, steps: 12000 })
    expect(await day("2026-01-03")).toMatchObject({ activityScore: 71, steps: 5000 })
  })

  it("never lets a blank erase a value within one import", async () => {
    const blank = activity([["2026-01-02", "", 3000]])
    const full = activity([["2026-01-02", 90, 12000]])

    for (const files of [[full, blank], [blank, full]]) {
      await importInOrder(files)
      expect((await day("2026-01-02"))?.activityScore).toBe(90)
    }
  })

  it("compares the update times of sleep sessions, whatever days a file ends on", async () => {
    const session = (minutes: number, updated_at: string, extra: object[] = []) =>
      file("sleepmodel.json", [
        { id: "s", day: "2026-01-02", total_sleep_duration: minutes * 60, updated_at },
        ...extra
      ])
    const later = { id: "s2", day: "2026-01-09", total_sleep_duration: 60 }
    const corrected = session(420, "2026-01-05T08:00:00Z")
    const first = session(400, "2026-01-02T08:00:00+02:00", [later])

    for (const imports of [[[corrected], [first]], [[first], [corrected]]]) {
      await importInOrder(...imports)
      expect((await day("2026-01-02"))?.totalSleepMinutes).toBe(420)
    }
  })
})
