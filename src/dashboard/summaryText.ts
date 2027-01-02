import { getHabitKey, type Habit, type HabitKey } from "../lib/analysis/habits"
import type { InseparableFactor, SleepFinding } from "../lib/analysis/sleepSummary"
import { DAY_BEFORE_SUFFIX } from "../lib/analysis/tagEffects"
import { formatConfounders, formatTagLabel } from "./tagLabels"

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

export function getFindingName(finding: Pick<SleepFinding, "tag" | "habit">) {
  return finding.habit ? describeHabit(finding.habit).name : formatTagLabel(finding.tag)
}

const habitShortNames: Record<HabitKey, string> = {
  earlyBedtime: "an early bedtime",
  regularBedtime: "a steady bedtime",
  steps: "many steps",
  workout: "a workout"
}

export function describeInseparable({ from }: InseparableFactor) {
  const names = formatConfounders(from, (label) => {
    const suffix = label.endsWith(DAY_BEFORE_SUFFIX) ? DAY_BEFORE_SUFFIX : ""
    const tag = suffix ? label.slice(0, -suffix.length) : label
    const key = getHabitKey(tag)

    return `${key ? habitShortNames[key] : formatTagLabel(tag)}${suffix}`
  })

  return `cannot be told apart from ${names}`
}

const points = (value: number) => `${value} ${value === 1 ? "point" : "points"}`

// "about 5 points", and never a whole point for an effect that rounds to none.
function describeSize({ effect }: SleepFinding) {
  const size = Math.round(Math.abs(effect))

  return size === 0 ? "less than 1 point" : `about ${points(size)}`
}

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
  const shown = describesBetter && !helps ? mirror(finding) : finding
  // A range of "0 to 0 points" would only repeat the size.
  const range =
    Math.max(Math.abs(finding.low), Math.abs(finding.high)) < 0.5
      ? ""
      : ` Most likely ${describeRange(shown)}.`
  const sharePercent = Math.round((finding.nightsWith / finding.nights) * 100)
  const share = habit && !helps ? 100 - sharePercent : sharePercent
  const title = habit
    ? helps ? habit.more : habit.less
    : `${helps ? "More" : "Fewer"} nights with ${label}`

  return {
    title,
    // The effect adds up the same night and the next one, so it must not read
    // as what one night with it scores.
    result: `${nights[0].toLocaleUpperCase()}${nights.slice(1)} go with a sleep score ${describeSize(finding)} ${describesBetter ? "higher" : "lower"}, counting that night and the next.${range}`,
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
  return `${describeSize(finding)} ${finding.effect > 0 ? "higher" : "lower"}, ${supportTexts[
    finding.confidence === "high" ? "high" : "medium"
  ].label.toLowerCase()}`
}

export function describeNoDifference(finding: SleepFinding) {
  const most = Math.max(1, Math.ceil(Math.max(Math.abs(finding.low), Math.abs(finding.high))))

  return `at most ${points(most)} either way`
}
