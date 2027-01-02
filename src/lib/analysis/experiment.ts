import { createSeededRng } from "./stats"

// A personal experiment on sleep. Nights come in pairs of neighbors, and a
// coin toss decides which night of each pair gets the change. Season, trend,
// and a good or bad week then hit both kinds of nights alike, and because the
// toss and nothing else decided, a clear difference comes from the change.

// One character per night: "1" with the change, "0" as usual.
export type ExperimentPlan = string

export function drawPlan(nights: number, toss: () => boolean): ExperimentPlan {
  return Array.from({ length: Math.floor(nights / 2) }, () => (toss() ? "10" : "01")).join("")
}

export type ExperimentVerdict = "better" | "worse" | "no-difference" | "unclear"

export interface ExperimentResult {
  verdict: ExperimentVerdict
  // Points with the change instead of without it, and the range that fits
  // the nights.
  effect: number
  low: number
  high: number
  pairs: number
}

// Fewer pairs cannot give a clear result whatever happens: with 5, even the
// most extreme toss and its mirror are 2 of 32, more than 5%.
export const MIN_EXPERIMENT_PAIRS = 6
const LARGEST_IGNORED_POINTS = 3
// All tosses are tried up to this many pairs, a random draw of them beyond.
const MAX_ENUMERATED_PAIRS = 12
const DRAWN_TOSSES = 4096

function average(values: number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function listTosses(pairs: number): number[][] {
  if (pairs <= MAX_ENUMERATED_PAIRS) {
    return Array.from({ length: 2 ** pairs }, (_, toss) =>
      Array.from({ length: pairs }, (_, pair) => ((toss >> pair) & 1 ? 1 : -1))
    )
  }

  const random = createSeededRng(pairs)

  return Array.from({ length: DRAWN_TOSSES }, () =>
    Array.from({ length: pairs }, () => (random() < 0.5 ? 1 : -1))
  )
}

// The share of coin tosses that give a difference at least this large when
// the change always adds exactly `assumed` points.
function getTossShare(differences: number[], tosses: number[][], assumed: number) {
  const rest = differences.map((difference) => difference - assumed)
  const observed = Math.abs(average(rest)) * rest.length - 1e-9
  let asLarge = 0

  for (const toss of tosses) {
    let sum = 0

    for (let pair = 0; pair < rest.length; pair += 1) sum += toss[pair] * rest[pair]
    if (Math.abs(sum) >= observed) asLarge += 1
  }

  return asLarge / tosses.length
}

// scores[i] is the sleep score of night i of the plan, null without one. A
// pair counts only when both nights have a score.
export function analyzeExperiment(
  plan: ExperimentPlan,
  scores: (number | null)[]
): ExperimentResult | null {
  const differences: number[] = []

  for (let night = 0; night + 1 < plan.length; night += 2) {
    const [first, second] = [scores[night], scores[night + 1]]

    if (first != null && second != null) {
      differences.push(plan[night] === "1" ? first - second : second - first)
    }
  }

  if (differences.length < MIN_EXPERIMENT_PAIRS) {
    return null
  }

  const tosses = listTosses(differences.length)
  const effect = average(differences)
  const spread = Math.max(...differences) - Math.min(...differences)
  // Asked directly, because the search below stops a rounding error short of
  // the edge, which would turn an edge at exactly 0 into a clear result.
  const canBeNothing = getTossShare(differences, tosses, 0) > 0.05
  // The effects that the tosses do not rule out at 5%.
  const findEdge = (direction: 1 | -1) => {
    let inside = effect
    let outside = effect + direction * (spread + 1)

    for (let step = 0; step < 24; step += 1) {
      const middle = (inside + outside) / 2

      if (getTossShare(differences, tosses, middle) > 0.05) inside = middle
      else outside = middle
    }

    return canBeNothing && direction * inside < 0 ? 0 : inside
  }
  const [low, high] = [findEdge(-1), findEdge(1)]

  return {
    verdict:
      !canBeNothing && low > 0
        ? "better"
        : !canBeNothing && high < 0
          ? "worse"
          : low > -LARGEST_IGNORED_POINTS && high < LARGEST_IGNORED_POINTS
            ? "no-difference"
            : "unclear",
    effect,
    low,
    high,
    pairs: differences.length
  }
}

// The smallest difference an experiment of this many nights finds 4 times in
// 5, from how much neighboring nights of this person differ. Null without
// enough neighboring nights.
export function getDetectableDifference(
  scores: { date: string; sleepScore: number | null }[],
  nights: number
) {
  const scoreByDay = new Map(
    scores.flatMap(({ date, sleepScore }) =>
      sleepScore == null ? [] : [[Date.parse(`${date}T00:00:00Z`) / 86_400_000, sleepScore]]
    )
  )
  const differences = [...scoreByDay].flatMap(([day, score]) => {
    const next = scoreByDay.get(day + 1)

    return next === undefined ? [] : next - score
  })

  if (differences.length < 20) {
    return null
  }

  const spread = Math.sqrt(average(differences.map((difference) => difference ** 2)))
  const pairs = Math.floor(nights / 2)

  // 1.96 for a clear result and 0.84 for finding it 4 times in 5; the last
  // factor allows for the few pairs of a short experiment.
  return ((1.96 + 0.84) * spread * Math.sqrt(1 + 3 / pairs)) / Math.sqrt(pairs)
}
