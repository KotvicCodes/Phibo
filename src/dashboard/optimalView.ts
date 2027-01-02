import {
  calculateOptimalDay,
  OPTIMAL_MIN_TAGGED_DAYS,
  OPTIMAL_MIN_UNTAGGED_DAYS,
  optimalTargets,
  scoreCategories,
  type OptimalTarget,
  type ScoreCategory
} from "../lib/analysis/optimal"
import {
  calculateInsightConfidenceMemoized,
  peekInsightConfidence,
  type InsightConfidenceModel,
  type ObservedScoreMetric
} from "../lib/analysis/insightConfidence"
import type { ConfidenceLevel } from "../lib/analysis/stats"
import {
  calculateTagEffectsMemoized,
  peekTagEffects,
  type TagEffectsModel
} from "../lib/analysis/tagEffects"
import type { DailyMetricRow, TagEntryRow } from "../lib/db/types"
import {
  alignTagLabels,
  buildCanonicalTagLabels
} from "../lib/tags/identity"
import { memo, type Component } from "../ui/component"
import { h, type Child } from "../ui/dom"
import { deferToIdle } from "./deferToIdle"
import { impactTone } from "./exploreImpacts"
import {
  confidenceBadgeLabel,
  formatDelta,
  formatNullableDelta
} from "./format"
import {
  loadOptimalOverrides,
  saveOptimalOverrides
} from "./optimalOverrides"
import { scoreRangeTone } from "./scoreTones"
import { formatTagLabel } from "./tagLabels"
import "./optimalView.css"

const optimalTargetSettingKey = "phibo.optimalTarget"

const modelMetrics: ScoreCategory[] = [
  "sleepScore",
  "readinessScore",
  "activityScore"
]

const confidenceRank: Record<ConfidenceLevel, number> = {
  low: 0,
  medium: 1,
  high: 2
}

type AdjustedModels = Partial<Record<ScoreCategory, TagEffectsModel | null>>

type OptimalDay = ReturnType<typeof calculateOptimalDay>
type ObservedConfidence = Partial<
  Record<ScoreCategory, InsightConfidenceModel | null>
>

const activityObservedFamily: ObservedScoreMetric[] = ["activityScore"]

function combineObserved(
  night: InsightConfidenceModel,
  activity: InsightConfidenceModel
): ObservedConfidence {
  return { sleepScore: night, readinessScore: night, activityScore: activity }
}
type OptimalRow = OptimalDay["contributions"][number]

export interface OptimalViewProps {
  // The analysis inputs come straight from the dashboard. This component
  // only exists while the Optimal view is open, so tag edits made elsewhere
  // cost nothing here and a fresh mount picks up the latest data.
  analysisMetrics: DailyMetricRow[]
  analysisEntries: TagEntryRow[]
  // The full metric history bounds the estimate (best days ceiling) and
  // decides whether any data is imported at all.
  dailyMetrics: DailyMetricRow[]
}

function getSavedOptimalTarget(): OptimalTarget {
  const savedTarget = localStorage.getItem(optimalTargetSettingKey)
  const match = optimalTargets.find((option) => option.id === savedTarget)

  return match?.id ?? "total"
}

function formatOptimalScore(value: number | null) {
  return value === null ? "n/a" : `${Math.round(value)}`
}

function optimalTagBarWidth(value: number, maxValue: number) {
  if (maxValue <= 0 || value <= 0) {
    return "0%"
  }

  return `${Math.max(6, Math.round((value / maxValue) * 100))}%`
}

