import { afterEach, describe, expect, it } from "vitest"
import type { TagEntryRow } from "../db/types"
import { getTagDiscoveries } from "./correlations"

const originalTimezone = process.env.TZ

afterEach(() => {
  // Assigning undefined would store the string "undefined".
  if (originalTimezone === undefined) delete process.env.TZ
  else process.env.TZ = originalTimezone
})

function sauna(date: string): TagEntryRow {
  return {
    id: date,
    date,
    tag: "sauna",
    comment: null,
    sourceUpdatedAt: null,
    syncedAt: "2026-01-01T00:00:00Z"
  }
}

const entries = ["2026-02-01", "2026-02-15", "2026-03-07"].map(sauna)

describe("discovery day thresholds across DST (#31)", () => {
  for (const timezone of ["UTC", "America/New_York", "Europe/Prague"]) {
    it(`counts 21 calendar days as neglected in ${timezone}`, () => {
      process.env.TZ = timezone

      // DST starts 2026-03-08 in New York, so the noon-to-noon span from
      // March 7 to March 28 is one hour short of 21 days.
      expect(getTagDiscoveries(entries, "2026-03-28")).toEqual([
        expect.objectContaining({ tag: "sauna", reason: "neglected" })
      ])
      expect(getTagDiscoveries(entries, "2026-03-27")).toEqual([])
    })
  }
})
