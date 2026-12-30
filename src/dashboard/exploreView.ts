import {
  buildExploreDays,
  calculateExploreMetricImpacts,
  exploreMetricDefinitions,
  getExploreMetric,
  type ExploreDay,
  type ExploreMetricCategory,
  type ExploreMetricKey
} from "../lib/analysis/correlations"
import {
  calculateExploreConfidenceMemoized,
  peekExploreConfidence,
  type ExploreMetricConfidence
} from "../lib/analysis/exploreConfidence"
import {
  confidenceFromEffectSe,
  type ConfidenceLevel
} from "../lib/analysis/stats"
import { opposesObserved } from "../lib/analysis/conflict"
import {
  calculateTagEffectsMemoized,
  combinedGuardedSameDayEffectWithSe,
  modelPValue,
  testBacksShownValue,
  peekTagEffects,
  weakestTagSupport,
  type TagEffectsModel
} from "../lib/analysis/tagEffects"
import type { DailyMetricRow, TagEntryRow } from "../lib/db/types"
import { matchSavedTagLabels } from "../lib/tags/identity"
import { listen, memo, type Component } from "../ui/component"
import { action, h, type Child } from "../ui/dom"
import { mountChart } from "./charts/mountChart"
import { createScatterChart } from "./charts/scatterChart"
import { createTimelineChart } from "./charts/timelineChart"
import {
  buildMetricComparison,
  insightComparisonMetrics,
  type InsightComparison,
  type InsightComparisonMetric,
  type MetricComparison
} from "./comparisons"
import { deferToIdle } from "./deferToIdle"
import { buildScatterModel, buildTimelineModel } from "./exploreChartData"
import {
  exploreMetricCategories,
  formatAverage,
  formatExploreDelta,
  pickVisibleExploreMetric
} from "./exploreCharts"
import {
  groupExploreImpacts,
  impactEffectTone,
  impactGroupDelta,
  impactGroupDeltaLabel,
  impactGroupMetricCount,
  impactGroupTone,
  impactWidth,
  isPrimaryScoreMetric
} from "./exploreImpacts"
import {
  comparisonWidth,
  confidenceBadgeLabel,
  formatComparisonAverage,
  formatDate,
  formatNullableDelta,
  formatSleepNightDate
} from "./format"
import { exploreTagsSettingKey, getSavedTagList } from "./storedSettings"
import {
  buildExploreTagCalendar,
  buildExploreTagCalendarOptions
} from "./tagCalendar"
import { tagCalendarView } from "./tagCalendarView"
import {
  formatTagLabel,
  formatTagList,
  tagSortModes,
  type TagSortMode
} from "./tagLabels"
import { handleTypeToSearchKeydown } from "./typeToSearch"
import "./exploreView.css"

type ChartMode = "impact" | "scatter" | "timeline"

const chartModes: ChartMode[] = ["impact", "scatter", "timeline"]
const exploreChartModeSettingKey = "phibo.exploreChartMode"
const exploreXMetricSettingKey = "phibo.exploreXMetric"
const exploreYMetricSettingKey = "phibo.exploreYMetric"
const chartHeight = 340

// In-view selections owned by the dashboard so they survive switching
// views.
export interface ExploreViewState {
  selectedExploreDate: string
  hoveredExploreDate: string
  openExploreImpactCategories: ExploreMetricCategory[]
}

export interface ExploreViewProps extends ExploreViewState {
  // The analysis inputs come straight from the dashboard. This component
  // only exists while the Explore view is open, so tag edits made
  // elsewhere cost nothing here and a fresh mount picks up the latest data.
  analysisMetrics: DailyMetricRow[]
  analysisEntries: TagEntryRow[]
  // Full history for the adjusted-effects model, which needs untagged days
  // inside the tagging span; same array identity the Insights view
  // receives, so the model memo is shared across the two views.
  dailyMetrics: DailyMetricRow[]
  availableTags: string[]
  // False until the dashboard has read the stored tags, so an empty list
  // before then does not prune the restored selection.
  tagsLoaded: boolean
  tagNightCounts: Map<string, number>
  showTagCounts: boolean
  tagSortMode: TagSortMode
  setTagSortMode: (mode: TagSortMode) => void
  // Metric preferences stay dashboard-owned: the Settings view edits and
  // persists them, this view only reads them.
  exploreFavoriteMetrics: ExploreMetricKey[]
  exploreHiddenMetrics: ExploreMetricKey[]
  onChange: (patch: Partial<ExploreViewState>) => void
}

function getSavedExploreChartMode(): ChartMode {
  const savedMode = localStorage.getItem(exploreChartModeSettingKey)

  return chartModes.includes(savedMode as ChartMode)
    ? (savedMode as ChartMode)
    : "impact"
}

