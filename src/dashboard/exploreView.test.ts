// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest"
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
  localStorage.clear()
  document.body.replaceChildren()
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