export function createOptimalView(
  initialProps: OptimalViewProps,
  invalidate: () => void
): Component<OptimalViewProps> {
  let props = initialProps

  // localStorage reads are synchronous, so the saved target and overrides
  // are restored during init and the first estimate is already correct.
  let optimalTarget: OptimalTarget = getSavedOptimalTarget()

  const savedOverrides = loadOptimalOverrides()

  let optimalExcludedTags = savedOverrides.excludedTags
  let optimalIncludedTags = savedOverrides.includedTags

  // Ridge models per category, fit deferred so the view paints first.
  // Shared with Insights and Explore through the tagEffects memo, so most
  // visits apply cached fits synchronously. Null means still computing.
  let adjustedModels: AdjustedModels | null = null
  let modelsToken = 0
  // Observed permutation tests that let a solid observed gap overrule a
  // model value pointing the other way, the rule Insights and Explore use.
  // Sleep and readiness share the Insights family (and its memo); activity
  // is tested as its own family. Null until the deferred pass lands, which
  // keeps the guard off meanwhile, as in Insights.
  let observedConfidence: ObservedConfidence | null = null
  let observedToken = 0
  let optimalTargetCategories: ScoreCategory[] = []
  let availableTargetCategories: ScoreCategory[] = []

  const getCanonicalTagLabels = memo(buildCanonicalTagLabels)
  const getOptimalDay = memo(
    (
      metrics: DailyMetricRow[],
      entries: TagEntryRow[],
      target: OptimalTarget,
      excludedTags: string[],
      includedTags: string[],
      boundsMetrics: DailyMetricRow[],
      models: AdjustedModels | null,
      observed: ObservedConfidence | null
    ) =>
      calculateOptimalDay(metrics, entries, {
        target,
        excludedTags,
        includedTags,
        boundsMetrics,
        adjustedModels: models ?? {},
        observedConfidence: observed ?? {}
      })
  )
  // The no-overrides reference only exists for the "vs optimal" diffs, so
  // without overrides it reuses the main result instead of recomputing.
  // Both calculations receive the same models, otherwise the diff would
  // compare adjusted numbers against naive ones.
  const getOptimalDayFull = memo(
    (
      hasOverrides: boolean,
      optimalDay: OptimalDay,
      metrics: DailyMetricRow[],
      entries: TagEntryRow[],
      target: OptimalTarget,
      boundsMetrics: DailyMetricRow[],
      models: AdjustedModels | null,
      observed: ObservedConfidence | null
    ) =>
      hasOverrides
        ? calculateOptimalDay(metrics, entries, {
            target,
            boundsMetrics,
            adjustedModels: models ?? {},
            observedConfidence: observed ?? {}
          })
        : optimalDay
  )

  // Applies cached fits synchronously and defers only the missing ones,
  // one per idle callback; the models land all at once so the estimates
  // never mix half-adjusted numbers. The token discards stale runs.
  const scheduleOptimalModels = memo(
    (metrics: DailyMetricRow[], entries: TagEntryRow[]) => {
      modelsToken += 1
      const token = modelsToken
      const resolved: AdjustedModels = {}
      const missing: ScoreCategory[] = []
      for (const metric of modelMetrics) {
        const cached = peekTagEffects(metrics, entries, metric)
        if (cached === undefined) {
          missing.push(metric)
        } else {
          resolved[metric] = cached
        }
      }
      if (missing.length === 0) {
        adjustedModels = resolved
        return
      }
      adjustedModels = null
      const fitNext = (index: number) => {
        if (token !== modelsToken) return
        if (index >= missing.length) {
          adjustedModels = resolved
          invalidate()
          return
        }
        resolved[missing[index]] = calculateTagEffectsMemoized(
          metrics,
          entries,
          missing[index]
        )
        deferToIdle(() => fitNext(index + 1))
      }
      deferToIdle(() => fitNext(0))
    }
  )

  // Cached passes apply synchronously; otherwise each family runs in its
  // own idle callback and both land together.
  const scheduleObservedConfidence = memo(
    // compactCalendar as in the Insights view, which also lets the sleep
    // and readiness pass come from its memo.
    (metrics: DailyMetricRow[], entries: TagEntryRow[], compactCalendar: boolean) => {
      observedToken += 1
      const token = observedToken
      const night = peekInsightConfidence(metrics, entries, { compactCalendar })
      const activity = peekInsightConfidence(metrics, entries, {
        family: activityObservedFamily,
        compactCalendar
      })
      if (night !== undefined && activity !== undefined) {
        observedConfidence = combineObserved(night, activity)
        return
      }
      observedConfidence = null
      deferToIdle(() => {
        if (token !== observedToken) return
        const nightModel = calculateInsightConfidenceMemoized(metrics, entries, {
          compactCalendar
        })
        deferToIdle(() => {
          if (token !== observedToken) return
          observedConfidence = combineObserved(
            nightModel,
            calculateInsightConfidenceMemoized(metrics, entries, {
              family: activityObservedFamily,
              compactCalendar
            })
          )
          invalidate()
        })
      })
    }
  )

  // Row badge: the single target category's confidence, or for combined
  // targets the weakest confidence among categories the tag actually moves.
  function contributionConfidence(contribution: {
    confidences: Record<ScoreCategory, ConfidenceLevel | null>
    weightedDeltas: Record<ScoreCategory, number>
  }): ConfidenceLevel | null {
    const levels: ConfidenceLevel[] = []
    for (const key of optimalTargetCategories) {
      const level = contribution.confidences[key]
      if (level === null) continue
      if (
        optimalTargetCategories.length > 1 &&
        contribution.weightedDeltas[key] === 0
      ) {
        continue
      }
      levels.push(level)
    }
    if (levels.length === 0) return null
    return levels.reduce((weakest, level) =>
      confidenceRank[level] < confidenceRank[weakest] ? level : weakest
    )
  }

  // A row the model could not attest in any target category it covers: its
  // 0 means "not enough evidence", not a measured lack of effect (#103).
  // Categories still on observed averages always count as attested.
  function isUnattested(row: { unattested: Record<ScoreCategory, boolean> }) {
    return (
      availableTargetCategories.length > 0 &&
      availableTargetCategories.every((key) => row.unattested[key])
    )
  }

  // Unattested rows go last, so the list leads with what is known.
  function attestedFirst(rows: OptimalRow[]) {
    return [
      ...rows.filter((row) => !isUnattested(row)),
      ...rows.filter((row) => isUnattested(row))
    ]
  }

  function setOptimalTarget(target: OptimalTarget) {
    optimalTarget = target
    localStorage.setItem(optimalTargetSettingKey, target)
  }

  function persistOptimalOverrides() {
    saveOptimalOverrides(optimalExcludedTags, optimalIncludedTags)
  }

  // The overrides apply to every target, and a tag can be in the best day of
  // one target and not of another. So each button replaces the tag's earlier
  // override instead of only undoing it, which makes one click enough.
  function removeOptimalTag(tag: string) {
    optimalIncludedTags = optimalIncludedTags.filter((item) => item !== tag)
    optimalExcludedTags = [
      ...optimalExcludedTags.filter((item) => item !== tag),
      tag
    ]
    persistOptimalOverrides()
  }

  function addOptimalTag(tag: string) {
    optimalExcludedTags = optimalExcludedTags.filter((item) => item !== tag)
    optimalIncludedTags = [
      ...optimalIncludedTags.filter((item) => item !== tag),
      tag
    ]
    persistOptimalOverrides()
  }

  function resetOptimalTags() {
    optimalExcludedTags = []
    optimalIncludedTags = []
    persistOptimalOverrides()
  }

  function tagRow(row: OptimalRow, barMax: number, mode: "remove" | "add") {
    const confidence = contributionConfidence(row)
    const unattested = isUnattested(row)

    return h(
      "div",
      {
        class: [
          "optimal-tag-row",
          { "optimal-low-confidence": confidence === "low" || unattested }
        ]
      },
      h(
        "div",
        { class: "optimal-tag-name" },
        h(
          "div",
          { class: "optimal-tag-title" },
          h("strong", null, formatTagLabel(row.tag)),
          " ",
          confidence &&
            h(
              "span",
              { class: `confidence-badge ${confidence}` },
              confidenceBadgeLabel(confidence)
            )
        ),
        " ",
        h(
          "span",
          null,
          `${row.daysWithTag} nights` +
            (unattested
              ? "\u00a0· not enough evidence yet"
              : scoreCategories
                  .map(
                    (category) =>
                      `\u00a0· ${category.label} ${
                        row.unattested[category.key]
                          ? "unclear"
                          : formatDelta(row.weightedDeltas[category.key])
                      }`
                  )
                  .join(""))
        )
      ),
      " ",
      h(
        "div",
        { class: "bar-track" },
        h("span", {
          class: `bar-fill ${row.targetImpact < 0 ? "harmful" : "tagged"}`,
          style: `width: ${optimalTagBarWidth(Math.abs(row.targetImpact), barMax)}`
        })
      ),
      " ",
      h(
        "strong",
        {
          class: `optimal-tag-value ${unattested ? "neutral" : impactTone(row.targetImpact)}`,
          title: unattested
            ? "The model cannot tell yet whether this tag helps or hurts, so it adds nothing to the estimate."
            : undefined
        },
        unattested ? "n/a" : formatDelta(row.targetImpact)
      ),
      " ",
      mode === "remove"
        ? h(
            "button",
            {
              type: "button",
              class: "optimal-tag-action",
              title: "Remove from optimal day",
              "aria-label": `Remove ${formatTagLabel(row.tag)} from your optimal day`,
              on: { click: () => removeOptimalTag(row.tag) }
            },
            "×"
          )
        : h(
            "button",
            {
              type: "button",
              class: "optimal-tag-action",
              title: "Add to optimal day",
              "aria-label": `Add ${formatTagLabel(row.tag)} to your optimal day`,
              on: { click: () => addOptimalTag(row.tag) }
            },
            "+"
          )
    )
  }

  function render(): Child {
    const { analysisMetrics, analysisEntries, dailyMetrics } = props
    const hasLocalData = dailyMetrics.length > 0

    // Saved overrides may use another case spelling of a tag than the one
    // the analysis now shows; move them onto it so they keep applying.
    const canonicalTagLabels = getCanonicalTagLabels(analysisEntries)
    const excluded = alignTagLabels(optimalExcludedTags, canonicalTagLabels)
    const included = alignTagLabels(optimalIncludedTags, canonicalTagLabels)

    if (
      excluded.join("\n") !== optimalExcludedTags.join("\n") ||
      included.join("\n") !== optimalIncludedTags.join("\n")
    ) {
      optimalExcludedTags = excluded
      optimalIncludedTags = included
      saveOptimalOverrides(excluded, included)
    }

    scheduleOptimalModels(dailyMetrics, analysisEntries)
    scheduleObservedConfidence(
      analysisMetrics,
      analysisEntries,
      analysisMetrics.length < dailyMetrics.length
    )

    const modelsReady = adjustedModels !== null
    const optimalHasOverrides =
      optimalExcludedTags.length > 0 || optimalIncludedTags.length > 0
    const optimalDay = getOptimalDay(
      analysisMetrics,
      analysisEntries,
      optimalTarget,
      optimalExcludedTags,
      optimalIncludedTags,
      dailyMetrics,
      adjustedModels,
      observedConfidence
    )
    const optimalDayFull = getOptimalDayFull(
      optimalHasOverrides,
      optimalDay,
      analysisMetrics,
      analysisEntries,
      optimalTarget,
      dailyMetrics,
      adjustedModels,
      observedConfidence
    )
    const optimalEstimateDiffs = scoreCategories.reduce(
      (diffs, category) => {
        const adjusted = optimalDay.estimates[category.key]
        const full = optimalDayFull.estimates[category.key]

        diffs[category.key] =
          adjusted === null || full === null
            ? null
            : Math.round((adjusted - full) * 10) / 10

        return diffs
      },
      {} as Record<ScoreCategory, number | null>
    )
    // Shared bar scale across both optimal lists: every bar is sized against
    // the largest absolute impact anywhere, so green and red bar lengths
    // stay comparable and no bar can overflow its track (forced includes can
    // make every contribution negative).
    const optimalImpactBarMax = Math.max(
      0,
      ...optimalDay.contributions.map((row) => Math.abs(row.targetImpact)),
      ...optimalDay.otherEligibleTags.map((row) => Math.abs(row.targetImpact))
    )

    optimalTargetCategories =
      optimalTargets.find((option) => option.id === optimalTarget)
        ?.categories ?? []
    availableTargetCategories = optimalTargetCategories.filter(
      (key) => optimalDay.baselines[key] !== null
    )
    const unattestedOthers =
      optimalDay.otherEligibleTags.filter(isUnattested).length

    // Target categories still running on observed averages because their
    // model is below its data gates; drives the honesty note above the list.
    const fallbackCategories = modelsReady
      ? optimalTargetCategories.filter(
          (key) => !optimalDay.adjustedCategories.includes(key)
        )
      : []
    const fallbackCategoryLabels = scoreCategories
      .filter((category) => fallbackCategories.includes(category.key))
      .map((category) => category.label)
      .join(", ")

    return [
      h(
        "section",
        { class: "metric-grid", "aria-label": "Optimal day estimates" },
        scoreCategories.map((category) => {
          const diff = optimalEstimateDiffs[category.key]

          return h(
            "article",
            {
              class: [
                `metric-card ${scoreRangeTone(optimalDay.estimates[category.key])}`,
                { dimmed: !optimalTargetCategories.includes(category.key) }
              ]
            },
            h("p", null, `${category.label} estimate`),
            " ",
            h(
              "strong",
              null,
              modelsReady
                ? formatOptimalScore(optimalDay.estimates[category.key])
                : "..."
            ),
            " ",
            h(
              "small",
              null,
              `baseline ${formatOptimalScore(optimalDay.baselines[category.key])} · best days ${formatOptimalScore(optimalDay.bestDayAverages[category.key])}`
            ),
            " ",
            h(
              "span",
              null,
              modelsReady
                ? formatNullableDelta(optimalDay.estimateDeltas[category.key])
                : "..."
            ),
            " ",
            modelsReady &&
              optimalHasOverrides &&
              diff !== null &&
              diff !== 0 &&
              h(
                "span",
                { class: `optimal-vs ${(diff ?? 0) < 0 ? "optimal-down" : "optimal-up"}` },
                `${formatDelta(diff ?? 0)} vs optimal`
              )
          )
        })
      ),
      " ",
      h(
        "section",
        { class: "optimal-workspace" },
        h(
          "div",
          { class: "analysis-panel optimal-panel" },
          h(
            "div",
            { class: "panel-heading optimal-heading" },
            h(
              "div",
              null,
              h("p", { class: "section-kicker" }, "Optimal Day"),
              " ",
              h("h2", null, "Your best-day tag set")
            ),
            " ",
            h(
              "div",
              {
                class: "segmented-control",
                "aria-label": "Optimization target"
              },
              optimalTargets.map((targetOption) =>
                h(
                  "button",
                  {
                    type: "button",
                    class: { active: optimalTarget === targetOption.id },
                    on: { click: () => setOptimalTarget(targetOption.id) }
                  },
                  targetOption.label
                )
              )
            )
          ),
          " ",
          methodDetails(),
          " ",
          modelsReady &&
            hasLocalData &&
            fallbackCategories.length > 0 &&
            h(
              "p",
              { class: "optimal-mode-note" },
              `${fallbackCategoryLabels} estimates use observed averages until the model can fit: it needs 60 days with that score between your first tag and the day after your last one, and at least one tag logged on 5 or more of those days and absent on at least 8.`
            ),
          " ",
          h(
            "div",
            { class: "optimal-list-heading" },
            h(
              "h3",
              null,
              `In your optimal day (${optimalDay.contributions.length})`
            ),
            " ",
            optimalHasOverrides &&
              h(
                "button",
                {
                  type: "button",
                  class: "optimal-reset",
                  on: { click: resetOptimalTags }
                },
                "Reset to optimal"
              )
          ),
          " ",
          !modelsReady && hasLocalData
            ? h("p", { class: "empty-state" }, "Computing adjusted effects...")
            : optimalDay.contributions.length > 0
              ? h(
                  "div",
                  { class: "optimal-tag-list" },
                  attestedFirst(optimalDay.contributions).map((row) =>
                    tagRow(row, optimalImpactBarMax, "remove")
                  )
                )
              : h(
                  "p",
                  { class: "empty-state", key: "empty" },
                  hasLocalData
                    ? optimalHasOverrides
                      ? "You removed every contributing tag. Add tags back below or reset to optimal."
                      : `No tag with ${OPTIMAL_MIN_TAGGED_DAYS}+ tagged nights lifts this target yet. Keep tagging to unlock your optimal day.`
                    : "Import your Oura data to see your optimal day."
                ),
          " ",
          modelsReady &&
            optimalDay.otherEligibleTags.length > 0 &&
            h(
              "details",
              { class: "optimal-method optimal-others" },
              h(
                "summary",
                null,
                `Not in your optimal day (${optimalDay.otherEligibleTags.length})` +
                  (unattestedOthers > 0
                    ? `, ${unattestedOthers} without enough evidence yet`
                    : "")
              ),
              " ",
              h(
                "div",
                { class: "optimal-tag-list" },
                attestedFirst(optimalDay.otherEligibleTags).map((row) =>
                  tagRow(row, optimalImpactBarMax, "add")
                )
              )
            )
        )
      )
    ]
  }

  return {
    update(next) {
      props = next
    },
    render,
    destroy() {
      modelsToken += 1
      observedToken += 1
    }
  }
}

