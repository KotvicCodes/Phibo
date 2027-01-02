import type { WeekMetricKey, WeekStory, WeekTag, WeekValue } from "../lib/analysis/weekStory"
import { formatClock } from "./summaryText"
import { formatTagLabel } from "./tagLabels"

interface MetricText {
  name: string
  // "a {higher} sleep score", with the direction filled in.
  phrase: string
  format: (value: number) => string
  unit?: string
  higher: string
  lower: string
  // Which direction is good, if either.
  better?: "higher" | "lower"
}

const number = new Intl.NumberFormat("en")
const whole = (value: number) => String(Math.round(value))

function formatMinutes(value: number) {
  const minutes = Math.round(value)

  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

const metricTexts: Record<WeekMetricKey, MetricText> = {
  sleepScore: {
    name: "Sleep score",
    phrase: "a {} sleep score",
    format: whole,
    higher: "higher",
    lower: "lower",
    better: "higher"
  },
  totalSleepMinutes: {
    name: "Time asleep",
    phrase: "{} sleep",
    format: formatMinutes,
    higher: "longer",
    lower: "shorter",
    better: "higher"
  },
  bedtimeStartHour: {
    name: "Bedtime",
    phrase: "{} bedtimes",
    format: formatClock,
    higher: "later",
    lower: "earlier"
  },
  restingHeartRate: {
    name: "Resting heart rate",
    phrase: "a {} resting heart rate",
    // A whole beat is a large part of the usual range.
    format: (value) => value.toFixed(1),
    unit: " bpm",
    higher: "higher",
    lower: "lower",
    better: "lower"
  },
  averageHrv: {
    name: "Heart rate variability",
    phrase: "{} heart rate variability",
    format: whole,
    unit: " ms",
    higher: "higher",
    lower: "lower",
    better: "higher"
  },
  steps: {
    name: "Steps",
    phrase: "{} steps",
    format: (value) => number.format(Math.round(value / 100) * 100),
    higher: "more",
    lower: "fewer"
  }
}

const getDirection = (item: WeekValue) => (item.value > item.usual ? "higher" : "lower")

export interface WeekValueText {
  name: string
  value: string
  usual: string
  verdict: string
  // Only a clear change is worth a color.
  tone: "good" | "bad" | "plain"
}

export function describeWeekValue(item: WeekValue): WeekValueText {
  const text = metricTexts[item.key]
  const direction = getDirection(item)
  const unit = text.unit ?? ""
  const low = item.key === "bedtimeStartHour" ? item.low : Math.max(0, item.low)
  const high = item.key === "sleepScore" ? Math.min(100, item.high) : item.high

  return {
    name: text.name,
    value: text.format(item.value) + unit,
    usual: `usually ${text.format(low)} to ${text.format(high)}${unit}`,
    verdict:
      item.verdict === "usual"
        ? "As usual"
        : `${item.verdict === "changed" ? "Clearly" : "Maybe"} ${text[direction]}`,
    tone:
      item.verdict !== "changed" || !text.better
        ? "plain"
        : text.better === direction
          ? "good"
          : "bad"
  }
}

const listWords = (words: string[]) =>
  words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`

// The week in one or two sentences, never more certain than its numbers.
export function describeWeek({ values }: WeekStory) {
  const tell = (verdict: WeekValue["verdict"]) =>
    values
      .filter((item) => item.verdict === verdict)
      .map((item) => {
        const text = metricTexts[item.key]

        return text.phrase.replace("{}", text[getDirection(item)])
      })
  const [changed, maybe] = [tell("changed"), tell("maybe")]

  if (changed.length + maybe.length === 0) {
    return "An ordinary week. Nothing moved beyond your usual ups and downs."
  }

  return [
    changed.length > 0 && `Clearly different: ${listWords(changed)}.`,
    maybe.length > 0 && `Maybe different, or just chance: ${listWords(maybe)}.`,
    changed.length + maybe.length < values.length && "The rest was as usual."
  ]
    .filter(Boolean)
    .join(" ")
}

const nights = (count: number) => `${count} ${count === 1 ? "night" : "nights"}`

export function describeWeekTag({ tag, nights: count, fewest, most }: WeekTag, weeksBefore: number) {
  return {
    name: `${count > most ? "More" : "Less"} ${formatTagLabel(tag)}`,
    detail: `${count === 0 ? "Not once" : nights(count)}. In the ${weeksBefore} weeks before, ${
      count > most ? `at most ${most}` : `at least ${fewest}`
    } a week.`
  }
}
