import type { DailyMetricRow, TagEntryRow } from "../db/types"
import { groupTagsByName } from "./shared"

// What was different in one week, and what was the usual ups and downs.
//
// Every 7-night average moves on its own, so a week is judged against how much
// this person's weeks before it differed from each other, not against an
// average alone. Weeks of 7 nights always hold the same weekdays, and a week
// average also carries the runs of good and bad nights that single nights
// would hide.

export type WeekMetricKey =
  | "sleepScore"
  | "totalSleepMinutes"
  | "bedtimeStartHour"
  | "restingHeartRate"
  | "averageHrv"
  | "steps"

export const weekMetricKeys: WeekMetricKey[] = [
  "sleepScore", "totalSleepMinutes", "bedtimeStartHour", "restingHeartRate", "averageHrv", "steps"
]

// "changed" still stands out after counting that several numbers were looked
// at, "maybe" only on its own, and "usual" lies where most weeks do.
export type WeekVerdict = "changed" | "maybe" | "usual"

export interface WeekValue {
  key: WeekMetricKey
  value: number
  usual: number
  // Where 19 of 20 weeks like the ones before would land.
  low: number
  high: number
  verdict: WeekVerdict
}

export interface WeekTag {
  tag: string
  nights: number
  // The fewest and the most nights in any of the weeks before.
  fewest: number
  most: number
}

export interface WeekStory {
  start: string
  end: string
  // How many weeks before it are the measure, and for the tags how many of
  // them lie after the first tag.
  weeksBefore: number
  tagWeeksBefore: number
  values: WeekValue[]
  // Tags on more or fewer nights than in every week before.
  tags: WeekTag[]
}

export const MAX_WEEKS_BEFORE = 12
export const MIN_WEEKS_BEFORE = 6
const MIN_NIGHTS_PER_WEEK = 4
const MAX_WEEK_TAGS = 3

const toDay = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000)
const toDate = (day: number) => new Date(day * 86_400_000).toISOString().slice(0, 10)

// Two-sided p-value of Student's t, in the closed form for whole degrees of
// freedom.
export function studentPValue(t: number, degrees: number) {
  const angle = Math.atan(Math.abs(t) / Math.sqrt(degrees))
  const cos = Math.cos(angle)
  const isOdd = degrees % 2 === 1
  let term = isOdd ? cos : 1
  let sum = degrees === 1 ? 0 : term

  for (let step = isOdd ? 3 : 2; step < degrees; step += 2) {
    term *= ((step - 1) / step) * cos * cos
    sum += term
  }

  const inside = Math.sin(angle) * sum

  return 1 - (isOdd ? (2 / Math.PI) * (angle + inside) : inside)
}

function findStudentEdge(degrees: number) {
  let low = 1
  let high = 13

  for (let step = 0; step < 40; step += 1) {
    const middle = (low + high) / 2

    if (studentPValue(middle, degrees) > 0.05) low = middle
    else high = middle
  }

  return high
}

function weekAverage(values: Map<number, number>, lastDay: number) {
  const week = Array.from({ length: 7 }, (_, back) => values.get(lastDay - back)).filter(
    (value) => value !== undefined
  )

  return week.length < MIN_NIGHTS_PER_WEEK
    ? null
    : week.reduce((sum, value) => sum + value, 0) / week.length
}

// The last days of the 7-night weeks that can be told about, newest first.
export function getStoryWeeks(metrics: DailyMetricRow[]): string[] {
  const scored = metrics.filter((day) => day.sleepScore != null).map((day) => toDay(day.date))

  if (scored.length === 0) return []

  const last = scored.reduce((latest, day) => Math.max(latest, day))
  const first = scored.reduce((earliest, day) => Math.min(earliest, day))
  const count = Math.floor((last - first + 1) / 7) - MIN_WEEKS_BEFORE

  return Array.from({ length: Math.max(0, count) }, (_, back) => toDate(last - 7 * back))
}

