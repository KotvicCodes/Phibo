// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { calculateExploreConfidenceMemoized } from "../lib/analysis/exploreConfidence"
import {
  calculateInsightConfidenceMemoized,
  createInsightConfidenceJob
} from "../lib/analysis/insightConfidence"
import { calculateTagEffectsMemoized } from "../lib/analysis/tagEffects"
import type { DailyMetricRow, TagEntryRow } from "../lib/db/types"
import { mountComponent, type Component } from "../ui/component"
import { createExploreView } from "./exploreView"
import { createInsightsView } from "./insightsView"
import { createOptimalView } from "./optimalView"
import { exploreTagsSettingKey } from "./storedSettings"
import { createSummaryView } from "./summaryView"

const idle = vi.hoisted(() => [] as (() => void)[])
vi.mock("./deferToIdle", () => ({ deferToIdle: (run: () => void) => idle.push(run) }))
vi.mock("../lib/analysis/tagEffects", async (original) => ({
  ...await original<typeof import("../lib/analysis/tagEffects")>(),
  peekTagEffects: () => undefined, calculateTagEffectsMemoized: vi.fn(() => null)
}))
vi.mock("../lib/analysis/exploreConfidence", async (original) => ({
  ...await original<typeof import("../lib/analysis/exploreConfidence")>(),
  peekExploreConfidence: () => undefined, calculateExploreConfidenceMemoized: vi.fn(() => new Map())
}))
vi.mock("../lib/analysis/insightConfidence", async (original) => ({
  ...await original<typeof import("../lib/analysis/insightConfidence")>(),
  peekInsightConfidence: () => undefined,
  createInsightConfidenceJob: vi.fn(() => ({ run: () => ({ results: new Map(), familySize: 0 }) })),
  calculateInsightConfidenceMemoized: vi.fn(() => ({ results: new Map(), familySize: 0 }))
}))

const metrics: DailyMetricRow[] = ["2025-01-01", "2025-01-02"].map((date) => ({
  date, sleepScore: 75, readinessScore: 70, activityScore: 80,
  hrvBalance: null, averageHrv: null, restingHeartRate: null,
  sleepEfficiency: null, sleepLatencyMinutes: null, deepSleepMinutes: null,
  remSleepMinutes: null, totalSleepMinutes: null, bedtimeStart: null,
  bedtimeEnd: null, sourceUpdatedAt: null, syncedAt: date
}))
const entries: TagEntryRow[] = [{
  id: "synthetic", date: "2025-01-01", tag: "Coffee", comment: null,
  source: "user", sourceUpdatedAt: null, syncedAt: "2025-01-01"
}]
const common = { analysisMetrics: metrics, dailyMetrics: metrics, analysisEntries: entries }
const factories = {
  insights: (invalidate: () => void) => createInsightsView({
    ...common, storedMetrics: metrics, today: "2025-01-10", selectedInsightKey: "", setSelectedInsightKey: vi.fn()
  }, invalidate),
  optimal: (invalidate: () => void) => createOptimalView(common, invalidate),
  explore: (invalidate: () => void) => createExploreView({
    ...common, availableTags: ["Coffee"], tagsLoaded: true, tagNightCounts: new Map(),
    showTagCounts: false, tagSortMode: "alpha", setTagSortMode: vi.fn(),
    exploreFavoriteMetrics: [], exploreHiddenMetrics: [], selectedExploreDate: "",
    hoveredExploreDate: "", openExploreImpactCategories: [], onChange: vi.fn()
  }, invalidate)
}

afterEach(() => { idle.length = 0; vi.clearAllMocks(); localStorage.clear() })

const views = ["insights", "optimal", "explore"] as const
it.each(views.flatMap((name) => [false, true].map((started) => ({ name, started }))))(
  "drops pending $name analysis when the view closes (started: $started)", ({ name, started }) => {
  localStorage.setItem(exploreTagsSettingKey, JSON.stringify(["Coffee"]))
  const invalidate = vi.fn()
  const view = factories[name](invalidate)
  view.render()
  expect(idle.length).toBeGreaterThan(0)
  if (started) {
    while (idle.length && vi.mocked(calculateTagEffectsMemoized).mock.calls.length === 0) {
      idle.shift()!()
    }
    expect(calculateTagEffectsMemoized).toHaveBeenCalled()
    vi.clearAllMocks()
  }
  view.destroy()
  while (idle.length) idle.shift()!()
  expect(calculateTagEffectsMemoized).not.toHaveBeenCalled()
  expect(calculateExploreConfidenceMemoized).not.toHaveBeenCalled()
  expect(createInsightConfidenceJob).not.toHaveBeenCalled()
  expect(calculateInsightConfidenceMemoized).not.toHaveBeenCalled()
  expect(invalidate).not.toHaveBeenCalled()
})

it.each(views)("shows the finished analysis after the last step in a live %s view", async (name) => {
  localStorage.setItem(exploreTagsSettingKey, JSON.stringify(["Coffee"]))
  const host = document.createElement("div")
  const invalidate = vi.fn()
  const mounted = mountComponent(
    host,
    (_props: null, render) => factories[name](() => { invalidate(); render() }) as unknown as Component<null>,
    null
  )
  const isComputing = () => host.textContent!.includes("Computing adjusted effects")

  if (name !== "explore") expect(isComputing()).toBe(true)
  let rendersBeforeLastStep = 0
  while (idle.length) {
    rendersBeforeLastStep = invalidate.mock.calls.length
    idle.shift()!()
    await Promise.resolve()
  }
  expect(calculateTagEffectsMemoized).toHaveBeenCalledTimes(name === "optimal" ? 3 : 2)
  expect(invalidate.mock.calls.length).toBeGreaterThan(rendersBeforeLastStep)
  expect(isComputing()).toBe(false)
  mounted.destroy()
})

it("drops a pending summary when the view closes", () => {
  const invalidate = vi.fn()
  const view = createSummaryView({
    nights: metrics, tagEntries: entries, storedMetrics: metrics, evening: "2025-01-10"
  }, invalidate)

  view.render()
  idle.shift()!()
  expect(calculateTagEffectsMemoized).toHaveBeenCalledOnce()
  view.destroy()
  while (idle.length) idle.shift()!()
  expect(calculateTagEffectsMemoized).toHaveBeenCalledOnce()
  expect(invalidate).not.toHaveBeenCalled()
})