function getSavedExploreMetric(
  settingKey: string,
  fallback: ExploreMetricKey
): ExploreMetricKey {
  const savedMetric = localStorage.getItem(settingKey)

  return savedMetric &&
    exploreMetricDefinitions.some(
      (definition) => definition.key === savedMetric
    )
    ? (savedMetric as ExploreMetricKey)
    : fallback
}

function sortExploreDaysNewestFirst(days: ExploreDay[]) {
  return [...days].sort((left, right) => right.date.localeCompare(left.date))
}

function detailTags(day: ExploreDay | undefined) {
  if (!day) {
    return "No day selected"
  }

  return day.tags.length > 0 ? formatTagList(day.tags) : "No tags"
}

interface AdjustedScoreEntry {
  pending?: boolean
  value: number | null
  conflicted: boolean
  confidence: ConfidenceLevel | null
}

// The guarded sum may refine the observed comparison shown right above
// it, but it must not contradict its direction: when the model points
// against a significant observed delta, the row shows n/a and a note
// says why instead of arguing with the bars.
function buildAdjustedScoreEntry(
  model: TagEffectsModel | null,
  metric: InsightComparisonMetric,
  tags: string[],
  comparisons: InsightComparison[],
  confidence: Map<ExploreMetricKey, ExploreMetricConfidence> | null
): AdjustedScoreEntry {
  const guarded = combinedGuardedSameDayEffectWithSe(model, tags)
  if (guarded === null) {
    return { value: null, conflicted: false, confidence: null }
  }
  const observed =
    comparisons.find((item) => item.metric === metric)?.comparison.delta ??
    null
  const level = confidence?.get(metric)?.level
  const significant = level === "medium" || level === "high"
  // The shared rule Insights and Optimal use; significance is applied
  // below so a pending observed pass can hold the row back first.
  const opposing = opposesObserved(guarded.effect, observed, true)
  // A cached fit can arrive before the observed confidence pass. Do not
  // briefly show a contradiction that the pending pass may reject.
  if (opposing && confidence === null) {
    return { value: null, conflicted: false, confidence: null, pending: true }
  }
  if (opposing && significant) {
    return { value: null, conflicted: true, confidence: null }
  }
  // The badge prices the number actually shown: the whole sum, including
  // the covariance between the selected tags' coefficients. Selections
  // that overlap on the same nights are estimated together, so their
  // errors partly cancel and treating them as independent would be wrong
  // in either direction. The count gate follows the same evidence: the SE
  // comes from each tag's own model sample, so it is gated on the thinnest
  // selected tag's support, not the co-occurrence intersection (which the
  // observed-delta bars above already answer for).
  const support = weakestTagSupport(model, tags)
  return {
    value: guarded.effect,
    conflicted: false,
    // No badge when the test behind it does not back the shrunk sum
    // shown (see testBacksShownValue).
    confidence:
      guarded.standardError === null ||
      support === null ||
      !testBacksShownValue(guarded.effect, guarded.testEffect)
        ? null
        : confidenceFromEffectSe(
            guarded.testEffect,
            guarded.standardError,
            support.taggedCount,
            support.untaggedCount,
            (z) => modelPValue(model ?? {}, z)
          )
  }
}