export function tellWeek(
  metrics: DailyMetricRow[],
  tags: TagEntryRow[],
  end: string
): WeekStory {
  const lastDay = toDay(end)
  const newestDay = metrics.reduce((latest, day) => Math.max(latest, toDay(day.date)), 0)
  const values: (WeekValue & { pValue: number })[] = []
  let weeksBefore = 0

  for (const key of weekMetricKeys) {
    const byDay = new Map<number, number>()

    for (const metric of metrics) {
      const day = toDay(metric.date)
      const value = metric[key]

      // An export made during the day holds only the steps up to then.
      if (value != null && !(key === "steps" && day === newestDay)) byDay.set(day, value)
    }

    const value = weekAverage(byDay, lastDay)
    const before = Array.from({ length: MAX_WEEKS_BEFORE }, (_, back) =>
      weekAverage(byDay, lastDay - 7 * (back + 1))
    ).filter((average) => average !== null)

    if (value === null || before.length < MIN_WEEKS_BEFORE) continue

    const usual = before.reduce((sum, average) => sum + average, 0) / before.length
    const spread = Math.sqrt(
      before.reduce((sum, average) => sum + (average - usual) ** 2, 0) / (before.length - 1)
    )

    if (spread === 0) continue
    weeksBefore = Math.max(weeksBefore, before.length)

    // The usual value is itself only an estimate from these weeks.
    const error = spread * Math.sqrt(1 + 1 / before.length)
    const edge = findStudentEdge(before.length - 1) * error

    values.push({
      key,
      value,
      usual,
      low: usual - edge,
      high: usual + edge,
      verdict: "usual",
      pValue: studentPValue((value - usual) / error, before.length - 1)
    })
  }

  // Holm's correction: among six numbers one often looks odd by chance.
  const ranked = [...values].sort((left, right) => left.pValue - right.pValue)
  let stillClear = true

  ranked.forEach((item, index) => {
    stillClear &&= item.pValue * (ranked.length - index) <= 0.05
    if (item.pValue <= 0.05) item.verdict = stillClear ? "changed" : "maybe"
  })

  return {
    start: toDate(lastDay - 6),
    end,
    weeksBefore,
    values: values.map(({ pValue: _, ...value }) => value),
    ...findUnusualTags(tags, lastDay)
  }
}

function findUnusualTags(
  tags: TagEntryRow[],
  lastDay: number
): Pick<WeekStory, "tags" | "tagWeeksBefore"> {
  const firstTagDay = tags.reduce((first, tag) => Math.min(first, toDay(tag.date)), Infinity)
  const weeksBefore = Math.max(
    0,
    Math.min(MAX_WEEKS_BEFORE, Math.floor((lastDay - 6 - firstTagDay) / 7))
  )
  const counted = [...groupTagsByName(tags)].map(([tag, dates]) => {
    const days = new Set([...dates].map(toDay))
    const count = (end: number) =>
      Array.from({ length: 7 }, (_, back) => end - back).filter((day) => days.has(day)).length
    const before = Array.from({ length: weeksBefore }, (_, back) =>
      count(lastDay - 7 * (back + 1))
    )

    return { tag, nights: count(lastDay), fewest: Math.min(...before), most: Math.max(...before) }
  })

  // A week without any tag most likely was not tagged at all.
  if (weeksBefore < MIN_WEEKS_BEFORE || counted.every((item) => item.nights === 0)) {
    return { tags: [], tagWeeksBefore: weeksBefore }
  }

  const distance = (item: WeekTag) => Math.max(item.nights - item.most, item.fewest - item.nights)

  return {
    tags: counted
      .filter((item) => distance(item) > 0)
      .sort((left, right) => distance(right) - distance(left) || right.nights - left.nights)
      .slice(0, MAX_WEEK_TAGS),
    tagWeeksBefore: weeksBefore
  }
}
