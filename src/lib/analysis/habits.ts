import type { DailyMetricRow, TagEntryRow } from "../db/types"

// Everyday choices Oura records by itself, so a person without tags gets
// answers too. Each one splits the nights in two at the person's own usual
// value, and is then analyzed like a tag.
export type HabitKey = "earlyBedtime" | "regularBedtime" | "steps" | "workout"

export interface Habit {
  key: HabitKey
  // The clock hour or step count that splits the nights, null without one.
  threshold: number | null
  dates: Set<string>
  // Nights where Oura recorded enough to tell.
  knownDates: Set<string>
}

// A habit only takes part when Oura recorded it on nearly every night, since
// the analysis then drops the nights without it.
const MIN_KNOWN_SHARE = 0.8
// Nights before a night that say what bedtime is usual around then.
const REGULAR_WINDOW_NIGHTS = 14
const MIN_REGULAR_NIGHTS = 7
export const REGULAR_BEDTIME_HOURS = 0.5
// Starts with a character nobody can type, so a tag someone named "habit:steps"
// stays a tag.
const habitTagPrefix = "\u0000habit:"

export const toHabitTag = (key: HabitKey) => `${habitTagPrefix}${key}`

export function getHabitKey(tag: string) {
  return tag.startsWith(habitTagPrefix)
    ? (tag.slice(habitTagPrefix.length) as HabitKey)
    : null
}

function median(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)

  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2
}

// Expects nights paired with the day before (pairNightsWithPreviousDay), so
// steps and workouts are those of the day that led to the night.
export function getHabits(metrics: DailyMetricRow[]): Habit[] {
  // Also nights without a score, whose habits still matter for the next one.
  const nights = [...metrics].sort((left, right) => left.date.localeCompare(right.date))
  const scoredNights = nights.filter((night) => night.sleepScore != null)

  const split = (
    key: HabitKey,
    threshold: number | null,
    isOn: (night: DailyMetricRow, index: number) => boolean | null
  ): Habit[] => {
    const habit: Habit = { key, threshold, dates: new Set(), knownDates: new Set() }

    nights.forEach((night, index) => {
      const on = isOn(night, index)

      if (on !== null) habit.knownDates.add(night.date)
      if (on) habit.dates.add(night.date)
    })

    const known = scoredNights.filter((night) => habit.knownDates.has(night.date)).length

    return known > 0 && known >= scoredNights.length * MIN_KNOWN_SHARE ? [habit] : []
  }

  const bedtimes = scoredNights.flatMap((night) => night.bedtimeStartHour ?? [])
  const steps = scoredNights.flatMap((night) => night.steps ?? [])
  // Rounded to what a person would aim for: a quarter of an hour, 500 steps.
  const usualBedtime = bedtimes.length > 0 ? Math.round(median(bedtimes) * 4) / 4 : 0
  const usualSteps = steps.length > 0 ? Math.round(median(steps) / 500) * 500 : 0

  return [
    ...split("earlyBedtime", usualBedtime, (night) =>
      night.bedtimeStartHour == null ? null : night.bedtimeStartHour < usualBedtime
    ),
    ...split("regularBedtime", null, (night, index) => {
      const before = nights
        .slice(Math.max(0, index - REGULAR_WINDOW_NIGHTS), index)
        .flatMap((other) => other.bedtimeStartHour ?? [])

      return night.bedtimeStartHour == null || before.length < MIN_REGULAR_NIGHTS
        ? null
        : Math.abs(night.bedtimeStartHour - median(before)) <= REGULAR_BEDTIME_HOURS
    }),
    ...split("steps", usualSteps, (night) =>
      night.steps == null ? null : night.steps >= usualSteps
    ),
    // Oura has no row for a day without a workout until one is imported.
    ...split("workout", null, (night) =>
      night.workoutCount == null ? null : night.workoutCount > 0
    )
  ]
}

export function toHabitEntries(habits: Habit[]): TagEntryRow[] {
  return habits.flatMap((habit) =>
    [...habit.dates].map((date) => ({
      id: `${toHabitTag(habit.key)}:${date}`,
      date,
      tag: toHabitTag(habit.key),
      comment: null,
      sourceUpdatedAt: null,
      syncedAt: ""
    }))
  )
}