export function createExploreView(
  initialProps: ExploreViewProps,
  invalidate: () => void
): Component<ExploreViewProps> {
  let props = initialProps

  // Saved selections are restored before the first render.
  let exploreChartMode: ChartMode = getSavedExploreChartMode()
  let tagSearch = ""
  let selectedExploreTags: string[] = getSavedTagList(exploreTagsSettingKey)
  let selectedXMetric: ExploreMetricKey = getSavedExploreMetric(
    exploreXMetricSettingKey,
    "sleepScore"
  )
  let selectedYMetric: ExploreMetricKey = getSavedExploreMetric(
    exploreYMetricSettingKey,
    "readinessScore"
  )
  let selectedExploreTagCalendarRange = "last365"
  let tagSearchInput: HTMLInputElement | null = null

  // A metric hidden in Settings while this view was closed cannot stay
  // selected as an axis; the fallback must be one the selector offers.
  selectedXMetric = pickVisibleExploreMetric({
    current: selectedXMetric,
    preferred: "sleepScore",
    hidden: props.exploreHiddenMetrics,
    favorites: props.exploreFavoriteMetrics,
    otherAxis: selectedYMetric
  })
  selectedYMetric = pickVisibleExploreMetric({
    current: selectedYMetric,
    preferred: "readinessScore",
    hidden: props.exploreHiddenMetrics,
    favorites: props.exploreFavoriteMetrics,
    otherAxis: selectedXMetric
  })

  // The permutation confidence pass (68 seeded tests plus the FDR
  // adjustment) is too heavy to run while rendering, so it runs deferred:
  // bars and deltas update instantly, badges follow a beat later.
  let exploreConfidence: Map<ExploreMetricKey, ExploreMetricConfidence> =
    new Map()
  let exploreConfidenceReady = false
  let exploreConfidenceToken = 0
  // Adjusted score effects come from the shared ridge models (sleep and
  // readiness only); the linear sum over the selected tags is the model's
  // own prediction for the combination.
  let sleepEffectsModel: TagEffectsModel | null = null
  let readinessEffectsModel: TagEffectsModel | null = null
  let scoreModelsReady = false
  let scoreModelsToken = 0

  // Works like a two-way binding: the local copy updates at once and the
  // dashboard hears about it.
  function set(patch: Partial<ExploreViewState>) {
    props = { ...props, ...patch }
    props.onChange(patch)
    invalidate()
  }

  const saveSettings = memo(
    (mode: ChartMode, x: ExploreMetricKey, y: ExploreMetricKey, tags: string[]) => {
      localStorage.setItem(exploreChartModeSettingKey, mode)
      localStorage.setItem(exploreXMetricSettingKey, x)
      localStorage.setItem(exploreYMetricSettingKey, y)
      localStorage.setItem(exploreTagsSettingKey, JSON.stringify(tags))
    }
  )
  // Selector groups honor the user's metric preferences: favorites are
  // pinned in their own group on top, hidden metrics are left out entirely.
  const getExploreMetricGroups = memo(
    (favorites: ExploreMetricKey[], hidden: ExploreMetricKey[]) =>
      [
        {
          label: "Favorites",
          metrics: favorites.map((key) => getExploreMetric(key))
        },
        ...exploreMetricCategories.map((group) => ({
          label: group.category as string,
          metrics: group.metrics.filter(
            (metric) =>
              !hidden.includes(metric.key) && !favorites.includes(metric.key)
          )
        }))
      ].filter((group) => group.metrics.length > 0)
  )
  const getSortedExploreTags = memo(
    (mode: TagSortMode, tags: string[], counts: Map<string, number>) =>
      mode === "count"
        ? [...tags].sort(
            (left, right) => (counts.get(right) ?? 0) - (counts.get(left) ?? 0)
          )
        : tags
  )
  const getVisibleExploreTags = memo((tags: string[], search: string) => {
    const query = search.trim().toLocaleLowerCase()

    if (query.length === 0) {
      return tags
    }

    return tags.filter(
      (tag) =>
        formatTagLabel(tag).toLocaleLowerCase().includes(query) ||
        tag.toLocaleLowerCase().includes(query)
    )
  })
  const getExploreDays = memo(buildExploreDays)
  const getCalendarOptions = memo(buildExploreTagCalendarOptions)
  const getCalendar = memo(buildExploreTagCalendar)
  const getExploreImpacts = memo((days: ExploreDay[]) =>
    calculateExploreMetricImpacts(days).filter(
      (row) => !isPrimaryScoreMetric(row.metric.key)
    )
  )
  const getGroupedImpacts = memo(groupExploreImpacts)
  const getMatchingDays = memo((days: ExploreDay[]) =>
    sortExploreDaysNewestFirst(days.filter((day) => day.matches))
  )
  const getOtherDays = memo((days: ExploreDay[]) =>
    days.filter((day) => !day.matches)
  )
  const getScoreComparisons = memo(
    (tags: string[], matching: ExploreDay[], other: ExploreDay[]) =>
      tags.length > 0 && matching.length > 0
        ? insightComparisonMetrics.map(
            (item): InsightComparison => ({
              ...item,
              comparison: getExploreMetricComparison(
                item.metric,
                matching,
                other
              )
            })
          )
        : []
  )
  const getAdjustedScoreEffects = memo(
    (
      ready: boolean,
      sleepModel: TagEffectsModel | null,
      readinessModel: TagEffectsModel | null,
      tags: string[],
      comparisons: InsightComparison[],
      confidence: Map<ExploreMetricKey, ExploreMetricConfidence> | null
    ) =>
      ready
        ? new Map<InsightComparisonMetric, AdjustedScoreEntry>([
            [
              "sleepScore",
              buildAdjustedScoreEntry(
                sleepModel,
                "sleepScore",
                tags,
                comparisons,
                confidence
              )
            ],
            [
              "readinessScore",
              buildAdjustedScoreEntry(
                readinessModel,
                "readinessScore",
                tags,
                comparisons,
                confidence
              )
            ]
          ])
        : null
  )
  const getScatterModel = memo(buildScatterModel)
  const getTimelineModel = memo(buildTimelineModel)

  // Same pattern as the Insights model scheduler: cached results apply
  // synchronously (no badge flash on remounts or tag re-selection), fresh
  // computations run in an idle callback, and the token discards stale
  // runs when the selection changes mid-flight.
  const scheduleExploreConfidence = memo(
    // compactCalendar: see the Insights view.
    (days: ExploreDay[], tags: string[], compactCalendar: boolean) => {
      exploreConfidenceToken += 1
      const token = exploreConfidenceToken
      if (tags.length === 0 || !days.some((day) => day.matches)) {
        exploreConfidence = new Map()
        exploreConfidenceReady = false
        return
      }
      const cached = peekExploreConfidence(
        props.analysisMetrics,
        props.analysisEntries,
        tags,
        compactCalendar
      )
      if (cached !== undefined) {
        exploreConfidence = cached
        exploreConfidenceReady = true
        return
      }
      exploreConfidenceReady = false
      deferToIdle(() => {
        if (token !== exploreConfidenceToken) return
        exploreConfidence = calculateExploreConfidenceMemoized(
          props.analysisMetrics,
          props.analysisEntries,
          days,
          tags,
          compactCalendar
        )
        exploreConfidenceReady = true
        invalidate()
      })
    }
  )

  // Fits are shared with the Insights view through the tagEffects memo, so
  // after a visit to Insights both peeks hit and this applies synchronously.
  const scheduleScoreModels = memo(
    (metrics: DailyMetricRow[], entries: TagEntryRow[], needed: boolean) => {
      scoreModelsToken += 1
      const token = scoreModelsToken
      if (!needed) {
        scoreModelsReady = false
        return
      }
      const cachedSleep = peekTagEffects(metrics, entries, "sleepScore")
      const cachedReadiness = peekTagEffects(
        metrics,
        entries,
        "readinessScore"
      )
      if (cachedSleep !== undefined && cachedReadiness !== undefined) {
        sleepEffectsModel = cachedSleep
        readinessEffectsModel = cachedReadiness
        scoreModelsReady = true
        return
      }
      scoreModelsReady = false
      deferToIdle(() => {
        if (token !== scoreModelsToken) return
        sleepEffectsModel = calculateTagEffectsMemoized(
          metrics,
          entries,
          "sleepScore"
        )
        invalidate()
        deferToIdle(() => {
          if (token !== scoreModelsToken) return
          readinessEffectsModel = calculateTagEffectsMemoized(
            metrics,
            entries,
            "readinessScore"
          )
          scoreModelsReady = true
          invalidate()
        })
      })
    }
  )

  function getExploreMetricComparison(
    metric: InsightComparisonMetric,
    matching: ExploreDay[],
    other: ExploreDay[]
  ): MetricComparison {
    return buildMetricComparison(
      matching.map((day) => day.metric),
      other.map((day) => day.metric),
      metric
    )
  }

  function updateExploreImpactGroup(
    category: ExploreMetricCategory,
    event: Event
  ) {
    const details = event.currentTarget

    if (!(details instanceof HTMLDetailsElement)) {
      return
    }

    const open = props.openExploreImpactCategories

    set({
      openExploreImpactCategories: details.open
        ? Array.from(new Set([...open, category]))
        : open.filter((item) => item !== category)
    })
  }

  function setHoveredExploreDate(date: string) {
    if (date !== props.hoveredExploreDate) {
      set({ hoveredExploreDate: date })
    }
  }

  // The chart that set a hover highlight may be gone after the switch (a
  // tapped day keeps its tooltip and highlight until the next tap), so the
  // matching-nights log would keep a stale highlighted row.
  function selectExploreChartMode(mode: ChartMode) {
    exploreChartMode = mode
    setHoveredExploreDate("")
  }

  function selectExploreDate(date: string) {
    set({ selectedExploreDate: date })
    // Bring the matching night into view in the log below the chart. Days
    // without the selected tags have no log row, so this is best-effort.
    requestAnimationFrame(() => {
      document
        .querySelector(
          `.explore-matching-log .log-row[data-date="${CSS.escape(date)}"]`
        )
        ?.scrollIntoView({ behavior: "smooth", block: "center" })
    })
  }

  function toggleExploreTag(tag: string) {
    set({ selectedExploreDate: "" })
    selectedExploreTags = selectedExploreTags.includes(tag)
      ? selectedExploreTags.filter((selectedTag) => selectedTag !== tag)
      : [...selectedExploreTags, tag]
  }

  // Escape backs out of the tag search.
  const stopKeydown = listen(window, "keydown", (event) => {
    handleTypeToSearchKeydown(event, tagSearchInput, () => {
      tagSearch = ""
      invalidate()
      return "clear"
    })
  })

  function metricSelect(
    value: ExploreMetricKey,
    groups: ReturnType<typeof getExploreMetricGroups>,
    onSelect: (key: ExploreMetricKey) => void,
    extra: Record<string, unknown> = {}
  ) {
    return h(
      "select",
      {
        value,
        ...extra,
        on: {
          change: (event) =>
            onSelect(
              (event.currentTarget as HTMLSelectElement)
                .value as ExploreMetricKey
            )
        }
      },
      groups.map((group) =>
        h(
          "optgroup",
          { label: group.label },
          group.metrics.map((metric) =>
            h("option", { value: metric.key }, metric.label)
          )
        )
      )
    )
  }

  function confidenceBadge(level: ConfidenceLevel) {
    return h(
      "span",
      { class: `confidence-badge ${level}` },
      confidenceBadgeLabel(level)
    )
  }

  function scoreComparison(
    comparisons: InsightComparison[],
    impactConfidence: Map<ExploreMetricKey, ExploreMetricConfidence> | null,
    adjustedScoreEffects: Map<InsightComparisonMetric, AdjustedScoreEntry> | null
  ) {
    return h(
      "div",
      {
        class: "comparison-chart explore-score-comparison",
        "aria-label": "Explore score comparison"
      },
      comparisons.map((item) => {
        const observedLevel = impactConfidence?.get(item.metric)
        const adjusted = adjustedScoreEffects?.get(item.metric)
        // Every selection carries a confidence label, multi-tag ones
        // included: the model exports the coefficient covariance, so the
        // sum of the selected tags' effects has a real standard error.
        const adjustedLevel = adjustedScoreEffects
          ? (adjusted?.confidence ?? null)
          : null

        return h(
          "article",
          null,
          h(
            "div",
            { class: "comparison-heading" },
            h("strong", null, item.label),
            " ",
            h(
              "span",
              { class: "explore-comparison-delta" },
              observedLevel && confidenceBadge(observedLevel.level ?? "low"),
              " ",
              h("span", null, formatNullableDelta(item.comparison.delta))
            )
          ),
          " ",
          h(
            "div",
            { class: "bar-row" },
            h("span", null, "Tagged"),
            " ",
            h(
              "div",
              { class: "bar-track" },
              h("span", {
                class: "bar-fill tagged",
                style: `width: ${comparisonWidth(item.comparison.taggedAverage)}`
              })
            ),
            " ",
            h(
              "strong",
              null,
              formatComparisonAverage(item.comparison.taggedAverage)
            )
          ),
          " ",
          h(
            "div",
            { class: "bar-row" },
            h("span", null, "Other"),
            " ",
            h(
              "div",
              { class: "bar-track" },
              h("span", {
                class: "bar-fill baseline",
                style: `width: ${comparisonWidth(item.comparison.baselineAverage)}`
              })
            ),
            " ",
            h(
              "strong",
              null,
              formatComparisonAverage(item.comparison.baselineAverage)
            )
          ),
          " ",
          h(
            "div",
            { class: "explore-adjusted-row" },
            h("span", null, "Adjusted"),
            " ",
            h(
              "span",
              { class: "explore-adjusted-value" },
              adjustedLevel &&
                adjusted?.value != null &&
                confidenceBadge(adjustedLevel),
              " ",
              h(
                "strong",
                null,
                adjustedScoreEffects === null || adjusted?.pending
                  ? "..."
                  : formatNullableDelta(adjusted?.value ?? null)
              )
            )
          )
        )
      })
    )
  }

  function impactList(
    groups: ReturnType<typeof groupExploreImpacts>,
    impacts: ReturnType<typeof getExploreImpacts>,
    impactConfidence: Map<ExploreMetricKey, ExploreMetricConfidence> | null
  ) {
    return h(
      "div",
      { class: "explore-impact-list" },
      groups.map((group) =>
        h(
          "details",
          {
            class: "explore-impact-group",
            open: props.openExploreImpactCategories.includes(group.category),
            on: {
              toggle: (event) => updateExploreImpactGroup(group.category, event)
            }
          },
          h(
            "summary",
            {
              class: "explore-impact-group-heading",
              "aria-label": `${group.category} impact metrics`
            },
            h(
              "span",
              { class: "explore-impact-group-title" },
              h("strong", null, group.category),
              " ",
              h("span", null, `${impactGroupMetricCount(group)}`)
            ),
            " ",
            h(
              "span",
              { class: `score-impact ${impactGroupTone(group, impacts)}` },
              h("span", null, impactGroupDeltaLabel(group)),
              " ",
              h("b", null, impactGroupDelta(group))
            ),
            " ",
            h("span", {
              class: "explore-impact-group-toggle",
              "aria-hidden": "true"
            })
          ),
          " ",
          h(
            "div",
            { class: "explore-impact-grid" },
            group.rows.map((row) => {
              const level = impactConfidence?.get(row.metric.key)?.level
              const tone = impactEffectTone(row.effectSize, impacts)

              return h(
                "article",
                {
                  class: [
                    "explore-impact-metric",
                    { "explore-low-confidence": level === "low" }
                  ]
                },
                h(
                  "div",
                  { class: "explore-impact-metric-heading" },
                  h(
                    "div",
                    null,
                    h(
                      "div",
                      { class: "explore-impact-metric-title" },
                      h("strong", null, row.metric.label),
                      " ",
                      impactConfidence && confidenceBadge(level ?? "low")
                    ),
                    " ",
                    h(
                      "span",
                      null,
                      `${formatAverage(row.taggedAverage, row.metric)} tagged vs ${formatAverage(row.otherAverage, row.metric)} other`
                    )
                  ),
                  " ",
                  h(
                    "strong",
                    { class: `score-impact ${tone}` },
                    h("b", null, formatExploreDelta(row))
                  )
                ),
                " ",
                h(
                  "div",
                  { class: "explore-impact-bar" },
                  h("span", {
                    class: `explore-impact-fill ${tone}`,
                    style: `width: ${impactWidth(row, impacts)}`
                  })
                )
              )
            })
          )
        )
      )
    )
  }

  function chartHost(mode: "scatter" | "timeline", chartProps: object) {
    const factory = mode === "scatter" ? createScatterChart : createTimelineChart

    return h("div", {
      key: mode,
      class: "chart-box",
      style: `min-height: ${chartHeight}px`,
      use: [
        action(mountChart, {
          factory: factory as never,
          props: chartProps
        })
      ]
    })
  }

  function render(): Child {
    const {
      analysisMetrics,
      analysisEntries,
      dailyMetrics,
      availableTags,
      selectedExploreDate,
      hoveredExploreDate
    } = props

    // Skip the prune until the tags have loaded: before the dashboard's
    // async data load finishes it would wipe the restored selection and the
    // save below would store the emptied list. Once loaded, an empty list
    // prunes too, so a selection whose tags were all deleted cannot linger
    // as a filter the picker no longer offers. Saved labels are matched
    // case-insensitively onto the current spelling, so a selection survives
    // a case-only change of the display label.
    if (availableTags.length > 0 || props.tagsLoaded) {
      const validExploreTags = matchSavedTagLabels(
        selectedExploreTags,
        availableTags
      )

      if (
        validExploreTags.length !== selectedExploreTags.length ||
        validExploreTags.some(
          (tag, index) => tag !== selectedExploreTags[index]
        )
      ) {
        selectedExploreTags = validExploreTags
      }
    }

    saveSettings(
      exploreChartMode,
      selectedXMetric,
      selectedYMetric,
      selectedExploreTags
    )

    const exploreMetricGroups = getExploreMetricGroups(
      props.exploreFavoriteMetrics,
      props.exploreHiddenMetrics
    )
    const visibleExploreTags = getVisibleExploreTags(
      getSortedExploreTags(
        props.tagSortMode,
        availableTags,
        props.tagNightCounts
      ),
      tagSearch
    )
    const exploreDays = getExploreDays(
      analysisMetrics,
      analysisEntries,
      selectedExploreTags
    )
    const exploreTagCalendarOptions = getCalendarOptions(exploreDays)

    if (
      !exploreTagCalendarOptions.some(
        (option) => option.id === selectedExploreTagCalendarRange
      )
    ) {
      selectedExploreTagCalendarRange = "last365"
    }

    const exploreTagCalendar = getCalendar(
      exploreDays,
      selectedExploreTags,
      selectedExploreTagCalendarRange
    )
    const exploreImpacts = getExploreImpacts(exploreDays)

    scheduleExploreConfidence(
      exploreDays,
      selectedExploreTags,
      props.analysisMetrics.length < props.dailyMetrics.length
    )

    const impactConfidence = exploreConfidenceReady ? exploreConfidence : null
    const groupedExploreImpacts = getGroupedImpacts(
      exploreImpacts,
      impactConfidence
    )

    scheduleScoreModels(
      dailyMetrics,
      analysisEntries,
      selectedExploreTags.length > 0
    )

    const matchingExploreDays = getMatchingDays(exploreDays)
    const otherExploreDays = getOtherDays(exploreDays)
    const exploreScoreComparisons = getScoreComparisons(
      selectedExploreTags,
      matchingExploreDays,
      otherExploreDays
    )
    const adjustedScoreEffects = getAdjustedScoreEffects(
      scoreModelsReady,
      sleepEffectsModel,
      readinessEffectsModel,
      selectedExploreTags,
      exploreScoreComparisons,
      impactConfidence
    )
    const conflictedScoreLabels = adjustedScoreEffects
      ? insightComparisonMetrics
          .filter((item) => adjustedScoreEffects.get(item.metric)?.conflicted)
          .map((item) => item.label)
          .join(" and ")
      : ""
    const selectedXDefinition = getExploreMetric(selectedXMetric)
    const selectedYDefinition = getExploreMetric(selectedYMetric)
    const selectionTitle =
      selectedExploreTags.length > 0
        ? formatTagList(selectedExploreTags, " + ")
        : "Choose a tag combination"
    const chartCallbacks = {
      selectedDate: selectedExploreDate,
      onSelectDay: selectExploreDate,
      onHover: setHoveredExploreDate
    }

    let chartContent: Child

    if (exploreChartMode === "scatter") {
      chartContent = chartHost("scatter", {
        model: getScatterModel(
          exploreDays,
          selectedXDefinition,
          selectedYDefinition
        ),
        ...chartCallbacks
      })
    } else if (exploreChartMode === "impact" && selectedExploreTags.length === 0) {
      chartContent = h(
        "p",
        { class: "empty-state" },
        "Select at least one tag to compare metric impacts."
      )
    } else if (exploreChartMode === "impact" && matchingExploreDays.length === 0) {
      chartContent = h(
        "p",
        { class: "empty-state", key: "no-match" },
        "No nights match every selected tag yet."
      )
    } else if (exploreChartMode === "impact") {
      chartContent = impactList(
        groupedExploreImpacts,
        exploreImpacts,
        impactConfidence
      )
    } else {
      chartContent = chartHost("timeline", {
        model: getTimelineModel(exploreDays, selectedYDefinition),
        ...chartCallbacks
      })
    }

    return h(
      "section",
      { class: "explore-workspace" },
      h(
        "div",
        { class: "explore-panel" },
        h(
          "div",
          { class: "panel-heading" },
          h(
            "div",
            null,
            h("p", { class: "section-kicker" }, "Explore"),
            " ",
            h("h2", null, "Build your own Oura comparison")
          ),
          " ",
          h("span", null, `${matchingExploreDays.length} matching nights`)
        ),
        " ",
        h(
          "div",
          { class: "explore-builder" },
          h(
            "section",
            { class: "explore-control" },
            h(
              "div",
              { class: "tag-control-heading" },
              h("h3", null, "Tags"),
              " ",
              h(
                "div",
                { class: "tag-sort", role: "group", "aria-label": "Sort tags" },
                tagSortModes.map((mode) =>
                  h(
                    "button",
                    {
                      type: "button",
                      class: { active: props.tagSortMode === mode.id },
                      "aria-pressed": props.tagSortMode === mode.id,
                      on: { click: () => props.setTagSortMode(mode.id) }
                    },
                    mode.label
                  )
                )
              )
            ),
            " ",
            availableTags.length > 0 &&
              h("input", {
                class: "tag-search",
                type: "search",
                placeholder: "Search tags",
                "aria-label": "Search tags",
                value: tagSearch,
                ref: (node) =>
                  (tagSearchInput = node as HTMLInputElement | null),
                on: {
                  input: (event) =>
                    (tagSearch = (event.currentTarget as HTMLInputElement).value)
                }
              }),
            " ",
            h(
              "div",
              { class: "tag-picker" },
              visibleExploreTags.length > 0
                ? visibleExploreTags.map((tag) =>
                    h(
                      "button",
                      {
                        type: "button",
                        class: { active: selectedExploreTags.includes(tag) },
                        on: { click: () => toggleExploreTag(tag) }
                      },
                      formatTagLabel(tag),
                      " ",
                      props.showTagCounts &&
                        h(
                          "span",
                          { class: "tag-count" },
                          `${props.tagNightCounts.get(tag) ?? 0}`
                        )
                    )
                  )
                : h(
                    "p",
                    { class: "empty-state" },
                    availableTags.length === 0
                      ? "Import or add tags to explore patterns."
                      : "No tags match your search."
                  )
            )
          ),
          " ",
          h(
            "section",
            { class: "explore-control" },
            h("h3", null, "View"),
            " ",
            h(
              "div",
              {
                class: "segmented-control",
                "aria-label": "Explore chart mode"
              },
              chartModes.map((mode) =>
                h(
                  "button",
                  {
                    type: "button",
                    class: { active: exploreChartMode === mode },
                    on: { click: () => selectExploreChartMode(mode) }
                  },
                  mode
                )
              )
            )
          ),
          " ",
          h(
            "section",
            {
              "aria-hidden": exploreChartMode === "impact",
              class: [
                "explore-control",
                { "explore-hidden": exploreChartMode === "impact" }
              ]
            },
            h("h3", null, "Metrics"),
            " ",
            h(
              "div",
              {
                class: [
                  "metric-selectors explore-metric-selectors",
                  { "explore-single": exploreChartMode !== "scatter" }
                ]
              },
              exploreChartMode === "scatter" &&
                h(
                  "label",
                  null,
                  h("span", null, "X axis"),
                  " ",
                  metricSelect(
                    selectedXMetric,
                    exploreMetricGroups,
                    (key) => (selectedXMetric = key)
                  )
                ),
              " ",
              h(
                "label",
                null,
                h(
                  "span",
                  null,
                  exploreChartMode === "timeline" ? "Metric" : "Y axis"
                ),
                " ",
                metricSelect(
                  selectedYMetric,
                  exploreMetricGroups,
                  (key) => (selectedYMetric = key),
                  {
                    disabled: exploreChartMode === "impact",
                    tabindex: exploreChartMode === "impact" ? -1 : 0
                  }
                )
              )
            )
          )
        )
      ),
      " ",
      exploreChartMode === "impact" &&
        h(
          "div",
          { class: "explore-panel score-comparison-panel" },
          h(
            "div",
            { class: "panel-heading compact" },
            h(
              "div",
              null,
              h(
                "p",
                { class: "section-kicker" },
                selectedExploreTags.length === 1 ? "Tag Effects" : "Tags Effects"
              ),
              " ",
              h("h2", null, selectionTitle)
            )
          ),
          " ",
          exploreScoreComparisons.length > 0
            ? [
                scoreComparison(
                  exploreScoreComparisons,
                  impactConfidence,
                  adjustedScoreEffects
                ),
                " ",
                conflictedScoreLabels &&
                  h(
                    "p",
                    { class: "explore-adjusted-note" },
                    `For ${conflictedScoreLabels}, the model disagrees with the observed direction here, so no adjusted number is shown. More nights may untangle this selection from the context it travels with.`
                  ),
                " ",
                h(
                  "p",
                  { class: "explore-adjusted-note" },
                  "Adjusted holds your other tags, weekday, season, and trend constant, counting only effects the model trusts at least moderately. It assumes tag effects add up, and it models your whole tagging period, while the bars use the current analysis sample."
                )
              ]
            : h(
                "p",
                { class: "empty-state" },
                "Select tags with matching nights to compare scores."
              )
        ),
      " ",
      h(
        "div",
        { class: "explore-panel explore-chart-panel" },
        h(
          "div",
          { class: "explore-chart-heading" },
          h(
            "div",
            null,
            h("p", { class: "section-kicker" }, "Health metrics"),
            " ",
            h("h2", null, selectionTitle)
          ),
          " ",
          h(
            "div",
            { class: "explore-chart-counts" },
            h("span", null, `${matchingExploreDays.length} tagged`),
            " ",
            h("span", null, `${otherExploreDays.length} other`)
          )
        ),
        " ",
        chartContent,
        " ",
        tagCalendarView({
          selectedTags: selectedExploreTags,
          selectedDate: selectedExploreDate,
          calendar: exploreTagCalendar,
          options: exploreTagCalendarOptions,
          selectedRange: selectedExploreTagCalendarRange,
          onHover: setHoveredExploreDate,
          onSelectDay: selectExploreDate,
          onSelectRange: (range) => (selectedExploreTagCalendarRange = range)
        }),
        " ",
        h(
          "div",
          { class: "explore-log" },
          h(
            "section",
            {
              class: "explore-matching-log",
              "aria-label": "Matching explore nights"
            },
            h(
              "div",
              { class: "log-heading" },
              h(
                "div",
                null,
                h("p", { class: "section-kicker" }, "Matching nights"),
                " ",
                h("h3", null, formatTagList(selectedExploreTags, " + "))
              ),
              " ",
              h("span", null, `${matchingExploreDays.length} nights`)
            ),
            " ",
            h(
              "div",
              { class: "log-table" },
              h(
                "div",
                { class: "log-row header" },
                h("span", null, "Date"),
                " ",
                h("span", null, "Tags")
              ),
              " ",
              matchingExploreDays.map((day) =>
                h(
                  "button",
                  {
                    type: "button",
                    class: [
                      "log-row",
                      {
                        selected: selectedExploreDate === day.date,
                        hovered: hoveredExploreDate === day.date
                      }
                    ],
                    "data-date": day.date,
                    on: {
                      mouseenter: () => setHoveredExploreDate(day.date),
                      mouseleave: () => setHoveredExploreDate(""),
                      click: () => set({ selectedExploreDate: day.date })
                    }
                  },
                  h(
                    "div",
                    { class: "log-date" },
                    h(
                      "strong",
                      null,
                      `Night of ${formatSleepNightDate(day.date)}`
                    ),
                    " ",
                    h("small", null, `Oura date ${formatDate(day.date)}`)
                  ),
                  " ",
                  h("span", null, detailTags(day))
                )
              )
            )
          )
        )
      )
    )
  }

  return {
    update(next) {
      props = next
    },
    render,
    destroy() {
      exploreConfidenceToken += 1
      scoreModelsToken += 1
      stopKeydown()
    }
  }
}
