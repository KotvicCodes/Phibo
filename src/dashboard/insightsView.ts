import {
  calculateTagCorrelations,
  getTagDiscoveries,
  type TagMetricCorrelation,
  type TagInsight
} from "../lib/analysis/correlations"
import {
  getAdjustedTagInsights,
  getDiscoveryImpact
} from "../lib/analysis/insightRanking"
import {
  createInsightConfidenceJob,
  peekInsightConfidence,
  type InsightConfidenceModel,
  type InsightPairConfidence
} from "../lib/analysis/insightConfidence"
import type { ConfidenceLevel } from "../lib/analysis/stats"
import {
  calculateTagEffectsMemoized,
  peekTagEffects,
  pooledSteadyStateConfidence,
  type TagEffectsModel
} from "../lib/analysis/tagEffects"
import type { DailyMetricRow, TagEntryRow } from "../lib/db/types"
import { memo, type Component } from "../ui/component"
import { h, type Child } from "../ui/dom"
import {
  buildMetricComparison,
  insightComparisonMetrics,
  type InsightComparison
} from "./comparisons"
import { deferToIdle } from "./deferToIdle"
import { impactTone } from "./exploreImpacts"
import {
  comparisonWidth,
  confidenceBadgeLabel,
  formatComparisonAverage,
  formatDelta,
  formatMetricDelta,
  formatNullableDelta,
  formatScoreTrend,
  metricLabel,
  metricPlainLabel
} from "./format"
import {
  formatScoreWeekDetail,
  summarizeScoreWeek,
  type SummaryScoreKey
} from "./scoreSummary"
import { scoreRangeTone, type ScoreRangeTone } from "./scoreTones"
import { buildTagsByDate } from "./tagDays"
import { formatTagLabel } from "./tagLabels"
import "./insightsView.css"

interface MetricSummary {
  detail: string
  label: string
  delta: string
  tone: ScoreRangeTone
  value: string
}

interface InsightStat {
  helper: string
  label: string
  unit: string
  value: string
}

export interface InsightsViewProps {
  // The analysis inputs come straight from the dashboard. This component
  // only exists while the Insights view is open, so tag edits made
  // elsewhere cost nothing here and a fresh mount picks up the latest data.
  analysisMetrics: DailyMetricRow[]
  analysisEntries: TagEntryRow[]
  // The full history, for the model.
  dailyMetrics: DailyMetricRow[]
  // The rows as stored, for the weekly score cards and the discovery anchor
  // date. Manual exports lag behind today, so the anchor sticks to the last
  // day with data. In the other two, a row holds the activity of the day
  // before.
  storedMetrics: DailyMetricRow[]
  today: string
  // Owned by the dashboard so the selection survives switching views.
  selectedInsightKey: string
  setSelectedInsightKey: (key: string) => void
}

function createSummary(
  label: string,
  key: SummaryScoreKey,
  metrics: DailyMetricRow[],
  today: string
): MetricSummary {
  const summary = summarizeScoreWeek(metrics, key, today)

  return {
    detail: formatScoreWeekDetail(summary),
    label,
    value: summary.value === null ? "n/a" : `${Math.round(summary.value)}`,
    delta: formatScoreTrend(summary.trend),
    tone: scoreRangeTone(summary.value)
  }
}

// One tagged/other day split serves all three metric comparisons, so the
// date map is built once per selection instead of once per metric.
function buildSelectedComparisons(
  tag: string,
  metrics: DailyMetricRow[],
  entries: TagEntryRow[]
): InsightComparison[] {
  const currentTagsByDate = buildTagsByDate(entries)
  const taggedDays = metrics.filter((day) =>
    (currentTagsByDate[day.date] ?? []).includes(tag)
  )
  const untaggedDays = metrics.filter(
    (day) => !(currentTagsByDate[day.date] ?? []).includes(tag)
  )

  return insightComparisonMetrics.map((item) => ({
    ...item,
    comparison: buildMetricComparison(taggedDays, untaggedDays, item.metric)
  }))
}

