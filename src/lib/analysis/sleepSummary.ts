import type { DailyMetricRow, TagEntryRow } from "../db/types"
import { getHabitKey, getHabits, toHabitEntries, toHabitTag, type Habit } from "./habits"
import { groupTagsByName } from "./shared"
import type { ConfidenceLevel } from "./stats"
import {
  DAY_BEFORE_SUFFIX,
  calculateTagEffects,
  calculateTagEffectsMemoized,
  modelPValue,
  pooledSteadyStateAssessments,
  shiftDate,
  type TagEffect,
  type TagEffectsModel
} from "./tagEffects"

// What the Summary page says about one tag or habit and the sleep score.
export interface SleepFinding {
  // The tag's own name, or a habit tag (see getHabitKey).
  tag: string
  habit: Habit | null
  // Points per night with it instead of without it, when done regularly.
  effect: number
  // Where the real value lies 95% of the time, as far as the nights tell.
  low: number
  high: number
  confidence: ConfidenceLevel
  nightsWith: number
  nights: number
  // Points the average night could still gain, counted from the careful end
  // of the range: always doing what helps, never what costs.
  possibleGain: number
}

// A tag or habit that nearly always comes together with others, so the nights
// cannot tell whose effect it is.
export interface InseparableFactor {
  tag: string
  habit: Habit | null
  // Names as the analysis knows them: tags, habit tags, or "Mondays". Those of
  // the day before end in DAY_BEFORE_SUFFIX.
  from: string[]
}

export interface SleepSummary {
  // High confidence first, then the largest possible gain.
  findings: SleepFinding[]
  // Tags and habits whose whole range is too small to notice.
  noDifference: SleepFinding[]
  // Tags and habits the nights cannot decide yet.
  unclear: SleepFinding[]
  inseparable: InseparableFactor[]
  // Scored nights, and how many the analysis needs at least.
  nights: number
  nightsNeeded: number
  habitNights: number
  // False when the tags cover too little of the history to hold them constant
  // while comparing the habits.
  habitsHoldTags: boolean
}

// A difference of 3 points is less than half of what the score usually moves
// from one night to the next.
export const NOTICEABLE_POINTS = 3
export const NIGHTS_NEEDED = 60
// A habit that nearly repeats a tag says the same thing twice, so the tag,
// which the person chose, speaks for both.
const SAME_THING_CORRELATION = 0.6
// The tags join the habit analysis when they cover at least this much of the
// history. Otherwise most nights would be lost to hold them constant.
const MIN_TAGGED_SPAN_SHARE = 0.5

function correlation(nights: string[], first: Set<string>, second: Set<string>) {
  let both = 0
  let onlyFirst = 0
  let onlySecond = 0

  for (const date of nights) {
    if (first.has(date) && second.has(date)) both += 1
    else if (first.has(date)) onlyFirst += 1
    else if (second.has(date)) onlySecond += 1
  }

  const a = both + onlyFirst
  const b = both + onlySecond
  const spread = Math.sqrt(a * (nights.length - a) * b * (nights.length - b))

  return spread === 0 ? 0 : (both * nights.length - a * b) / spread
}

function fitHabits(
  metrics: DailyMetricRow[],
  tags: TagEntryRow[],
  habits: Habit[]
): { model: TagEffectsModel | null; withTags: boolean } {
  const scored = metrics.filter((night) => night.sleepScore != null)
  // The model starts on the first night with an entry, where tags begin.
  const first = tags.reduce((date, tag) => (tag.date < date ? tag.date : date), "9999")
  const last = tags.reduce((date, tag) => (tag.date > date ? tag.date : date), "")
  const tagged = scored.filter((night) => night.date >= first && night.date <= last)
  const withTags = tagged.length >= Math.max(NIGHTS_NEEDED, scored.length * MIN_TAGGED_SPAN_SHARE)
  // The model looks at a night and the one before it. An unknown one would
  // count as a night without the habit.
  const isKnown = (date: string) => habits.every((habit) => habit.knownDates.has(date))
  const nights = (withTags ? tagged : scored).filter(
    (night) => isKnown(night.date) && isKnown(shiftDate(night.date, -1))
  )
  const entries = [...toHabitEntries(habits), ...(withTags ? tags : [])]

  return { model: calculateTagEffects(nights, entries, "sleepScore"), withTags }
}

// The distance from an estimate, in standard errors, that holds the real
// value 95% of the time under this model's errors.
function findCriticalValue(model: TagEffectsModel) {
  let low = 1
  let high = 20

  for (let step = 0; step < 40; step += 1) {
    const middle = (low + high) / 2

    if ((modelPValue(model, middle) ?? 0) > 0.05) low = middle
    else high = middle
  }

  return high
}

// The plain difference between nights with and without it, before anything is
// held constant.
function plainDifference(metrics: DailyMetricRow[], dates: Set<string>) {
  const sums = { on: 0, off: 0, onCount: 0, offCount: 0 }

  for (const { date, sleepScore } of metrics) {
    if (sleepScore == null) continue
    if (dates.has(date)) {
      sums.on += sleepScore
      sums.onCount += 1
    } else {
      sums.off += sleepScore
      sums.offCount += 1
    }
  }

  return sums.onCount && sums.offCount
    ? sums.on / sums.onCount - sums.off / sums.offCount
    : 0
}

