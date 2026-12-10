// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ConfidenceLevel } from "../lib/analysis/stats"
import type { DailyMetricRow, TagEntryRow } from "../lib/db/types"
import { mountComponent } from "../ui/component"
import { exploreTagsSettingKey } from "./storedSettings"

const state = vi.hoisted(() => ({ idle: [] as (() => void)[], level: "high" as ConfidenceLevel, effect: -3 }))
vi.mock("./deferToIdle", () => ({ deferToIdle: (run: () => void) => state.idle.push(run) }))
vi.mock("../lib/analysis/tagEffects", async (original) => ({
  ...await original<typeof import("../lib/analysis/tagEffects")>(),
  peekTagEffects: () => ({}),
  combinedGuardedSameDayEffectWithSe: () => ({ effect: state.effect, standardError: null }),
  weakestTagSupport: () => null
}))
vi.mock("../lib/analysis/exploreConfidence", async (original) => ({
  ...await original<typeof import("../lib/analysis/exploreConfidence")>(),
  peekExploreConfidence: () => undefined,
  calculateExploreConfidenceMemoized: () => new Map([["sleepScore", { level: state.level }]])
}))
const { createExploreView } = await import("./exploreView")

function setup() {
  localStorage.setItem(exploreTagsSettingKey, JSON.stringify(["Coffee"]))
  const host = document.createElement("div")
  const metrics = [
    { date: "2025-01-01", sleepScore: 80 },
    { date: "2025-01-02", sleepScore: 75 }
  ] as DailyMetricRow[]
  const entries = [{ id: "synthetic", date: "2025-01-01", tag: "Coffee" }] as TagEntryRow[]
  const mounted = mountComponent(host, createExploreView, {
    analysisMetrics: metrics, dailyMetrics: metrics, analysisEntries: entries,
    availableTags: ["Coffee"], tagsLoaded: true, tagNightCounts: new Map(),
    showTagCounts: false, tagSortMode: "alpha", setTagSortMode: vi.fn(),
    exploreFavoriteMetrics: [], exploreHiddenMetrics: [], selectedExploreDate: "",
    hoveredExploreDate: "", openExploreImpactCategories: [], onChange: vi.fn()
  })
  const adjusted = () => host.querySelector(".explore-adjusted-value strong")?.textContent
  return { mounted, adjusted }
}
afterEach(() => { state.idle.length = 0; state.effect = -3; localStorage.clear() })

describe("adjusted score confidence guard", () => {
  it.each(["medium", "high"] as const)("withholds an opposite effect while confidence is pending, then hides a %s conflict", async (level) => {
    state.level = level
    const { mounted, adjusted } = setup()
    try {
      expect(adjusted()).toBe("...")
      state.idle.shift()!(); await Promise.resolve()
      expect(adjusted()).toBe("n/a")
    } finally { mounted.destroy() }
  })
  it("shows the model effect after low observed confidence resolves", async () => {
    state.level = "low"
    const { mounted, adjusted } = setup()
    try {
      expect(adjusted()).toBe("...")
      state.idle.shift()!(); await Promise.resolve()
      expect(adjusted()).toContain("3")
      expect(adjusted()).not.toBe("n/a")
    } finally { mounted.destroy() }
  })
  it("allows an aligned effect while confidence is pending", () => {
    state.effect = 3
    const { mounted, adjusted } = setup()
    expect(adjusted()).toContain("3")
    mounted.destroy()
  })
})
