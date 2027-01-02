import {
  analyzeExperiment,
  MIN_EXPERIMENT_PAIRS,
  type ExperimentResult
} from "../lib/analysis/experiment"
import type { DailyMetricRow } from "../lib/db/types"
import type { Experiment } from "../lib/experiments"
import { formatDate, shiftDate } from "./format"

const points = (value: number) => `${value} ${value === 1 ? "point" : "points"}`

export const getNightDate = (experiment: Experiment, night: number) =>
  shiftDate(experiment.startDate, night)

export const getLastEvening = (experiment: Experiment) =>
  getNightDate(experiment, experiment.plan.length - 1)

// Which night of the plan starts this evening: negative before the first
// one, the length of the plan or more after the last.
export function getNightIndex(experiment: Experiment, today: string) {
  return Math.round(
    (Date.parse(`${today}T12:00:00Z`) - Date.parse(`${experiment.startDate}T12:00:00Z`)) /
      86_400_000
  )
}

// Oura dates a night by the morning it ended.
export function getNightScores(experiment: Experiment, metrics: DailyMetricRow[]) {
  const scoreByDate = new Map(metrics.map((day) => [day.date, day.sleepScore]))

  return [...experiment.plan].map(
    (_, night) => scoreByDate.get(getNightDate(experiment, night + 1)) ?? null
  )
}

function describeDirection(value: number) {
  return value > 0 ? "higher" : "lower"
}

// "2 to 7 points higher", or both ends by name when they differ in direction.
function describeRange({ low, high }: ExperimentResult) {
  const [from, to] = [Math.round(low), Math.round(high)]

  if (from < 0 && to > 0) {
    return `from ${points(-from)} lower to ${points(to)} higher`
  }

  const [small, large] = [Math.abs(from), Math.abs(to)].sort((left, right) => left - right)

  return `${small === large ? points(small) : `${small} to ${points(large)}`} ${describeDirection(
    from + to
  )}`
}

export interface ExperimentReport {
  title: string
  details: string[]
  result: ExperimentResult | null
}

// The outcome in plain words, or what is still missing for one. Nothing of the
// scores shows before the end: stopping once the numbers look good would make
// chance look like a result.
export function reportExperiment(
  experiment: Experiment,
  metrics: DailyMetricRow[]
): ExperimentReport {
  const lastMorning = getNightDate(experiment, experiment.plan.length)
  const isCovered = metrics.some((day) => day.date >= lastMorning && day.sleepScore != null)

  if (!isCovered) {
    return {
      title: "Import your newest Oura data to see the result",
      details: [`Phibo needs the nights up to ${formatDate(lastMorning)}.`],
      result: null
    }
  }

  const result = analyzeExperiment(experiment.plan, getNightScores(experiment, metrics))

  if (result === null) {
    return {
      title: "Too few nights for a result",
      details: [
        `Oura has a score for both nights of fewer than ${MIN_EXPERIMENT_PAIRS} pairs, so chance cannot be told from an effect.`
      ],
      result
    }
  }

  const size = Math.max(1, Math.round(Math.abs(result.effect)))
  const range = `The real difference is most likely ${describeRange(result)}.`
  const basis = `Based on ${result.pairs} pairs of nights.`

  switch (result.verdict) {
    case "better":
    case "worse":
      return {
        title: `It made your sleep score about ${points(size)} ${describeDirection(result.effect)}`,
        details: [
          `${range} ${basis}`,
          "If the change did nothing, a difference this clear would show up in about 1 of 20 experiments."
        ],
        result
      }
    case "no-difference":
      return {
        title: "It makes little difference to your sleep score",
        details: [`${range} ${basis} That is too small to notice.`],
        result
      }
    case "unclear":
      return {
        title: "No clear answer",
        details: [
          `${range} ${basis}`,
          "It could still help or harm. A longer experiment narrows this down."
        ],
        result
      }
  }
}
