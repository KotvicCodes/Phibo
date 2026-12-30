// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import type { calculateOptimalDay } from "../lib/analysis/optimal"
import type { DailyMetricRow, TagEntryRow } from "../lib/db/types"
import { mountComponent } from "../ui/component"

type OptimalDay = ReturnType<typeof calculateOptimalDay>
type Row = OptimalDay["contributions"][number]

const categories = { sleepScore: 0, readinessScore: 0, activityScore: 0 }
const noLevels = { sleepScore: null, readinessScore: null, activityScore: null }

function row(tag: string, targetImpact: number, unattested: boolean): Row {
  return {
    tag,
    daysWithTag: 20,
    supportScore: 1,
    deltas: { sleepScore: null, readinessScore: null, activityScore: null },
    weightedDeltas: { ...categories, sleepScore: targetImpact },
    confidences: noLevels,
    unattested: {
      sleepScore: unattested,
      readinessScore: unattested,
      activityScore: unattested
    },
    targetContribution: targetImpact,
    targetImpact
  }
}

let result: OptimalDay

// Cached (null) fits and observed passes, so the view renders the mocked
// estimate on its first paint.
vi.mock("./deferToIdle", () => ({ deferToIdle: () => undefined }))
vi.mock("../lib/analysis/tagEffects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/analysis/tagEffects")>()),
  peekTagEffects: () => null
}))
vi.mock("../lib/analysis/insightConfidence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/analysis/insightConfidence")>()),
  peekInsightConfidence: () => ({ results: new Map(), familySize: 0 })
}))
vi.mock("../lib/analysis/optimal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/analysis/optimal")>()),
  calculateOptimalDay: () => result
}))

const { createOptimalView } = await import("./optimalView")

const metrics = [{ date: "2025-01-01", sleepScore: 75 }] as DailyMetricRow[]
const entries: TagEntryRow[] = []

afterEach(() => localStorage.clear())

describe("optimal tag rows", () => {
  it("shows tags the model cannot attest as n/a, faded and last (#103)", () => {
    const scores = { sleepScore: 75, readinessScore: 70, activityScore: 80 }
    result = {
      target: "total",
      baselines: scores,
      bestDayAverages: scores,
      estimates: scores,
      estimateDeltas: { ...categories },
      contributions: [],
      otherEligibleTags: [row("Unclear", 0, true), row("Wine", -2, false)],
      eligibleTagCount: 2,
      adjustedCategories: ["sleepScore", "readinessScore", "activityScore"]
    }
    const container = document.createElement("div")
    const view = mountComponent(container, createOptimalView, {
      analysisMetrics: metrics,
      analysisEntries: entries,
      dailyMetrics: metrics
    })

    const summary = container.querySelector(".optimal-others summary")!
    expect(summary.textContent).toContain("Not in your optimal day (2)")
    expect(summary.textContent).toContain("1 without enough evidence yet")

    const rows = [...container.querySelectorAll(".optimal-others .optimal-tag-row")]
    const names = rows.map((item) => item.querySelector("strong")!.textContent)
    expect(names).toEqual(["Wine", "Unclear"])

    const unclear = rows[1]
    expect(unclear.classList.contains("optimal-low-confidence")).toBe(true)
    expect(unclear.querySelector(".optimal-tag-value")!.textContent).toBe("n/a")
    expect(unclear.textContent).toContain("not enough evidence yet")
    expect(unclear.textContent).not.toContain("+0")

    const wine = rows[0]
    expect(wine.classList.contains("optimal-low-confidence")).toBe(false)
    expect(wine.querySelector(".optimal-tag-value")!.textContent).not.toBe("n/a")

    view.destroy()
  })
  it("does not treat a missing target score as evidence for a zero", () => {
    const scores = { sleepScore: 75, readinessScore: null, activityScore: null }
    const unclear = row("Unclear", 0, false)
    unclear.unattested.sleepScore = true
    result = {
      target: "total", baselines: scores, bestDayAverages: scores,
      estimates: scores, estimateDeltas: { ...categories }, contributions: [],
      otherEligibleTags: [unclear], eligibleTagCount: 1,
      adjustedCategories: ["sleepScore"]
    }
    const container = document.createElement("div")
    const view = mountComponent(container, createOptimalView, {
      analysisMetrics: metrics, analysisEntries: entries, dailyMetrics: metrics
    })
    expect(container.querySelector(".optimal-tag-value")!.textContent).toBe("n/a")
    expect(container.querySelector(".optimal-others summary")!.textContent)
      .toContain("1 without enough evidence yet")
    view.destroy()
  })

  it("puts a tag back with one click after another target excluded it (#83)", async () => {
    localStorage.setItem("phibo.optimalExcludedTags", JSON.stringify(["Wine", "Tea"]))
    const scores = { sleepScore: 75, readinessScore: 70, activityScore: 80 }
    result = {
      target: "total", baselines: scores, bestDayAverages: scores,
      estimates: scores, estimateDeltas: { ...categories }, contributions: [],
      otherEligibleTags: [row("Wine", 2, false)], eligibleTagCount: 1,
      adjustedCategories: ["sleepScore", "readinessScore", "activityScore"]
    }
    const container = document.createElement("div")
    const view = mountComponent(container, createOptimalView, {
      analysisMetrics: metrics, analysisEntries: entries, dailyMetrics: metrics
    })
    const saved = (list: string) => JSON.parse(localStorage.getItem(`phibo.optimal${list}Tags`)!)
    container.querySelector<HTMLElement>(".optimal-others .optimal-tag-action")!.click()
    expect(saved("Excluded")).toEqual(["Tea"])
    expect(saved("Included")).toEqual(["Wine"])

    result = { ...result, contributions: result.otherEligibleTags, otherEligibleTags: [] }
    view.update({ analysisMetrics: [...metrics], analysisEntries: entries, dailyMetrics: metrics })
    await Promise.resolve()
    container.querySelector<HTMLElement>(".optimal-tag-action")!.click()
    expect(saved("Excluded")).toEqual(["Tea", "Wine"])
    expect(saved("Included")).toEqual([])
    view.destroy()
  })
})
