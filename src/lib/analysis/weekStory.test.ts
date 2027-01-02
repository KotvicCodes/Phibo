import { describe, expect, it } from "vitest"
import type { DailyMetricRow } from "../db/types"
import { createSeededRng } from "./stats"
import { isoDate, tagRow } from "./testHelpers"
import { getStoryWeeks, studentPValue, tellWeek, weekMetricKeys } from "./weekStory"

// Weeks with a known answer: six numbers that move together in runs of good
// and bad nights, with a weekend effect, and a last week `shift` points off.
function simulate(seed: number, weeks: number, shift: number) {
  const random = createSeededRng(seed)
  const normal = () =>
    Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())
  const runs = weekMetricKeys.map(normal)

  return Array.from({ length: weeks * 7 }, (_, night) => {
    const shared = normal()
    const row = { date: isoDate(night) } as DailyMetricRow

    weekMetricKeys.forEach((key, index) => {
      runs[index] = 0.5 * runs[index] + Math.sqrt(0.75) * (0.6 * shared + 0.8 * normal())
      row[key] = 80 + 7 * runs[index] - (night % 7 > 4 ? 2 : 0)
    })
    if (night >= (weeks - 1) * 7) row.sleepScore! += shift

    return row
  })
}

const week = (average: number, spread = 2) =>
  Array.from({ length: 7 }, (_, night) => average + (night - 3) * spread)
const days = (weeks: number[][]) =>
  weeks.flat().map((sleepScore, index) => ({ date: isoDate(index), sleepScore }) as DailyMetricRow)
const ordinary = [78, 82, 80, 79, 81, 83, 77, 80]

describe("studentPValue", () => {
  it.each([
    [12.706, 1], [4.303, 2], [2.571, 5], [2.306, 8], [2.201, 11]
  ])("gives 5% at %f with %i degrees of freedom", (t, degrees) => {
    expect(studentPValue(t, degrees)).toBeCloseTo(0.05, 3)
    expect(studentPValue(-t, degrees)).toBeCloseTo(0.05, 3)
    expect(studentPValue(0, degrees)).toBeCloseTo(1)
  })
})

describe("tellWeek", () => {
  it("rarely calls an ordinary week different, unlike a comparison of nights", { timeout: 30000 }, () => {
    const runs = 400
    let clear = 0
    let inRange = 0
    let fooled = 0

    for (let seed = 1; seed <= runs; seed += 1) {
      const rows = simulate(seed, 13, 0)
      const { values } = tellWeek(rows, [], rows.at(-1)!.date)
      const scores = rows.map((row) => row.sleepScore!)
      const mean = (list: number[]) => list.reduce((sum, value) => sum + value) / list.length
      const before = scores.slice(0, -7)
      const spread = Math.sqrt(mean(before.map((score) => (score - mean(before)) ** 2)))

      expect(values).toHaveLength(6)
      if (values.some((item) => item.verdict === "changed")) clear += 1
      inRange += values.filter((item) => item.verdict === "usual").length / 6
      // The single sleep score, night by night.
      if (Math.abs(mean(scores.slice(-7)) - mean(before)) > (2 * spread) / Math.sqrt(7)) fooled += 1
    }

    expect(clear / runs).toBeLessThan(0.1)
    expect(inRange / runs).toBeGreaterThan(0.92)
    expect(fooled / runs).toBeGreaterThan(0.12)
  })

  it("finds a week that was far off", { timeout: 30000 }, () => {
    let clear = 0
    let atAll = 0

    for (let seed = 1; seed <= 200; seed += 1) {
      const rows = simulate(seed, 13, -20)
      const score = tellWeek(rows, [], rows.at(-1)!.date).values[0]

      if (score.verdict === "changed" && score.value < score.usual) clear += 1
      if (score.verdict !== "usual") atAll += 1
    }

    expect(clear / 200).toBeGreaterThan(0.75)
    expect(atAll / 200).toBeGreaterThan(0.9)
  })

  it("compares with the weeks before, not with later ones", () => {
    const rows = days([...ordinary.map((average) => week(average)), week(60), week(95)])
    const story = tellWeek(rows, [], isoDate(62))

    expect(story).toMatchObject({ start: isoDate(56), end: isoDate(62), weeksBefore: 8 })
    expect(story.values).toEqual([
      expect.objectContaining({ key: "sleepScore", value: 60, usual: 80, verdict: "changed" })
    ])
  })

  it("skips a week with too few nights and needs six before", () => {
    const rows = days(ordinary.map((average) => week(average)))
    const sparse = rows.filter((_, index) => index < 49 || index > 53)

    expect(tellWeek(sparse, [], isoDate(55)).values).toEqual([])
    expect(tellWeek(rows.slice(14), [], isoDate(55)).values).toEqual([])
    expect(tellWeek(rows.slice(7), [], isoDate(55)).values).toHaveLength(1)
  })

  it("leaves out the steps of a day that was not over at the export", () => {
    const rows = days([...ordinary, 80].map((average) => week(average))).map(
      (row, index) => ({ ...row, steps: 8000 + (index % 5) * 100 + Math.floor(index / 7) * 10 })
    )

    rows.at(-1)!.steps = 50
    const steps = tellWeek(rows, [], rows.at(-1)!.date).values.find((item) => item.key === "steps")!

    expect(steps.value).toBeGreaterThan(8000)
    expect(steps.verdict).toBe("usual")
  })
})

describe("unusual tags", () => {
  const nightsPerWeek = (tag: string, counts: number[]) =>
    counts.flatMap((count, index) =>
      Array.from({ length: count }, (_, night) => tagRow(isoDate(index * 7 + night), tag))
    )
  const tell = (...tags: ReturnType<typeof nightsPerWeek>[]) =>
    tellWeek([], tags.flat(), isoDate(8 * 7 - 1))

  it("names only tags outside every week before", () => {
    const story = tell(
      nightsPerWeek("walk", [3, 4, 3, 2, 3, 4, 3, 3]),
      nightsPerWeek("alcohol", [1, 0, 2, 1, 0, 1, 1, 5]),
      nightsPerWeek("sauna", [2, 3, 2, 2, 3, 2, 2, 0])
    )

    expect(story.tagWeeksBefore).toBe(7)
    expect(story.tags).toEqual([
      { tag: "alcohol", nights: 5, fewest: 0, most: 2 },
      { tag: "sauna", nights: 0, fewest: 2, most: 3 }
    ])
  })

  it("does not take a week without any tag for a change", () => {
    expect(tell(nightsPerWeek("walk", [3, 4, 3, 2, 3, 4, 3, 0])).tags).toEqual([])
  })

  it("waits until tags go back six weeks", () => {
    expect(tell(nightsPerWeek("walk", [0, 0, 1, 1, 1, 1, 1, 6])).tags).toEqual([])
  })
})

describe("getStoryWeeks", () => {
  it("steps back from the newest night while six weeks lie before", () => {
    const rows = days(ordinary.map((average) => week(average)))

    expect(getStoryWeeks(rows)).toEqual([isoDate(55), isoDate(48)])
    expect(getStoryWeeks(rows.slice(0, 48))).toEqual([])
    expect(getStoryWeeks([])).toEqual([])
  })
})
