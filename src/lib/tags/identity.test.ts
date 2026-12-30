import { describe, expect, it } from "vitest"
import { getAvailableTags, buildExploreDays } from "../analysis/correlations"
import { groupTagsByName } from "../analysis/shared"
import type { DailyMetricRow, TagEntryRow } from "../db/types"
import { shiftDate } from "../../dashboard/format"
import { buildAllKnownTags, getEffectiveTagEntries } from "../../dashboard/tagDays"
import { calculateOptimalDay } from "../analysis/optimal"
import {
  alignTagLabels,
  buildCanonicalTagLabels,
  canonicalizeTagEntries,
  matchSavedTagLabels,
  renameTagInList,
  resolveUserTagLabel
} from "./identity"

function tag(id: string, date: string, label: string): TagEntryRow {
  return {
    id,
    date,
    tag: label,
    comment: null,
    source: "oura",
    sourceUpdatedAt: null,
    syncedAt: "2026-01-01T00:00:00Z"
  }
}

const entries = [
  tag("s1", "2026-01-01", "Sauna"),
  tag("s2", "2026-01-02", "sauna"),
  tag("s3", "2026-01-03", "SAUNA")
]

describe("case-insensitive tag identity (#20)", () => {
  it("gives analysis the same single label the management lists offer", () => {
    const effective = getEffectiveTagEntries(entries, "morning")

    expect(getAvailableTags(effective)).toEqual(["Sauna"])
    expect(buildAllKnownTags(entries, [])).toEqual(["Sauna"])
    expect(groupTagsByName(effective).get("Sauna")?.size).toBe(3)
  })

  it("matches every case variant when Explore selects the tag", () => {
    const metrics = ["2026-01-01", "2026-01-02", "2026-01-03"].map(
      (date) => ({ date }) as DailyMetricRow
    )
    const days = buildExploreDays(
      metrics,
      getEffectiveTagEntries(entries, "morning"),
      ["Sauna"]
    )

    expect(days.filter((day) => day.matches)).toHaveLength(3)
  })

  it("leaves rows that already use the canonical spelling untouched", () => {
    const canonical = canonicalizeTagEntries(entries)

    expect(canonical[0]).toBe(entries[0])
    expect(canonical.map((entry) => entry.tag)).toEqual(["Sauna", "Sauna", "Sauna"])
  })

  it("maps saved labels onto the current spelling and drops missing ones", () => {
    expect(matchSavedTagLabels(["sauna", "SAUNA", "gone"], ["Sauna", "Tea"])).toEqual([
      "Sauna"
    ])
  })
})

describe("renames carry into saved selections (#30)", () => {
  it("renames the old tag in any case instead of dropping it", () => {
    expect(renameTagInList(["Alcohol", "tea"], "alcohol", "wine")).toEqual([
      "wine",
      "tea"
    ])
  })

  it("does not list the same tag twice after a rename onto a selected tag", () => {
    expect(renameTagInList(["alcohol", "Wine"], "alcohol", "wine")).toEqual(["wine"])
  })
})

describe("saved Optimal overrides follow the display spelling", () => {
  it("moves a mixed-case saved override onto the current spelling so it still applies", () => {
    const effective = getEffectiveTagEntries(entries, "morning")
    const canonical = buildCanonicalTagLabels(effective)

    expect(alignTagLabels(["sauna", "gone", "SAUNA"], canonical)).toEqual([
      "Sauna",
      "gone"
    ])

    const metrics = Array.from({ length: 40 }, (_, index) => ({
      date: shiftDate("2026-01-01", index),
      sleepScore: 70 - (index % 4 === 0 ? 3 : 0),
      readinessScore: 70,
      activityScore: 70
    })) as DailyMetricRow[]
    const saunaEntries = getEffectiveTagEntries(
      metrics
        .filter((_, index) => index % 4 === 0)
        .map((day, index) =>
          tag(`s${index}`, day.date, index % 2 === 0 ? "Sauna" : "sauna")
        ),
      "morning"
    )
    const included = (labels: string[]) =>
      calculateOptimalDay(metrics, saunaEntries, {
        target: "sleep",
        includedTags: labels
      }).contributions.map((row) => row.tag)

    expect(included(["sauna"])).not.toContain("Sauna")
    expect(
      included(alignTagLabels(["sauna"], buildCanonicalTagLabels(saunaEntries)))
    ).toContain("Sauna")
  })
})

describe("names the user types", () => {
  it.each([
    ["Stress на роботі", "stress на роботі"],
    ["Dreams 👍", "dreams 👍"],
    ["śpiący stress", "śpiący stress"],
    ["Late-Meal", "late meal"],
    ["  LATE   meal ", "late meal"]
  ])("stores %j as %j", (typed, label) => {
    expect(resolveUserTagLabel(typed, [])).toBe(label)
  })

  it.each(["", "  ", "_", "tag_", "__"])("finds no name in %j", (typed) => {
    expect(resolveUserTagLabel(typed, [])).toBeNull()
  })

  it.each([
    ["Sleep solo", "slept alone"],
    ["MORNING SUNLIGHT", "sunrise exposure"],
    ["evening  sunlight", "sunset exposure"]
  ])("finds the tag shown as %s (#131)", (typed, stored) => {
    expect(resolveUserTagLabel(typed, ["tea", stored])).toBe(stored)
    expect(resolveUserTagLabel(typed, ["tea"])).toBe(stored)
    // A tag stored under exactly that name is still that tag.
    expect(resolveUserTagLabel(typed, [stored, typed.replace("  ", " ")])).toBe(typed.replace("  ", " "))
  })

  it("reuses the spelling of a tag that already exists", () => {
    expect(resolveUserTagLabel("sAuNa", ["Sauna"])).toBe("Sauna")
  })
})

it.each(["Stress на роботі", "Dreams 👍", "Dreams 👎"])("keeps %s typed in the picker apart from the built-in tag (#128)", (label) => {
  // Typed names are stored in lower case.
  expect(resolveUserTagLabel(label, ["stress", "dreams"])).toBe(label.toLocaleLowerCase())
})
