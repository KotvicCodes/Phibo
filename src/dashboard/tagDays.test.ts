import { describe, expect, it } from "vitest"
import {
  buildExploreDays,
  calculateExploreMetricImpacts
} from "../lib/analysis/correlations"
import { calculateTagEffects } from "../lib/analysis/tagEffects"
import { createSeededRng } from "../lib/analysis/stats"
import { isoDate, tagRow } from "../lib/analysis/testHelpers"
import type { DailyMetricRow, DeletedTagIdRow, TagEntryRow } from "../lib/db/types"
import {
  buildTagDays,
  getEffectiveTagEntries,
  pairNightsWithPreviousDay,
  reconcileSessionDeletedRows,
  reconcileTagFilter
} from "./tagDays"

function entry(id: string, tag: string, source?: "user"): TagEntryRow {
  return {
    id,
    date: "2026-11-20",
    tag,
    comment: null,
    sourceUpdatedAt: null,
    syncedAt: "2026-11-20T08:00:00Z",
    ...(source ? { source } : {})
  } as TagEntryRow
}

function row(tagEntry: TagEntryRow): DeletedTagIdRow {
  return { id: tagEntry.id, deletedAt: "2026-11-21T08:00:00Z", entry: tagEntry }
}

describe("refreshing session state after another tab's change", () => {
  it("gives a retained Oura chip the label another tab renamed it to", () => {
    const sessionRows = [row(entry("oura-1", "Tea"))]
    const tombstones = [row(entry("oura-1", "Coffee"))]

    const refreshed = reconcileSessionDeletedRows(sessionRows, [], tombstones)

    expect(refreshed.map((item) => item.entry?.tag)).toEqual(["Coffee"])
  })

  it("keeps user deletions, which have no tombstone, and drops restored or untombstoned ones", () => {
    const userRow = row(entry("user-1", "Tea", "user"))
    const restored = row(entry("user-2", "Nap", "user"))
    const goneOura = row(entry("oura-2", "Wine"))

    const refreshed = reconcileSessionDeletedRows(
      [userRow, restored, goneOura],
      [entry("user-2", "Nap", "user")],
      []
    )

    expect(refreshed).toEqual([userRow])
  })

  it("drops filter selections whose label no longer exists", () => {
    expect(
      reconcileTagFilter(
        ["Tea", "Run"],
        [entry("oura-1", "Coffee"), entry("oura-3", "Run")],
        []
      )
    ).toEqual(["Run"])
  })

  it("keeps a selection on a fully deleted label the filter still offers", () => {
    expect(
      reconcileTagFilter(["Wine"], [], [row(entry("oura-2", "Wine"))])
    ).toEqual(["Wine"])
  })
})

describe("tags lasting several days (#126)", () => {
  const vacation = { ...entry("v", "Vacation"), endDate: "2026-11-23" }

  it("count on every day of the range in both timing modes", () => {
    const dates = (mode: "morning" | "sameDay") =>
      getEffectiveTagEntries([vacation, entry("t", "Tea")], mode).map((row) => `${row.tag} ${row.date}`)

    expect(dates("morning")).toEqual([
      "Vacation 2026-11-20", "Vacation 2026-11-21", "Vacation 2026-11-22", "Vacation 2026-11-23",
      "Tea 2026-11-20"
    ])
    expect(dates("sameDay")).toEqual([
      "Vacation 2026-11-21", "Vacation 2026-11-22", "Vacation 2026-11-23", "Vacation 2026-11-24",
      "Tea 2026-11-21"
    ])
  })

  it("show on each day as the same stored tag, active or deleted", () => {
    const active = buildTagDays([vacation], [])
    expect(active.map((day) => day.date)).toEqual(["2026-11-23", "2026-11-22", "2026-11-21", "2026-11-20"])
    expect(active.every((day) => day.activeGroups[0].entries[0] === vacation)).toBe(true)
    expect(buildTagDays([], [row(vacation)]).filter((day) => day.deletedGroups.length === 1)).toHaveLength(4)
  })
})

describe("tags and daytime metrics (#48)", () => {
  // A workout on day D raises that day's activity and the sleep that follows
  // it, which Oura dates D + 1.
  const rng = createSeededRng(11)
  const workoutDays = new Set<number>()
  for (let index = 1; index < 199; index += 1) {
    if (rng() < 0.3) workoutDays.add(index)
  }
  const metrics = Array.from({ length: 200 }, (_, index) => ({
    date: isoDate(index),
    activityScore: 70 + (rng() - 0.5) * 6 + (workoutDays.has(index) ? 12 : 0),
    steps: 8000 + (workoutDays.has(index) ? 4000 : 0),
    stressHighMinutes: 60 + (workoutDays.has(index) ? 30 : 0),
    sleepScore: 75 + (rng() - 0.5) * 6 + (workoutDays.has(index - 1) ? 5 : 0)
  })) as DailyMetricRow[]
  const paired = pairNightsWithPreviousDay(metrics)

  it.each([
    ["sameDay", 0],
    ["morning", 1]
  ] as const)("finds the effect on both the day and the night with %s tagging", (mode, loggedAfter) => {
    const entries = getEffectiveTagEntries(
      [...workoutDays].map((index) => tagRow(isoDate(index + loggedAfter), "Workout")),
      mode
    )
    const impacts = calculateExploreMetricImpacts(
      buildExploreDays(paired, entries, ["Workout"])
    )
    const delta = (key: string) => impacts.find((row) => row.metric.key === key)!.delta

    expect(delta("steps")).toBe(4000)
    expect(delta("stressHighMinutes")).toBe(30)
    expect(delta("sleepScore")).toBeGreaterThan(4)

    const activity = calculateTagEffects(paired, entries, "activityScore")!.effects.get("Workout")!
    expect(activity.sameDayEffect).toBeGreaterThan(9)
    expect(Math.abs(activity.nextDayEffect!)).toBeLessThan(3)
  })

  it("keeps nights in place and gives the latest day a row of its own", () => {
    const rows = pairNightsWithPreviousDay([
      { date: "2026-03-01", sleepScore: 70, steps: 100 },
      { date: "2026-03-02", sleepScore: 80, steps: 200 },
      { date: "2026-03-05", sleepScore: 90 }
    ] as DailyMetricRow[])

    expect(rows.map((row) => [row.date, row.sleepScore, row.steps])).toEqual([
      ["2026-03-01", 70, null],
      ["2026-03-02", 80, 100],
      ["2026-03-03", null, 200],
      ["2026-03-05", 90, null]
    ])
  })
})
