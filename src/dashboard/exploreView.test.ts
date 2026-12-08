// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { mountComponent } from "../ui/component"
import { createExploreView, type ExploreViewProps } from "./exploreView"
import { exploreTagsSettingKey } from "./storedSettings"

function props(overrides: Partial<ExploreViewProps>): ExploreViewProps {
  return {
    analysisMetrics: [],
    analysisEntries: [],
    dailyMetrics: [],
    availableTags: [],
    tagsLoaded: false,
    tagNightCounts: new Map(),
    showTagCounts: false,
    tagSortMode: "alpha",
    setTagSortMode: () => undefined,
    exploreFavoriteMetrics: [],
    exploreHiddenMetrics: [],
    selectedExploreDate: "",
    hoveredExploreDate: "",
    openExploreImpactCategories: [],
    onChange: () => undefined,
    ...overrides
  }
}

function savedTags() {
  return JSON.parse(localStorage.getItem(exploreTagsSettingKey) ?? "null")
}

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  document.body.replaceChildren()
})

it("lets the timeline host grow around its controls before the calendar", async () => {
  localStorage.setItem("phibo.exploreChartMode", "timeline")
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(640)
  const container = document.createElement("div")
  document.body.append(container)
  const view = mountComponent(container, createExploreView, props({}))

  try {
    const host = container.querySelector<HTMLElement>(".chart-box")!
    expect(host.querySelector("svg")?.getAttribute("height")).toBe("340")
    expect(host.querySelectorAll(".chart-window-control button")).toHaveLength(6)
    expect(host.nextElementSibling?.classList.contains("tag-calendar-section")).toBe(true)
    // A fixed host height reserves space for only the SVG and lets these
    // normal-flow controls overflow into the following calendar. Keep the
    // initial chart space while allowing wrapped control rows to add height.
    expect(host.style.height).toBe("")
    expect(host.style.minHeight).toBe("340px")

    const scatterButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent === "scatter")!
    scatterButton.click()
    await Promise.resolve()
    expect(container.querySelector(".chart-box svg")?.getAttribute("height")).toBe("340")
    expect(container.querySelector(".chart-window-controls")).toBeNull()
  } finally {
    view.destroy()
  }
})

describe("explore tag selection", () => {
  it("keeps the saved selection while the tags are still loading", () => {
    localStorage.setItem(exploreTagsSettingKey, JSON.stringify(["Sauna"]))
    const view = mountComponent(
      document.createElement("div"),
      createExploreView,
      props({})
    )

    expect(savedTags()).toEqual(["Sauna"])
    view.destroy()
  })

  it("drops a saved selection once loaded tags no longer include it", async () => {
    localStorage.setItem(exploreTagsSettingKey, JSON.stringify(["Sauna"]))
    const view = mountComponent(
      document.createElement("div"),
      createExploreView,
      props({})
    )

    view.update(props({ tagsLoaded: true }))
    await Promise.resolve()

    expect(savedTags()).toEqual([])
    view.destroy()
  })

  it("still keeps labels that the loaded tags offer", () => {
    localStorage.setItem(exploreTagsSettingKey, JSON.stringify(["sauna", "Gone"]))
    const view = mountComponent(
      document.createElement("div"),
      createExploreView,
      props({ availableTags: ["Sauna"], tagsLoaded: true })
    )

    expect(savedTags()).toEqual(["Sauna"])
    view.destroy()
  })
})
