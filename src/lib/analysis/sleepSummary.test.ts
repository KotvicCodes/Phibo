import { describe, expect, it } from "vitest"
import type { DailyMetricRow, TagEntryRow } from "../db/types"
import { calculateSleepSummary, type SleepFinding } from "./sleepSummary"
import { createSeededRng } from "./stats"
import { isoDate, tagRow } from "./testHelpers"

interface Effects {
  // Points on nights with the tag.
  tags?: Record<string, number>
  // Points per hour later to bed, per 1,000 steps, and after a workout.
  bedtime?: number
  steps?: number
  workout?: number
}

const tagShares: Record<string, number> = { coffee: 0.2, reading: 0.45, sauna: 0.06, daily: 0.85 }

// Made-up nights with a known answer: scores that stay high or low for some
// days, a weekend and a season, habits that follow the week, and six tags, two
// of them in streaks.
function makeHistory(seed: number, effects: Effects, days = 240) {
  const random = createSeededRng(seed)
  const normal = () =>
    Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())
  const metrics: DailyMetricRow[] = []
  const tags: TagEntryRow[] = []
  const streaks = { travel: false, sick: false }
  let mood = normal()
  let lateness = normal()
  let energy = normal()

  for (let index = 0; index < days; index += 1) {
    const weekend = index % 7 >= 5
    const date = isoDate(index)

    mood = 0.5 * mood + Math.sqrt(0.75) * normal()
    lateness = 0.4 * lateness + 0.92 * normal()
    energy = 0.3 * energy + 0.95 * normal()
    const bedtime = 23.2 + (weekend ? 0.8 : 0) + 0.7 * lateness
    const steps = Math.max(500, 8000 + 2800 * energy)
    const workout = random() < 0.3
    let score =
      78 + (weekend ? -2 : 0) + 2 * Math.sin((2 * Math.PI * index) / 365) + 7 * mood +
      (effects.bedtime ?? 0) * (bedtime - 23.2) +
      ((effects.steps ?? 0) * (steps - 8000)) / 1000 +
      (workout ? (effects.workout ?? 0) : 0)

    for (const [tag, share] of Object.entries(tagShares)) {
      if (random() < share) {
        tags.push(tagRow(date, tag))
        score += effects.tags?.[tag] ?? 0
      }
    }
    for (const tag of ["travel", "sick"] as const) {
      streaks[tag] = random() < (streaks[tag] ? 0.75 : 0.08)
      if (streaks[tag]) tags.push(tagRow(date, tag))
    }

    metrics.push({
      date,
      sleepScore: Math.round(Math.min(100, score)),
      bedtimeStartHour: Math.round(bedtime * 10) / 10,
      steps: Math.round(steps),
      workoutCount: workout ? 1 : 0
    } as DailyMetricRow)
  }

  return { metrics, tags }
}

const histories = 40

function findAll(effects: Effects, seed: number) {
  return Array.from({ length: histories }, (_, index) => {
    const { metrics, tags } = makeHistory(seed + index, effects)

    return calculateSleepSummary(metrics, tags)
  })
}

const timeout = 60_000

describe("sleep summary on made-up histories with a known answer", () => {
  it("stays quiet when nothing has an effect", () => {
    const summaries = findAll({}, 1000)
    const wrong = summaries.filter((summary) => summary.findings.length > 0)
    const wrongAndSure = wrong.filter((summary) =>
      summary.findings.some((finding) => finding.confidence === "high")
    )

    // The correction promises 15% and 5%; the rest is room for luck.
    expect(wrong.length / histories).toBeLessThanOrEqual(0.2)
    expect(wrongAndSure.length / histories).toBeLessThanOrEqual(0.1)
  }, timeout)

  it("finds real effects, is as sure as it says, and gives an honest range", () => {
    const real: Record<string, number> = { coffee: -6, reading: 4 }
    const summaries = findAll({ tags: real, bedtime: -4 }, 2000)
    const isReal = (finding: SleepFinding) =>
      finding.tag in real || /^habit:(early|regular)Bedtime$/.test(finding.tag)
    const findings = summaries.flatMap((summary) => summary.findings)
    const sure = findings.filter((finding) => finding.confidence === "high")
    const ranged = findings.filter((finding) => finding.tag in real)
    const found = (tag: string) =>
      findings.filter((finding) => finding.tag === tag).length / histories

    expect(found("coffee")).toBeGreaterThan(0.6)
    expect(found("habit:earlyBedtime")).toBeGreaterThan(0.6)
    // The page says about 9 in 10.
    expect(sure.filter(isReal).length / sure.length).toBeGreaterThan(0.85)
    expect(
      ranged.filter(({ tag, low, high }) => low <= real[tag] && real[tag] <= high).length /
        ranged.length
    ).toBeGreaterThan(0.88)
    for (const finding of findings.filter((item) => item.tag in real)) {
      expect(Math.sign(finding.effect)).toBe(Math.sign(real[finding.tag]))
    }
  }, timeout)

  it("does not call a real effect of 5 points too small to notice", () => {
    const summaries = findAll({ tags: { coffee: -5 }, workout: 5 }, 3000)
    const names = summaries.flatMap((summary) =>
      summary.noDifference.map((finding) => finding.tag)
    )

    expect(names.length).toBeGreaterThan(0)
    expect(names).not.toContain("coffee")
    expect(names).not.toContain("habit:workout")
  }, timeout)
})

describe("sleep summary", () => {
  it("answers from Oura's own data when there are no tags", () => {
    const { metrics } = makeHistory(7, { steps: 2 })
    const summary = calculateSleepSummary(metrics, [])

    expect(summary.findings[0]).toMatchObject({ tag: "habit:steps", confidence: "high" })
    expect(summary.findings[0].effect).toBeGreaterThan(0)
  })

  it("puts well supported findings first, then the largest possible gain", () => {
    for (let seed = 1; seed <= 10; seed += 1) {
      const { metrics, tags } = makeHistory(seed, { tags: { coffee: -8, reading: 6, daily: 6 } })
      const { findings } = calculateSleepSummary(metrics, tags)
      const order = findings.map(
        (finding) => (finding.confidence === "high" ? 1000 : 0) + finding.possibleGain
      )

      expect(order).toEqual([...order].sort((left, right) => right - left))
    }
  })

  it("does not list a habit that only repeats a tag", () => {
    const { metrics } = makeHistory(7, { bedtime: -4 })
    const tags = metrics
      .filter((night) => night.bedtimeStartHour! < 23.2)
      .map((night) => tagRow(night.date, "early night"))
    const summary = calculateSleepSummary(metrics, tags)
    const names = [...summary.findings, ...summary.noDifference, ...summary.unclear].map(
      (finding) => finding.tag
    )

    expect(names).toContain("early night")
    expect(names).not.toContain("habit:earlyBedtime")
  })

  it("waits for 60 scored nights", () => {
    const { metrics, tags } = makeHistory(7, { tags: { coffee: -20 } }, 59)

    expect(calculateSleepSummary(metrics, tags)).toMatchObject({
      findings: [], noDifference: [], unclear: [], nights: 59, nightsNeeded: 60
    })
  })
})