function methodDetails() {
  return h(
    "details",
    { class: "optimal-method" },
    h("summary", null, "How the estimate works"),
    " ",
    h(
      "ul",
      null,
      h(
        "li",
        null,
        "Baseline is your average score across the days in the analysis. When untagged days are excluded in Settings, they are left out of the baseline too."
      ),
      " ",
      h(
        "li",
        null,
        "Best days is the average score of your top 10% of all imported days in that category, tagged or not, even when untagged days are excluded from the analysis. If you have 900 days of data, it is the average of your 90 highest sleep, readiness, or activity scores. It limits how far your tags can lift the estimate, because an optimal day should not promise more than the best days you have actually recorded. If your baseline is already higher, the estimate stays at the baseline."
      ),
      " ",
      h(
        "li",
        null,
        `With enough history, each tag's impact comes from a model that looks at all your tags, the weekday, the season, and your long-term trend at once, so a tag is credited only with what your other habits cannot explain. It also counts the tag's carry-over onto the next day, because an optimal day is a routine you could repeat. Only tags with at least ${OPTIMAL_MIN_TAGGED_DAYS} tagged nights count, so one-off outliers do not skew the estimate.`
      ),
      " ",
      h(
        "li",
        null,
        `The optimal day has its tags on every day and every other eligible tag on none; tags with fewer than ${OPTIMAL_MIN_TAGGED_DAYS} tagged or ${OPTIMAL_MIN_UNTAGGED_DAYS} untagged nights are kept at their usual rate. A tag you already log on most days adds little when kept, because the baseline already includes it, but leaving it out costs its effect on all the days you do log it. Likewise a harmful tag that is left out wins back what it costs you now.`
      ),
      " ",
      h(
        "li",
        null,
        "Model impacts for the selected target (Night = sleep + readiness) add up plainly, since the model has already separated overlapping tags. When a category has too little data for the model, its numbers fall back to observed averages combined with diminishing returns, and a note above the list says so. The optimal set is then tuned so that no single tag added or removed would improve the target estimate."
      ),
      " ",
      h(
        "li",
        null,
        "Each tag's badge shows how sure the model is about its effect; faded rows mean low confidence, not no effect. A tag marked n/a has not enough evidence yet: the model cannot tell whether it helps or hurts, so it adds nothing to the estimate either way, and it is listed last. Where the model is used, two tags that always appear together cannot be told apart, so neither one adds anything to the estimate, and the Insights detail names the tag it cannot be separated from. A category still on observed averages counts each of them with its own observed difference."
      ),
      " ",
      h(
        "li",
        null,
        "The model may refine a tag's effect but never reverse it: when its estimate points against an observed difference with a medium or high confidence badge (the same test Insights shows), the row falls back to the observed averages and dims, so a tag that clearly hurts you can never be recommended for your optimal day. The same observed averages stand in, dimmed, when the model points the same way as such a difference but cannot confirm the size, for example for a tag that comes in a few long stretches like an illness. This fallback is capped at the model's estimated size so effects from co-occurring tags are not counted again."
      ),
      " ",
      h(
        "li",
        null,
        "Remove tags you cannot realistically use, or add other tags from the list below. A removed tag is treated as absent from the day. The cards then show how far your adjusted day sits from the most optimal one."
      ),
      " ",
      h(
        "li",
        null,
        "Each tag's bar and number show what toggling it would do to the target estimate right now: for included tags the points lost by removing them from the day, for the others the effect of adding them to it. A tag that looks good on its own can still show a negative number, when it mostly repeats what stronger tags already cover."
      ),
      " ",
      h(
        "li",
        null,
        "The estimate starts at your baseline and flattens out as it rises toward your best days average. Tags never lift it past that average."
      )
    )
  )
}
