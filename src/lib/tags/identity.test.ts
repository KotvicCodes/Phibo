import { describe, expect, it } from "vitest"
import { getAvailableTags, buildExploreDays } from "../analysis/correlations"
import { groupTagsByName } from "../analysis/shared"
import type { DailyMetricRow, TagEntryRow } from "../db/types"
import { buildAllKnownTags, getEffectiveTagEntries } from "../../dashboard/tagDays"
import {
  canonicalizeTagEntries,
  matchSavedTagLabels,
  renameTagInList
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
