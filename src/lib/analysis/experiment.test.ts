import { describe, expect, it } from "vitest"
import { analyzeExperiment, drawPlan, getDetectableDifference } from "./experiment"
import { createSeededRng } from "./stats"
import { isoDate } from "./testHelpers"

// Nights with a known answer: runs of good and bad nights, a slow drift, and
// `effect` points on every night with the change.
function simulate(seed: number, nights: number, effect: number) {
  const random = createSeededRng(seed)
  const normal = () =>
    Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())
  const plan = drawPlan(nights, () => random() < 0.5)
  let run = normal()
  const before: number[] = []
  const during: number[] = []

  for (let night = 0; night < 2 * nights; night += 1) {
    run = 0.5 * run + Math.sqrt(0.75) * normal()
    const score = 78 + 0.1 * night + 7 * run

    if (night < nights) before.push(score)
    else during.push(score + (plan[night - nights] === "1" ? effect : 0))
  }

  return { plan, before, during }
}

function countVerdicts(nights: number, effect: number, runs = 200) {
  let clear = 0
  let covered = 0

  for (let seed = 1; seed <= runs; seed += 1) {
    const { plan, during } = simulate(seed, nights, effect)
    const result = analyzeExperiment(plan, during)!

    if (result.verdict === "better" || result.verdict === "worse") clear += 1
    if (result.low <= effect && result.high >= effect) covered += 1
  }

  return { clear: clear / runs, covered: covered / runs }
}

describe("drawPlan", () => {
  it("gives one of every two neighboring nights the change", () => {
    const tosses = [true, false, false]

    expect(drawPlan(6, () => tosses.shift()!)).toBe("100101")
    expect(drawPlan(28, () => Math.random() < 0.5)).toMatch(/^(01|10){14}$/)
  })
})

describe("analyzeExperiment", () => {
  // Found in review: 1 of 16 tosses gives a difference like this, which is too
  // often to count, but rounding in the search for the range hid that.
  it("does not turn a borderline result into a clear one", () => {
    const plan = "10".repeat(7)
    const scores = [75, 70, 75, 70, 75, 70, 75, 70, 75, 70, 70, 70, 70, 70]
    const better = analyzeExperiment(plan, scores)!
    const worse = analyzeExperiment(plan, scores.map((score) => 145 - score))!

    expect(better.verdict).toBe("unclear")
    expect(better.low).toBeLessThanOrEqual(0)
    expect(worse.verdict).toBe("unclear")
    expect(worse.high).toBeGreaterThanOrEqual(0)
  })

  it("rarely finds a difference that is not there, unlike a before and after", { timeout: 30000 }, () => {
    const { clear, covered } = countVerdicts(28, 0)
    let fooled = 0

    for (let seed = 1; seed <= 200; seed += 1) {
      const { before, during } = simulate(seed, 28, 0)
      const mean = (values: number[]) => values.reduce((sum, value) => sum + value) / values.length
      const variance = (values: number[]) =>
        values.reduce((sum, value) => sum + (value - mean(values)) ** 2, 0) / (values.length - 1)
      const error = Math.sqrt((variance(before) + variance(during)) / 28)

      if (Math.abs(mean(during) - mean(before)) / error > 2) fooled += 1
    }

    expect(clear).toBeLessThan(0.09)
    expect(covered).toBeGreaterThan(0.9)
    expect(fooled / 200).toBeGreaterThan(0.25)
  })

  it("finds a real difference and its size", { timeout: 30000 }, () => {
    const { clear, covered } = countVerdicts(28, 8)

    expect(clear).toBeGreaterThan(0.85)
    expect(covered).toBeGreaterThan(0.9)
  })

  it("reads the direction from the plan, not from the order of the nights", () => {
    const plan = "1001100110011001"
    const scores = [...plan].map((night, index) => 70 + index + (night === "1" ? 6 : 0))
    const flipped = [...plan].map((night) => (night === "1" ? "0" : "1")).join("")

    expect(analyzeExperiment(plan, scores)).toMatchObject({ verdict: "better", effect: 6, pairs: 8 })
    expect(analyzeExperiment(flipped, scores)).toMatchObject({ verdict: "worse", effect: -6 })
  })

  it("leaves out a pair with a missing night and needs six", () => {
    const plan = "10".repeat(7)
    const scores: (number | null)[] = [...plan].map((night, index) => 70 + (index % 3) + Number(night))

    scores[3] = null
    expect(analyzeExperiment(plan, scores)?.pairs).toBe(6)
    scores[12] = null
    expect(analyzeExperiment(plan, scores)).toBeNull()
  })

  it("calls it no difference only when every likely size is small", () => {
    const plan = "1001".repeat(7)

    expect(analyzeExperiment(plan, [...plan].map((_, index) => 80 + (index % 3)))?.verdict).toBe(
      "no-difference"
    )
    expect(
      analyzeExperiment(plan, [...plan].map((_, index) => 80 + ((index * 7) % 23)))?.verdict
    ).toBe("unclear")
  })
})

describe("getDetectableDifference", () => {
  it("names a size that is then found about 4 times in 5", { timeout: 30000 }, () => {
    const { before } = simulate(3, 300, 0)
    const size = getDetectableDifference(
      before.map((sleepScore, index) => ({ date: isoDate(index), sleepScore })),
      28
    )!

    expect(size).toBeGreaterThan(4)
    expect(size).toBeLessThan(9)
    expect(countVerdicts(28, size).clear).toBeGreaterThan(0.7)
  })

  it("says nothing without enough neighboring nights", () => {
    const everyOther = Array.from({ length: 60 }, (_, index) => ({
      date: isoDate(index * 2),
      sleepScore: 70 + (index % 9)
    }))

    expect(getDetectableDifference(everyOther, 28)).toBeNull()
  })
})
