// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import type { TagEffectsModel } from "../lib/analysis/tagEffects"
import type { DailyMetricRow, TagEntryRow } from "../lib/db/types"
import { mountComponent } from "../ui/component"

const cachedModel = { metric: "sleepScore" } as unknown as TagEffectsModel
const discoveryModels: unknown[] = []

// The model fits are cached for the first dataset and still computing for
// the second; idle work never runs, so the view stays mid-recompute.
vi.mock("./deferToIdle", () => ({ deferToIdle: () => undefined }))
vi.mock("../lib/analysis/tagEffects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/analysis/tagEffects")>()),
  peekTagEffects: (metrics: DailyMetricRow[]) =>
    metrics.length === 1 ? cachedModel : undefined
}))
vi.mock("../lib/analysis/correlations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/analysis/correlations")>()),
  calculateTagCorrelations: () => [{ tag: "Sauna" }],
  getTagDiscoveries: () => [{ tag: "Sauna", reason: "new", daysWithTag: 2 }]
}))
vi.mock("../lib/analysis/insightRanking", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/analysis/insightRanking")>()),
  getAdjustedTagInsights: () => ({ rewarding: [], concerning: [] }),
  getDiscoveryImpact: (
    _correlation: unknown,
    models: Record<string, TagEffectsModel | null>
  ) => {
    discoveryModels.push(models.sleepScore)
    return null
  }
}))

const { createInsightsView } = await import("./insightsView")

function day(date: string) {
  return { date } as DailyMetricRow
}

afterEach(() => {
  discoveryModels.length = 0
})

describe("insights discoveries", () => {
  it("drops the previous data's model effects while new fits compute", async () => {
    const entries: TagEntryRow[] = []
    const base = {
      analysisEntries: entries,
      selectedInsightKey: "",
      setSelectedInsightKey: () => undefined
    }
    const first = [day("2025-01-01")]
    const view = mountComponent(
      document.createElement("div"),
      createInsightsView,
      { ...base, analysisMetrics: first, dailyMetrics: first }
    )

    expect(discoveryModels.at(-1)).toBe(cachedModel)

    const next = [day("2025-01-01"), day("2025-01-02")]
    view.update({ ...base, analysisMetrics: next, dailyMetrics: next })
    await Promise.resolve()

    expect(discoveryModels.at(-1)).toBeNull()
    view.destroy()
  })
})