function insightKey(item: TagInsight) {
  return `${item.tag}-${item.metric}`
}

const getSummaries = memo((metrics: DailyMetricRow[], today: string) => [
  createSummary("Sleep", "sleepScore", metrics, today),
  createSummary("Readiness", "readinessScore", metrics, today),
  createSummary("Activity", "activityScore", metrics, today)
])

export function createInsightsView(
  initialProps: InsightsViewProps,
  invalidate: () => void
): Component<InsightsViewProps> {
  let props = initialProps
  let correlations: TagMetricCorrelation[] = []
  let detailPanel: HTMLElement | null = null

  // Confidence tests the WHOLE candidate pool the ranking selected from
  // and corrects across it (Benjamini-Hochberg), because the displayed
  // insights are picked for having extreme deltas and raw p-values on the
  // winners would be optimistic. Testing every tag is too heavy to run
  // synchronously while rendering, so it runs deferred like the model fits,
  // in slices of about this many milliseconds.
  const INSIGHT_CONFIDENCE_SLICE_MS = 40
  let insightConfidenceModel: InsightConfidenceModel | null = null
  let insightConfidenceToken = 0
  let insightFamilySize = 0
  // Adjusted effects run on the full history (trimmed to the tagging span
  // inside the model), not the exclude-untagged filtered sample: untagged
  // days inside the span are what identifies each tag's own contribution.
  let sleepEffects: TagEffectsModel | null = null
  let readinessEffects: TagEffectsModel | null = null
  let effectsReady = false
  let effectsToken = 0

  const getCorrelations = memo(calculateTagCorrelations)
  const getDiscoveries = memo(getTagDiscoveries)
  const getSelectedComparisons = memo(buildSelectedComparisons)
  const getInsights = memo(
    (
      ready: boolean,
      sleep: TagEffectsModel | null,
      readiness: TagEffectsModel | null,
      tagCorrelations: TagMetricCorrelation[],
      confidenceModel: InsightConfidenceModel | null
    ) =>
      ready
        ? getAdjustedTagInsights(
            { sleepScore: sleep, readinessScore: readiness },
            tagCorrelations,
            confidenceModel
          )
        : { rewarding: [], concerning: [] }
  )
  // Recomputed whenever the deferred passes land, so a discovery picks up
  // the guarded model effect and the corrected badge as soon as they exist
  // instead of staying on the first naive value it rendered with.
  const getDiscoveryImpacts = memo(
    (
      discoveries: ReturnType<typeof getTagDiscoveries>,
      tagCorrelations: TagMetricCorrelation[],
      sleep: TagEffectsModel | null,
      readiness: TagEffectsModel | null,
      confidenceModel: InsightConfidenceModel | null
    ) =>
      new Map(
        discoveries.map((discovery) => [
          discovery.tag,
          getDiscoveryImpact(
            tagCorrelations.find((item) => item.tag === discovery.tag),
            { sleepScore: sleep, readinessScore: readiness },
            confidenceModel
          )
        ])
      )
  )

  const scheduleInsightConfidence = memo(
    // compactCalendar: the exclude-untagged setting dropped days, so the
    // permutation calendar skips missing days instead of treating them as
    // unscored gaps.
    (metrics: DailyMetricRow[], entries: TagEntryRow[], compactCalendar: boolean) => {
      insightConfidenceToken += 1
      const token = insightConfidenceToken
      const cached = peekInsightConfidence(metrics, entries, { compactCalendar })
      if (cached !== undefined) {
        insightConfidenceModel = cached
        return
      }
      insightConfidenceModel = null
      // One test per tag and score, run in slices across idle callbacks so
      // a long history with many real effects cannot freeze the page. The
      // job starts in the first slice, so a view closed before it does no
      // work at all.
      let job: ReturnType<typeof createInsightConfidenceJob> | null = null
      const runSlice = () => {
        if (token !== insightConfidenceToken) return
        job ??= createInsightConfidenceJob(metrics, entries, { compactCalendar })
        const result = job.run(INSIGHT_CONFIDENCE_SLICE_MS)
        if (result === null) {
          deferToIdle(runSlice)
          return
        }
        insightConfidenceModel = result
        invalidate()
      }
      deferToIdle(runSlice)
    }
  )

  // The two model fits are the most expensive work on this view, so they
  // must not run synchronously during mount or the whole page freezes
  // before first paint. Cached results apply immediately; otherwise each
  // metric gets its own idle callback so no single block runs long, and
  // the token discards stale runs when the inputs change mid-flight.
  const scheduleTagEffects = memo(
    (metrics: DailyMetricRow[], entries: TagEntryRow[]) => {
      effectsToken += 1
      const token = effectsToken
      const cachedSleep = peekTagEffects(metrics, entries, "sleepScore")
      const cachedReadiness = peekTagEffects(
        metrics,
        entries,
        "readinessScore"
      )
      if (cachedSleep !== undefined && cachedReadiness !== undefined) {
        sleepEffects = cachedSleep
        readinessEffects = cachedReadiness
        effectsReady = true
        return
      }
      effectsReady = false
      // The previous data's fits must not pair with the new observed
      // numbers while the new fits compute; without models, discoveries
      // fall back to observed values, as they do at mount.
      sleepEffects = null
      readinessEffects = null
      deferToIdle(() => {
        if (token !== effectsToken) return
        sleepEffects = calculateTagEffectsMemoized(
          metrics,
          entries,
          "sleepScore"
        )
        invalidate()
        deferToIdle(() => {
          if (token !== effectsToken) return
          readinessEffects = calculateTagEffectsMemoized(
            metrics,
            entries,
            "readinessScore"
          )
          effectsReady = true
          invalidate()
        })
      })
    }
  )

  function confidenceHelper(
    confidence: InsightPairConfidence | null | undefined,
    daysWithTag: number,
    daysWithoutTag: number
  ) {
    if (confidence === undefined) {
      return "checking this gap against your other tags"
    }
    if (confidence?.qValue == null) {
      return `${daysWithTag} of ${daysWithTag + daysWithoutTag} nights tagged`
    }
    const percent = Math.round(confidence.qValue * 100)
    const family = `after checking all ${insightFamilySize} tag and score pairs`
    return percent < 1
      ? `${family}, under 1% of gaps this striking would be flukes`
      : `${family}, about ${percent}% of gaps this striking would be flukes`
  }

  function adjustedEffectStats(
    item: TagInsight,
    model: TagEffectsModel | null,
    ready: boolean,
    pooledConfidence: Map<string, ConfidenceLevel>
  ): InsightStat[] {
    if (!ready) {
      return [
        {
          helper: "computing adjusted effects",
          label: "Adjusted",
          unit: "",
          value: "..."
        }
      ]
    }
    if (model === null) {
      return [
        {
          helper: "not enough data for adjusted effects yet",
          label: "Adjusted",
          unit: "",
          value: "n/a"
        }
      ]
    }
    const effect = model.effects.get(item.tag)
    // A coefficient the data cannot separate from another column is an
    // arbitrary split, so it is not shown as an effect at all.
    const inseparable =
      effect !== undefined &&
      (!effect.sameDayIdentifiable || !effect.nextDayIdentifiable)
    if (inseparable) {
      return [
        {
          helper: `can't be separated from ${formatConfounders(effect.confoundedWith)}: your history does not have enough independent examples to tell their effects apart`,
          label: "Adjusted",
          unit: "",
          value: "n/a"
        }
      ]
    }
    const stats: InsightStat[] = [
      {
        helper:
          effect?.sameDayEffect == null
            ? "needs more tagged nights inside the model"
            : `holding other tags, weekday, season, and trend constant (${confidenceBadgeLabel(effect.sameDayConfidence ?? "low").toLowerCase()} confidence)`,
        label: "Adjusted",
        unit: effect?.sameDayEffect == null ? "" : "pts",
        value:
          effect?.sameDayEffect == null
            ? "n/a"
            : formatDelta(effect.sameDayEffect)
      }
    ]
    if (effect?.nextDayEffect != null) {
      stats.push({
        helper: `carry-over on the following day (${confidenceBadgeLabel(effect.nextDayConfidence ?? "low").toLowerCase()} confidence)`,
        label: "Next day",
        unit: "pts",
        value: formatDelta(effect.nextDayEffect)
      })
    } else {
      stats.push({
        helper: "not enough next-day data",
        label: "Next day",
        unit: "",
        value: "n/a"
      })
    }
    // The card ranks on the steady-state contrast (the full sum of the
    // columns the tag earned, so also a lag-only one), which has its own
    // precision and the same badge the card shows: corrected across both
    // score models, the family the cards are picked from.
    if (effect?.steadyStateEffect != null) {
      const level = pooledConfidence.get(`${model.metric}:${item.tag}`) ?? null
      stats.push({
        helper:
          level === null
            ? "same-day plus carry-over, the effect the card ranks on"
            : `same-day plus carry-over, the effect the card ranks on (${confidenceBadgeLabel(level).toLowerCase()} confidence)`,
        label: "Steady state",
        unit: "pts",
        value: formatDelta(effect.steadyStateEffect)
      })
    }
    return stats
  }

  function formatConfounders(labels: string[]) {
    const names = labels.map((label) =>
      label.startsWith("a combination") || label.startsWith("the ") || /days$/.test(label)
        ? label
        : formatTagLabel(label)
    )
    return names.length <= 1
      ? (names[0] ?? "another tag")
      : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
  }

  function createInsightStats(
    item: TagInsight,
    metrics: DailyMetricRow[],
    confidence: InsightPairConfidence | null | undefined,
    effectsModel: TagEffectsModel | null,
    effectsModelReady: boolean,
    pooledConfidence: Map<string, ConfidenceLevel>
  ): InsightStat[] {
    const correlation = correlations.find((correlation) => correlation.tag === item.tag)
    const daysWithoutTag =
      correlation?.daysWithoutTag ??
      Math.max(metrics.length - item.daysWithTag, 0)
    const metricStats = correlation
      ? ([
          {
            helper: "average HRV difference",
            label: "HRV",
            metric: "averageHrv",
            unit: "ms"
          },
          {
            helper: "resting heart rate difference",
            label: "RHR",
            metric: "restingHeartRate",
            unit: "bpm"
          },
          {
            helper: "high stress time difference",
            label: "Stress",
            metric: "stressHighMinutes",
            unit: "min"
          },
          {
            helper: "high recovery time difference",
            label: "Recovery",
            metric: "recoveryHighMinutes",
            unit: "min"
          }
        ] as const)
          .map((stat) => ({
            helper: stat.helper,
            label: stat.label,
            unit: stat.unit,
            value: formatMetricDelta(correlation.deltas[stat.metric])
          }))
          .filter((stat) => stat.value !== "n/a")
      : []

    return [
      {
        helper: `nights with ${formatTagLabel(item.tag)}`,
        label: "Tagged",
        unit: item.daysWithTag === 1 ? "night" : "nights",
        value: `${item.daysWithTag}`
      },
      {
        helper: `nights without ${formatTagLabel(item.tag)}`,
        label: "Other",
        unit: daysWithoutTag === 1 ? "night" : "nights",
        value: `${daysWithoutTag}`
      },
      {
        helper: confidenceHelper(confidence, item.daysWithTag, daysWithoutTag),
        label: "Confidence",
        unit: "",
        value:
          confidence === undefined
            ? "..."
            : confidenceBadgeLabel(confidence?.level ?? "low")
      },
      {
        helper: `observed ${metricLabel(item.metric)} difference on tagged nights`,
        label: "Effect",
        unit: "pts",
        // The card's delta is the adjusted steady-state effect once models
        // land, so the observed row reads from the raw correlation instead.
        value: formatMetricDelta(correlation?.deltas[item.metric] ?? null)
      },
      ...adjustedEffectStats(
        item,
        effectsModel,
        effectsModelReady,
        pooledConfidence
      ),
      ...metricStats
    ]
  }

  let discoveryImpacts = new Map<string, ReturnType<typeof getDiscoveryImpact>>()

  function discoveryImpact(tag: string) {
    return discoveryImpacts.get(tag) ?? null
  }

  function discoveryAction(tag: string, reason: "new" | "neglected") {
    const impact = discoveryImpact(tag)

    if (!impact) {
      return reason === "new" ? "Track a few more nights" : "Try again soon"
    }

    if (impact.delta > 0) {
      return `May improve ${metricPlainLabel(impact.metric).toLowerCase()}`
    }

    if (impact.delta < 0) {
      return `May reduce ${metricPlainLabel(impact.metric).toLowerCase()}`
    }

    return "Keep observing"
  }

  // In a narrow window the detail sits below the cards, where choosing
  // another card would change nothing on screen.
  function showDetail() {
    if (
      detailPanel &&
      detailPanel.getBoundingClientRect().top > window.innerHeight * 0.75
    ) {
      detailPanel.scrollIntoView({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
        block: "start"
      })
    }
  }

  function insightCards(
    items: TagInsight[],
    kind: "rewarding" | "concerning",
    selectedInsight: TagInsight | undefined,
    insightConfidenceMap: Map<string, InsightPairConfidence> | null,
    rankingReady: boolean
  ): Child {
    if (items.length === 0) {
      return (
        rankingReady &&
        h(
          "p",
          { class: "empty-state" },
          kind === "rewarding"
            ? "No supported positive pattern yet."
            : "No supported concerning pattern yet."
        )
      )
    }

    return items.map((item) => {
      const level = insightConfidenceMap?.get(insightKey(item))?.level
      const selected =
        selectedInsight !== undefined &&
        insightKey(item) === insightKey(selectedInsight)

      return h(
        "button",
        {
          type: "button",
          "aria-pressed": selected,
          class: [
            "insights-correlation-card",
            kind === "rewarding" ? "insights-rewarding" : "insights-concerning",
            {
              selected,
              "insights-low-confidence": level === "low"
            }
          ],
          on: {
            click: () => {
              props.setSelectedInsightKey(insightKey(item))
              showDetail()
            }
          }
        },
        h(
          "div",
          { class: "insights-correlation-title" },
          h("h4", null, formatTagLabel(item.tag)),
          " ",
          h("span", null, `${item.daysWithTag} nights`),
          " ",
          insightConfidenceMap &&
            h(
              "span",
              {
                class: `confidence-badge ${level ?? "low"}`,
                title:
                  "Confidence in the observed contrast between tagged and untagged nights"
              },
              confidenceBadgeLabel(level ?? "low")
            ),
          " ",
          item.adjustedConfidence &&
            h(
              "span",
              {
                class: `confidence-badge insights-model ${item.adjustedConfidence}`,
                title:
                  "Confidence in the adjusted effect the card shows, from the model"
              },
              `${confidenceBadgeLabel(item.adjustedConfidence)} model`
            )
        ),
        " ",
        h(
          "strong",
          { class: `score-impact ${impactTone(item.delta)}` },
          h("span", null, metricLabel(item.metric)),
          " ",
          h("b", null, formatDelta(item.delta))
        )
      )
    })
  }

  function discoveryList(
    discoveries: ReturnType<typeof getTagDiscoveries>
  ): Child {
    if (discoveries.length === 0) {
      return h(
        "article",
        null,
        h(
          "div",
          { class: "insights-discovery-main" },
          h("span", { class: "insights-discovery-badge insights-neglected" }, "Pending"),
          " ",
          h(
            "div",
            null,
            h("strong", null, "No new tags yet"),
            " ",
            h("span", null, "Tag a behavior for a few nights")
          )
        ),
        " ",
        h(
          "div",
          { class: "discovery-meta insights-discovery-meta" },
          h("strong", null, "n/a")
        )
      )
    }

    return discoveries.map((item) => {
      const impact = discoveryImpact(item.tag)

      return h(
        "article",
        null,
        h(
          "div",
          { class: "insights-discovery-main" },
          h(
            "span",
            {
              class: `insights-discovery-badge ${item.reason === "new" ? "insights-new" : "insights-neglected"}`
            },
            item.reason === "new" ? "New" : "Neglected"
          ),
          " ",
          h(
            "div",
            null,
            h("strong", null, formatTagLabel(item.tag)),
            " ",
            h("span", null, discoveryAction(item.tag, item.reason))
          )
        ),
        " ",
        h(
          "div",
          { class: "discovery-meta insights-discovery-meta" },
          impact
            ? [
                impact.confidence &&
                  h(
                    "span",
                    { class: `confidence-badge ${impact.confidence}` },
                    confidenceBadgeLabel(impact.confidence ?? "low")
                  ),
                " ",
                h(
                  "strong",
                  { class: `score-impact ${impactTone(impact.delta ?? null)}` },
                  h("span", null, metricLabel(impact.metric ?? "sleepScore")),
                  " ",
                  h("b", null, formatDelta(impact.delta ?? 0))
                )
              ]
            : h(
                "strong",
                { class: "score-impact neutral" },
                h("span", null, "Impact"),
                " ",
                h("b", null, "n/a")
              ),
          " ",
          h(
            "span",
            null,
            `${item.daysWithTag} ${item.daysWithTag === 1 ? "night" : "nights"}`
          )
        )
      )
    })
  }

  function comparisonChart(comparisons: InsightComparison[]) {
    return h(
      "div",
      {
        class: "comparison-chart",
        "aria-label": "Selected insight comparison"
      },
      comparisons.map((item) =>
        h(
          "article",
          null,
          h(
            "div",
            { class: "comparison-heading" },
            h("strong", null, item.label),
            " ",
            h("span", null, formatNullableDelta(item.comparison.delta))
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
          )
        )
      )
    )
  }

  function render(): Child {
    const { analysisMetrics, analysisEntries, dailyMetrics } = props

    correlations = getCorrelations(analysisMetrics, analysisEntries)
    // Fewer analysis days than imported days means the exclude-untagged
    // setting dropped some.
    scheduleInsightConfidence(
      analysisMetrics,
      analysisEntries,
      analysisMetrics.length < dailyMetrics.length
    )
    scheduleTagEffects(dailyMetrics, analysisEntries)

    // Cards rank by the model's guarded adjusted effects once BOTH deferred
    // passes land: the fits, and the observed-confidence family the sign
    // guard anchors to (the model must never flip the direction of a strong
    // significant observed effect). Until then the lists show a computing
    // state instead of rankings that would reorder a beat later.
    const rankingReady = effectsReady && insightConfidenceModel !== null
    const insights = getInsights(
      rankingReady,
      sleepEffects,
      readinessEffects,
      correlations,
      insightConfidenceModel
    )
    const allInsights = [...insights.rewarding, ...insights.concerning]
    const selectedInsight =
      allInsights.find(
        (insight) => insightKey(insight) === props.selectedInsightKey
      ) ?? allInsights[0]
    const lastStoredDate = props.storedMetrics.at(-1)?.date ?? props.today
    const lastAnalyzedDate = analysisMetrics.at(-1)?.date ?? lastStoredDate
    const latestMetricDate =
      lastAnalyzedDate < lastStoredDate ? lastAnalyzedDate : lastStoredDate
    const discoveries = getDiscoveries(analysisEntries, latestMetricDate)
    const selectedComparisons = selectedInsight
      ? getSelectedComparisons(
          selectedInsight.tag,
          analysisMetrics,
          analysisEntries
        )
      : []
    const insightConfidenceMap = insightConfidenceModel?.results ?? null

    insightFamilySize = insightConfidenceModel?.familySize ?? 0
    // Adjusted values need both models: the sleep fit lands first, and a
    // badge from it alone would skip the readiness side of the correction.
    discoveryImpacts = getDiscoveryImpacts(
      discoveries,
      correlations,
      effectsReady ? sleepEffects : null,
      effectsReady ? readinessEffects : null,
      insightConfidenceModel
    )

    const selectedStats = selectedInsight
      ? createInsightStats(
          selectedInsight,
          analysisMetrics,
          // Undefined while the deferred pass is still computing, null when
          // the pair was untestable.
          insightConfidenceMap === null
            ? undefined
            : (insightConfidenceMap.get(insightKey(selectedInsight)) ?? null),
          selectedInsight.metric === "sleepScore"
            ? sleepEffects
            : readinessEffects,
          effectsReady,
          pooledSteadyStateConfidence([sleepEffects, readinessEffects])
        )
      : []
    // The weekly cards summarize the scores themselves, not a tag contrast,
    // so they read every imported day: the exclude-untagged setting would
    // otherwise count excluded days as unscored and anchor the window on
    // the latest tagged day instead of the latest day with data.
    const summaries = getSummaries(props.storedMetrics, props.today)

    return [
      h(
        "section",
        { class: "metric-grid", "aria-label": "Metric summary" },
        summaries.map((summary) =>
          h(
            "article",
            { class: `metric-card ${summary.tone}` },
            h("p", null, summary.label),
            " ",
            h("strong", null, summary.value),
            " ",
            h("small", null, summary.detail),
            " ",
            h("span", null, summary.delta)
          )
        )
      ),
      " ",
      h(
        "section",
        { class: "workspace insights-workspace" },
        h(
          "div",
          { class: "analysis-panel" },
          h(
            "div",
            { class: "panel-heading" },
            h(
              "div",
              null,
              h("p", { class: "section-kicker" }, "Most Impactful"),
              " ",
              h("h2", null, "What deserves attention")
            )
          ),
          " ",
          h(
            "div",
            { class: "insights-layout" },
            h(
              "section",
              { class: "insights-column" },
              h("h3", null, "Rewarding"),
              " ",
              h(
                "div",
                { class: "insights-stack" },
                !rankingReady &&
                  h("p", { class: "empty-state" }, "Computing adjusted effects..."),
                " ",
                insightCards(
                  insights.rewarding,
                  "rewarding",
                  selectedInsight,
                  insightConfidenceMap,
                  rankingReady
                )
              )
            ),
            " ",
            h(
              "section",
              { class: "insights-column" },
              h("h3", null, "Concerning"),
              " ",
              h(
                "div",
                { class: "insights-stack" },
                !rankingReady &&
                  h("p", { class: "empty-state" }, "Computing adjusted effects..."),
                " ",
                insightCards(
                  insights.concerning,
                  "concerning",
                  selectedInsight,
                  insightConfidenceMap,
                  rankingReady
                )
              )
            )
          ),
          " ",
          h(
            "div",
            { class: "insights-discoveries" },
            h(
              "div",
              { class: "panel-heading compact" },
              h(
                "div",
                null,
                h("p", { class: "section-kicker" }, "Discoveries"),
                " ",
                h("h2", null, "New or neglected tags")
              )
            ),
            " ",
            h("div", { class: "insights-discovery-list" }, discoveryList(discoveries))
          )
        ),
        " ",
        h(
          "div",
          { class: "trend-panel", ref: (node) => (detailPanel = node) },
          h(
            "div",
            { class: "panel-heading" },
            h(
              "div",
              null,
              h("p", { class: "section-kicker" }, "Insight detail"),
              " ",
              h(
                "h2",
                null,
                selectedInsight
                  ? formatTagLabel(selectedInsight.tag)
                  : "Select an insight"
              )
            ),
            " ",
            selectedInsight &&
              h(
                "span",
                { class: `score-impact ${impactTone(selectedInsight.delta)}` },
                h("span", null, metricLabel(selectedInsight.metric)),
                " ",
                h("b", null, formatDelta(selectedInsight.delta))
              )
          ),
          " ",
          selectedInsight && selectedComparisons.length > 0
            ? comparisonChart(selectedComparisons)
            : h(
                "p",
                { class: "empty-state" },
                "Select an insight to compare tagged nights."
              ),
          " ",
          selectedInsight?.evidence === "observed-conflict"
            ? h(
                "p",
                { class: "insights-evidence-note" },
                "The model disagrees with the observed direction for this tag, so the card shows the observed effect instead. More nights may untangle the tag from the context it travels with."
              )
            : selectedInsight?.evidence === "observed"
              ? h(
                  "p",
                  { class: "insights-evidence-note" },
                  "The model cannot estimate this tag confidently yet, so the card shows the observed effect."
                )
              : null,
          " ",
          h(
            "div",
            {
              class: "insights-detail-stats",
              "aria-label": "Selected insight stats"
            },
            selectedStats.map((stat) =>
              h(
                "div",
                null,
                h("span", null, stat.label),
                " ",
                h("p", null, stat.helper),
                " ",
                h(
                  "strong",
                  null,
                  stat.value,
                  " ",
                  stat.unit && h("small", null, stat.unit)
                )
              )
            )
          ),
          " ",
          methodology()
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
      insightConfidenceToken += 1
      effectsToken += 1
    }
  }
}

function methodology() {
  return h(
    "details",
    { class: "insights-methodology" },
    h("summary", null, "How these numbers work"),
    " ",
    h(
      "p",
      null,
      h("strong", null, "Observed"),
      " is the gap between tagged and untagged nights in your current analysis sample, the one shown in the Effect row. Both sides are plain averages, so a tag with no effect shows no gap however many nights it has; an unusual night counts in full, and the confidence badge tests this same gap, so it tells you when a few nights may be behind it. It can blame a tag for something a co-occurring tag did."
    ),
    " ",
    h(
      "p",
      null,
      h("strong", null, "Adjusted"),
      " comes from a model that looks at all your tags, the weekday, the season, and the long-term trend at once, so each tag is credited only with what the others cannot explain. ",
      h("strong", null, "Next day"),
      " is the same model's estimate of the tag's carry-over onto the following day. The rewarding and concerning cards rank tags by the model's total effect, today plus the next-day carry-over, always counting both parts; the model only speaks when that combined effect is at least medium-confident. The observed effect stays the anchor: when the model cannot speak confidently, or points in the opposite direction from a significant observed effect, the card shows the observed effect instead and says so. A tag always carries the context it travels with, and the model is never allowed to argue away what your nights actually looked like."
    ),
    " ",
    h(
      "p",
      null,
      h("strong", null, "Confidence"),
      " reflects a shuffle test of the observed gap, not of the adjusted effect: how often chance alone would produce a gap at least this large. When a tag comes in streaks and your scores drift slowly, whole stretches of days are shuffled together, so a streak lining up with a good or bad spell is not mistaken for an effect. Because these cards show your most extreme tags, the test is corrected for every tag and score pair that was searched; picking winners means chance alone always produces a few big gaps, so the bar rises with the number of tags you track. High means a gap that survives that correction, low means chance could explain it or there are too few nights to tell."
    ),
    " ",
    h(
      "p",
      null,
      "The adjusted model uses every night in your tagging period, including untagged ones, even when the untagged-days setting excludes them from the observed averages. Nights from before your first tag are ignored, since an untracked night is not the same as a night where nothing happened."
    ),
    " ",
    h(
      "p",
      null,
      "A tag logged on back-to-back nights makes its same-day and next-day effects hard to separate; the model then splits the effect between them, so both can look smaller than the observed difference. That is caution, not a bug. A tag that always comes with another tag, or only ever falls on one weekday, cannot be separated at all, so it gets no adjusted effect and the panel says what it is tied to."
    ),
    " ",
    h(
      "p",
      null,
      "The ",
      h("strong", null, "model badge"),
      " rates the steady-state effect, same-day plus next-day together, corrected for every tag the model checked. Its errors allow for good and bad spells lasting several days, so a habit that runs in streaks is not mistaken for a strong effect."
    )
  )
}