// Ranks what moves the sleep score, from the tags and from what Oura records
// by itself. Expects the same paired nights and shifted tags as the Insights
// models. Every tag and habit is one test in a single corrected family, since
// the page shows the winners of a search over all of them.
export function calculateSleepSummary(
  metrics: DailyMetricRow[],
  tags: TagEntryRow[]
): SleepSummary {
  const scoredDates = metrics
    .filter((night) => night.sleepScore != null)
    .map((night) => night.date)
  const summary: SleepSummary = {
    findings: [],
    noDifference: [],
    unclear: [],
    inseparable: [],
    nights: scoredDates.length,
    nightsNeeded: NIGHTS_NEEDED,
    habitNights: 0,
    habitsHoldTags: true
  }

  if (scoredDates.length < NIGHTS_NEEDED) {
    return summary
  }

  const tagDates = groupTagsByName(tags)
  const habits = getHabits(metrics).filter((habit) =>
    [...tagDates.values()].every(
      (dates) =>
        Math.abs(correlation(scoredDates, habit.dates, dates)) < SAME_THING_CORRELATION
    )
  )
  const tagModel = calculateTagEffectsMemoized(metrics, tags, "sleepScore")
  const habitFit = habits.length > 0 ? fitHabits(metrics, tags, habits) : null
  const fullHabitModel = habitFit?.model ?? null
  const habitModel = fullHabitModel && {
    ...fullHabitModel,
    effects: new Map(
      [...fullHabitModel.effects].filter(([tag]) => getHabitKey(tag) !== null)
    )
  }
  const assessments = pooledSteadyStateAssessments([tagModel, habitModel])

  summary.habitNights = habitModel?.modeledDays ?? 0
  summary.habitsHoldTags = tags.length === 0 || (habitFit?.withTags ?? true)

  const addFindings = (
    model: TagEffectsModel,
    findHabit: (tag: string) => Habit | null,
    findDates: (tag: string) => Set<string>
  ) => {
    const critical = findCriticalValue(model)

    for (const effect of model.effects.values()) {
      const finding = toFinding(effect, critical)

      if (finding) {
        const dates = findDates(effect.tag)
        const plain = plainDifference(metrics, dates)
        // The model may only refine a plain difference, not turn a clear one
        // around: that is how a tag looks that stands in for another cause.
        const disagrees =
          Math.abs(plain) >= 1 && Math.sign(plain) !== Math.sign(finding.effect)

        addFinding({
          ...finding,
          habit: findHabit(effect.tag),
          confidence: disagrees ? "low" : finding.confidence
        })
      } else if (effect.confoundedWith.length > 0) {
        summary.inseparable.push({
          tag: effect.tag,
          habit: findHabit(effect.tag),
          // The same name for the day before adds nothing to the name itself.
          from: [...new Set(effect.confoundedWith)].filter(
            (name) =>
              !name.endsWith(DAY_BEFORE_SUFFIX) ||
              !effect.confoundedWith.includes(name.slice(0, -DAY_BEFORE_SUFFIX.length))
          )
        })
      }
    }

    function toFinding(
      { tag, daysWithTag, steadyStateEffect, steadyStateStandardError, steadyStateTestEffect }: TagEffect,
      criticalValue: number
    ) {
      const assessment = assessments.get(`sleepScore:${tag}`)

      if (steadyStateEffect === null || steadyStateStandardError === null) {
        return null
      }

      const center = steadyStateTestEffect ?? steadyStateEffect
      const margin = criticalValue * steadyStateStandardError
      const [low, high] = [center - margin, center + margin]
      const share = daysWithTag / model.modeledDays
      const careful = Math.max(0, steadyStateEffect > 0 ? low : -high)

      return {
        tag,
        // Shrunk a little toward zero, so never outside its own range.
        effect: Math.min(Math.max(steadyStateEffect, low), high),
        low,
        high,
        confidence: assessment?.level ?? ("low" as const),
        nightsWith: daysWithTag,
        nights: model.modeledDays,
        possibleGain: careful * (steadyStateEffect > 0 ? 1 - share : share)
      }
    }
  }

  const addFinding = (finding: SleepFinding) => {
    if (finding.confidence !== "low") {
      summary.findings.push(finding)
    } else if (finding.low > -NOTICEABLE_POINTS && finding.high < NOTICEABLE_POINTS) {
      summary.noDifference.push(finding)
    } else {
      summary.unclear.push(finding)
    }
  }

  if (tagModel) {
    addFindings(tagModel, () => null, (tag) => tagDates.get(tag) ?? new Set())
  }

  if (habitModel) {
    const habitByTag = new Map(habits.map((habit) => [toHabitTag(habit.key), habit]))

    addFindings(
      habitModel,
      (tag) => habitByTag.get(tag) ?? null,
      (tag) => habitByTag.get(tag)?.dates ?? new Set()
    )
  }

  const rank = (finding: SleepFinding) => (finding.confidence === "high" ? 0 : 1)

  summary.findings.sort(
    (left, right) =>
      rank(left) - rank(right) ||
      right.possibleGain - left.possibleGain ||
      Math.abs(right.effect) - Math.abs(left.effect)
  )

  return summary
}

let memo: { metrics: DailyMetricRow[]; tags: TagEntryRow[]; summary: SleepSummary } | null = null

// The last summary when it belongs to exactly this data, so returning to the
// page shows it at once.
export function peekSleepSummary(metrics: DailyMetricRow[], tags: TagEntryRow[]) {
  return memo?.metrics === metrics && memo.tags === tags ? memo.summary : null
}

export function calculateSleepSummaryMemoized(
  metrics: DailyMetricRow[],
  tags: TagEntryRow[]
) {
  const summary = peekSleepSummary(metrics, tags) ?? calculateSleepSummary(metrics, tags)

  memo = { metrics, tags, summary }
  return summary
}
