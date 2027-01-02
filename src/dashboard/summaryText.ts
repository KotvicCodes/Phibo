import type { Habit } from "../lib/analysis/habits"
import type { SleepFinding } from "../lib/analysis/sleepSummary"
import { formatTagLabel } from "./tagLabels"

// The Summary page in plain words. Nothing here may say more than the
// analysis supports, so every claim keeps its range and its doubt.

// 24.5 (the analysis counts on past midnight) reads as 00:30.
export function formatClock(hour: number) {
  const minutes = Math.round(hour * 60) % (24 * 60)

  return [Math.floor(minutes / 60), minutes % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":")
}

const formatSteps = (steps: number) => new Intl.NumberFormat("en").format(steps)

function describeHabit({ key, threshold }: Habit) {
  switch (key) {
    case "earlyBedtime": {
      const time = formatClock(threshold ?? 0)

      return {
        name: `Going to bed before ${time}`,
        more: `Go to bed before ${time}`,
        less: `Go to bed after ${time}`,
        nights: [`nights you went to bed before ${time}`, `nights you went to bed after ${time}`],
        caveat:
          "Oura's score counts how long and when you sleep, so a part of this is built into the score."
      }
    }
    case "regularBedtime":
      return {
        name: "A steady bedtime",
        more: "Keep a steady bedtime",
        less: "Do not worry about a steady bedtime",
        nights: [
          "nights within half an hour of your usual bedtime",
          "nights away from your usual bedtime"
        ],
        caveat:
          "Nights away from your usual bedtime are often unusual in other ways, such as travel or a party."
      }
    case "steps": {
      const steps = formatSteps(threshold ?? 0)

      return {
        name: `Walking ${steps} steps or more`,
        more: `Walk ${steps} steps or more`,
        less: `Walk fewer than ${steps} steps`,
        nights: [`nights after ${steps} steps or more`, `nights after fewer than ${steps} steps`],
        caveat: "You may also walk more on days when you already feel well."
      }
    }
    case "workout":
      return {
        name: "Working out",
        more: "Work out during the day",
        less: "Keep some days without a workout",
        nights: ["nights after a workout", "nights after a day without one"],
        caveat: "You may also work out more on days when you already feel well."
      }
  }
}

export function getFindingName(finding: SleepFinding) {
  return finding.habit ? describeHabit(finding.habit).name : formatTagLabel(finding.tag)
}

const points = (value: number) => `${value} ${value === 1 ? "point" : "points"}`

// The range from its careful end, in whole points: "4 to 8 points".
function describeRange(finding: SleepFinding) {
  const isHigher = finding.effect > 0
  const [careful, hopeful] = (
    isHigher ? [finding.low, finding.high] : [-finding.high, -finding.low]
  ).map(Math.round)
  const [same, opposite] = isHigher ? ["higher", "lower"] : ["lower", "higher"]

  if (careful < 0) {
    return `${points(-careful)} ${opposite} to ${hopeful} ${same}`
  }

  return careful === hopeful ? points(careful) : `${careful} to ${points(hopeful)}`
}

export interface FindingText {
  title: string
  result: string
  share: string
  caveat: string
  // What an experiment on it would change.
  experiment: string
}

export function describeFinding(finding: SleepFinding): FindingText {
  const helps = finding.effect > 0
  const label = formatTagLabel(finding.tag)
  const habit = finding.habit && describeHabit(finding.habit)
  const nights = habit ? habit.nights[helps ? 0 : 1] : `nights with ${label}`
  // A habit has two sides, so its better side is always the one described.
  const describesBetter = helps || habit !== null
  const size = Math.max(1, Math.round(Math.abs(finding.effect)))
  const sharePercent = Math.round((finding.nightsWith / finding.nights) * 100)
  const share = habit && !helps ? 100 - sharePercent : sharePercent
  const title = habit
    ? helps ? habit.more : habit.less
    : `${helps ? "More" : "Fewer"} nights with ${label}`

  return {
    title,
    result: `Your sleep score was about ${points(size)} ${describesBetter ? "higher" : "lower"} on ${nights}, most likely ${describeRange(
      describesBetter && !helps ? mirror(finding) : finding
    )}.`,
    share: habit
      ? `You already do this on ${share}% of nights.`
      : `You tagged it on ${share}% of nights.`,
    caveat:
      habit?.caveat ??
      `Nights with ${label} may also differ in ways you did not tag.`,
    experiment: habit ? title : helps ? label : `No ${label}`
  }
}

// The same finding told from its other side.
function mirror(finding: SleepFinding): SleepFinding {
  return { ...finding, effect: -finding.effect, low: -finding.high, high: -finding.low }
}

// Where the range sits between the score getting worse and better by this many
// points, as shares of the whole width for the drawing beside the text.
const DRAWN_POINTS = 12

export function getRangeShares(finding: SleepFinding) {
  const shown = finding.habit && finding.effect < 0 ? mirror(finding) : finding
  const share = (value: number) =>
    Math.round(
      ((Math.min(Math.max(value, -DRAWN_POINTS), DRAWN_POINTS) + DRAWN_POINTS) /
        (2 * DRAWN_POINTS)) * 100
    )

  return { low: share(shown.low), effect: share(shown.effect), high: share(shown.high) }
}

// The shares come from 1,800 made-up histories with a known answer: about 9 in
// 10 findings of the first kind were real, and about half of the second.
// sleepSummary.test.ts guards the first.
export const supportTexts = {
  high: {
    label: "Well supported",
    meaning: "In tests with made-up data, about 9 in 10 findings like this were real."
  },
  medium: {
    label: "Only a hint",
    meaning:
      "In tests with made-up data, about half of such hints were chance. Try it before you trust it."
  }
}

export function describeShortly(finding: SleepFinding) {
  const size = Math.max(1, Math.round(Math.abs(finding.effect)))

  return `about ${points(size)} ${finding.effect > 0 ? "higher" : "lower"}, ${supportTexts[
    finding.confidence === "high" ? "high" : "medium"
  ].label.toLowerCase()}`
}

export function describeNoDifference(finding: SleepFinding) {
  const most = Math.max(1, Math.ceil(Math.max(Math.abs(finding.low), Math.abs(finding.high))))

  return `at most ${points(most)} either way`
}
