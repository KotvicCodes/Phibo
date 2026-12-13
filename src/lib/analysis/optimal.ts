import type { DailyMetricRow, TagEntryRow } from "../db/types"
import { MODEL_CONFLICT_MIN_EFFECT, opposesObserved } from "./conflict"
import { calculateSupportScore } from "./correlations"
import type { InsightConfidenceModel } from "./insightConfidence"
import { average, groupTagsByName, roundToOne } from "./shared"
import {
  confidenceFromPValue,
  type ConfidenceLevel
} from "./stats"
import {
  modelPValue,
  testBacksShownValue,
  sharedSteadyStateAssessments,
  weightedSteadyStateEffect,
  type SteadyStateAssessment,
  type TagEffectsModel
} from "./tagEffects"

export const OPTIMAL_MIN_TAGGED_DAYS = 10
export const OPTIMAL_MIN_UNTAGGED_DAYS = 8

export type ScoreCategory = "activityScore" | "readinessScore" | "sleepScore"
export type OptimalTarget =
  | "activity"
  | "night"
  | "readiness"
  | "sleep"
  | "total"

interface OptimalTargetOption {
  id: OptimalTarget
  label: string
  categories: ScoreCategory[]
}

interface OptimalTagContribution {
  tag: string
  daysWithTag: number
  supportScore: number
  deltas: Record<ScoreCategory, number | null>
  weightedDeltas: Record<ScoreCategory, number>
  // Model confidence per category in adjusted mode: the guarded headline
  // rated by the covariance-aware standard error of its summed effect, the
  // same rule Insights uses. All null in naive mode.
  confidences: Record<ScoreCategory, ConfidenceLevel | null>
  // Adjusted categories where the model estimated the tag but could not
  // attest either its added or its removed contribution, so the tag counts
  // as 0 there. That 0 means "not enough evidence", not "no effect", and
  // the view must not show it as a measured zero (#103).
  unattested: Record<ScoreCategory, boolean>
  targetContribution: number
  // Marginal effect on the summed target estimate of toggling this tag
  // against the current selection: for selected tags the cost of removing
  // them, for unselected tags the effect of adding them.
  targetImpact: number
}

// Internal shape carrying the unrounded contribution values. It never leaves
// this module: everything the UI reads is rounded on the way out.
interface RawWeightedContribution {
  rawWeightedDeltas: Record<ScoreCategory, number>
  // The tag's offset when it is left out of the optimal day (absent), as
  // opposed to rawWeightedDeltas when it is in it (present every day).
  rawAbsentDeltas: Record<ScoreCategory, number>
}

interface OptimalDayResult {
  target: OptimalTarget
  baselines: Record<ScoreCategory, number | null>
  bestDayAverages: Record<ScoreCategory, number | null>
  estimates: Record<ScoreCategory, number | null>
  estimateDeltas: Record<ScoreCategory, number | null>
  contributions: OptimalTagContribution[]
  otherEligibleTags: OptimalTagContribution[]
  eligibleTagCount: number
  // Categories whose deltas come from the ridge adjusted-effects model
  // instead of observed averages.
  adjustedCategories: ScoreCategory[]
}

export const scoreCategories: { key: ScoreCategory; label: string }[] = [
  { key: "sleepScore", label: "Sleep" },
  { key: "readinessScore", label: "Readiness" },
  { key: "activityScore", label: "Activity" }
]

export const optimalTargets: OptimalTargetOption[] = [
  {
    id: "total",
    label: "Total",
    categories: ["sleepScore", "readinessScore", "activityScore"]
  },
  { id: "night", label: "Night", categories: ["sleepScore", "readinessScore"] },
  { id: "sleep", label: "Sleep", categories: ["sleepScore"] },
  { id: "readiness", label: "Readiness", categories: ["readinessScore"] },
  { id: "activity", label: "Activity", categories: ["activityScore"] }
]

function meetsMediumConfidence(level: ConfidenceLevel | null) {
  return level === "medium" || level === "high"
}

// Confidence of a rescaled steady-state contribution. Its p-value comes
// from its own covariance-aware error, and the steady state's family
// correction carries over as the q/p ratio (the family size when p is 0).
// The result is never stronger than the steady state's own badge, so
// equal shares (the same z-score) reproduce it exactly.
function contributionLevel(
  model: TagEffectsModel,
  weighted: { effect: number; testEffect: number; standardError: number | null },
  assessment: SteadyStateAssessment
): ConfidenceLevel | null {
  // No badge for a contribution its test does not back (see
  // testBacksShownValue).
  if (!testBacksShownValue(weighted.effect, weighted.testEffect)) return null
  // Without a covariance for the columns the contribution cannot be
  // assessed beyond the steady state it rescales; keep that badge.
  if (weighted.standardError === null) return assessment.level
  if (!(weighted.standardError > 0)) return null
  // Tested on the inference fit's combination, like every model badge,
  // with its fixed-b p-value.
  const pValue = modelPValue(model, weighted.testEffect / weighted.standardError)
  if (pValue === null) return null
  // A p-value that underflowed to zero has no finite q/p ratio, so the
  // largest Benjamini-Hochberg factor, the family size, stands in for it.
  const factor =
    assessment.pValue > 0
      ? assessment.qValue / assessment.pValue
      : assessment.familySize
  const qValue = Math.min(1, Math.max(assessment.qValue, pValue * factor))
  return confidenceFromPValue(
    qValue,
    assessment.support.tagged,
    assessment.support.comparison
  )
}

export function calculateOptimalDay(
  metrics: DailyMetricRow[],
  tags: TagEntryRow[],
  options: {
    target?: OptimalTarget
    excludedTags?: string[]
    includedTags?: string[]
    // Days used for the best/worst-days bounds. Baselines and tag deltas
    // are anchored to `metrics` (the analysis set, which may exclude
    // untagged days for fair tag contrasts), but the saturation bounds are
    // physical limits: the optimal day cannot beat the user's actual best
    // days, tagged or not. Defaults to `metrics`.
    boundsMetrics?: DailyMetricRow[]
    // Ridge models per category. A category with a non-null model switches
    // to adjusted deltas: the tag's steady-state coefficient (same-day plus
    // next-day carry-over) scaled by its absence share, with no support
    // weighting and no harmonic damping, since the regression already
    // shrinks thin coefficients and holds co-occurring tags constant.
    // Categories without a model keep the naive path unchanged.
    adjustedModels?: Partial<Record<ScoreCategory, TagEffectsModel | null>>
    // Observed permutation tests per category (keyed "tag-metric"), which
    // decide whether an observed delta is solid enough to overrule a model
    // value that points the other way: the same rule Insights and Explore
    // use. A category without one (its deferred pass has not landed) never
    // declares a conflict, as in Insights.
    observedConfidence?: Partial<Record<ScoreCategory, InsightConfidenceModel | null>>
  } = {}
): OptimalDayResult {
  const target = options.target ?? "total"
  const excludedTags = new Set(options.excludedTags ?? [])
  const includedTags = new Set(options.includedTags ?? [])
  const boundsMetrics = options.boundsMetrics ?? metrics
  const adjustedModels = options.adjustedModels ?? {}
  const adjustedCategories = new Set<ScoreCategory>(
    scoreCategories
      .map((category) => category.key)
      .filter((key) => adjustedModels[key] != null)
  )
  const targetCategories =
    optimalTargets.find((option) => option.id === target)?.categories ?? []
  // The badges Insights shows for the same model effects: sleep and
  // readiness corrected as one family, activity on its own.
  const steadyStateAssessments = sharedSteadyStateAssessments(
    scoreCategories.map((category) => adjustedModels[category.key])
  )
  // The overall baseline is the plain mean the projection starts from.
  const baselines = mapCategories((key) =>
    average(metrics.map((day) => day[key]))
  )

  const eligibleTags = Array.from(groupTagsByName(tags).entries())
    .map(([tag, dates]) => {
      const taggedDates = new Set(dates)
      const daysWithTag = metrics.filter((day) => taggedDates.has(day.date))
      const daysWithoutTag = metrics.filter(
        (day) => !taggedDates.has(day.date)
      )
      // Naive deltas compare tagged days against ALL days, not just
      // untagged ones. The baseline already contains the tagged days, so a
      // tagged-vs-untagged delta would be double-counted when added back,
      // and a near-daily tag would get a huge delta from a handful of
      // untagged nights. Against the overall average, a tag applied to
      // almost every day correctly contributes almost nothing.
      //
      // Adjusted deltas apply the same reasoning to the ridge coefficient:
      // it measures a tagged-vs-untagged contrast (holding other tags,
      // weekday, and trend constant), so scaling by the tag's absence share
      // (1 - daysWithTag / days) converts it into the same baseline-relative
      // offset, and a near-daily tag again contributes almost nothing. The
      // steady-state effect includes next-day carry-over: an optimal day is
      // a repeatable routine, so each day earns today's same-day effect and
      // yesterday's lag effect.
      //
      // For plain means, tagged minus overall equals the absence share times
      // tagged minus untagged. The naive delta uses that form with plain
      // averages on both sides (as Insights does), so a tag with no effect
      // gets no offset. A winsorized tagged side against the plain
      // overall mean gave every tag a positive offset on left-skewed scores,
      // which the optimizer collected as an effect.
      const testedContrasts = mapCategories((key) => {
        const taggedAverage = average(daysWithTag.map((day) => day[key]))
        const untaggedAverage = average(daysWithoutTag.map((day) => day[key]))
        return taggedAverage === null || untaggedAverage === null
          ? null
          : taggedAverage - untaggedAverage
      })
      const observedDeltas = mapCategories((key) => {
        const taggedValues = daysWithTag.map((day) => day[key])
        const untaggedValues = daysWithoutTag.map((day) => day[key])
        const contrast = testedContrasts[key]
        const taggedCount = taggedValues.filter((value) => value != null).length
        const untaggedCount = untaggedValues.filter(
          (value) => value != null
        ).length

        return contrast === null
          ? null
          : (untaggedCount / (taggedCount + untaggedCount)) * contrast
      })
      // Fallback flags per category: set when an adjusted category uses the
      // observed delta instead of the model (conflict, agreement or missing estimate),
      // so the row's confidence dims to low. Filled while deltas compute.
      const usedObservedFallback = mapCategories(() => false)
      // Agreement alone does not establish that an observed gap belongs
      // entirely to this tag. Cap both observed offsets by the model's
      // partialled contrast before summing them beside other tag effects.
      const observedAgreementScale = mapCategories(() => 1)
      // Confidence of the contribution each adjusted category adds, set
      // when the model's value is used. Filled while deltas compute.
      const contributionConfidence = mapCategories(
        (): ConfidenceLevel | null => null
      )
      // What leaving the tag out of the optimal day does to each category:
      // the baseline already holds the tag at its usual frequency, so
      // making it absent removes its effect on the days it is logged. Set
      // by the model path below; other paths derive it from their delta.
      const modelAbsentDeltas = mapCategories((): number | null => null)
      const deltas = mapCategories((key) => {
        if (!adjustedCategories.has(key)) return observedDeltas[key]
        const model = adjustedModels[key]
        const effect = model?.effects.get(tag)
        const observed = observedDeltas[key]
        const assessment = steadyStateAssessments.get(`${key}:${tag}`)
        const guarded =
          assessment !== undefined && meetsMediumConfidence(assessment.level)
        const rawSum =
          effect == null ||
          (effect.sameDayEffect === null && effect.nextDayEffect === null)
            ? null
            : (effect.sameDayEffect ?? 0) + (effect.nextDayEffect ?? 0)
        // The model may refine an effect but never reverse the direction
        // of a solid observed one: at low n a collinear ridge fit can flip
        // signs, and its own confidence cannot detect that. Both sides
        // must be meaningful before a conflict is declared; a coefficient
        // partialled to near zero is the desired outcome, not a flip.
        // The direction is taken from the contrast the observed badge
        // tests (tagged vs untagged plain averages),
        // which the delta above only rescales by the absence share.
        const observedLevel = options.observedConfidence?.[key]?.results.get(
          `${tag}-${key}`
        )?.level
        const observedSignificant =
          observedLevel === "medium" || observedLevel === "high"
        const testedContrast = testedContrasts[key]
        const opposes = (value: number) =>
          opposesObserved(value, testedContrast, observedSignificant)
        if (guarded && model != null && effect != null) {
          if (opposes(effect.steadyStateEffect ?? 0)) {
            usedObservedFallback[key] = true
            return observed
          }
          // Each component is scaled by its own absence share among this
          // score's observations (the population its baseline and model
          // use): the same-day effect by the share of scored days without
          // the tag, the next-day effect by the share of scored days that
          // do not follow a tag day, since the baseline already contains
          // each effect on the days it applies to. Rows without this score
          // (an import of unrelated metrics) must not dilute either share.
          const scored = metrics.filter((day) => day[key] != null)
          if (scored.length === 0) return null
          const sameDayShare =
            1 - scored.filter((day) => taggedDates.has(day.date)).length / scored.length
          const nextDayShare =
            1 -
            scored.filter((day) => taggedDates.has(previousDate(day.date))).length /
              scored.length
          const weighted = weightedSteadyStateEffect(model, tag, {
            sameDay: sameDayShare,
            nextDay: nextDayShare
          })
          // Separate shares can tip a mixed-sign pair the other way or
          // change its precision, so the contribution Optimal adds is
          // assessed itself: the direction check, and a confidence from its
          // own covariance-aware error under the steady state's family
          // correction. Equal shares leave the z-score, and so the badge,
          // exactly as Insights shows it.
          const level =
            weighted === null
              ? null
              : contributionLevel(
                  model,
                  weighted,
                  assessment as SteadyStateAssessment
                )
          // Leaving the tag out removes the same components weighted by how
          // often they apply now. That offset is assessed on its own: a tag
          // on every scored day has nothing to add (absence share 0, so its
          // added contribution cannot be rated), yet its absence still
          // costs its full effect.
          const present = weightedSteadyStateEffect(model, tag, {
            sameDay: 1 - sameDayShare,
            nextDay: 1 - nextDayShare
          })
          const presentLevel =
            present === null
              ? null
              : contributionLevel(
                  model,
                  present,
                  assessment as SteadyStateAssessment
                )
          if (
            present !== null &&
            presentLevel !== null &&
            meetsMediumConfidence(presentLevel) &&
            !opposes(present.effect)
          ) {
            modelAbsentDeltas[key] = -present.effect
          }
          if (weighted !== null && level !== null && meetsMediumConfidence(level)) {
            if (opposes(weighted.effect)) {
              usedObservedFallback[key] = true
              return observed
            }
            contributionConfidence[key] = level
            return weighted.effect
          }
          // The model cannot attest the contribution it would add: treat
          // it like a low-confidence estimate below.
        }
        // A tag the model cannot separate from other columns contributes
        // nothing on its own: its share of the joint effect is arbitrary,
        // and the observed fallbacks below would hand every member of the
        // group the same shared delta, which Optimal would then add twice.
        if (
          effect != null &&
          (!effect.sameDayIdentifiable || !effect.nextDayIdentifiable)
        ) {
          return null
        }
        if (rawSum !== null) {
          if (opposes(rawSum)) {
            usedObservedFallback[key] = true
            return observed
          }
          // The model estimated the tag but cannot attest it. When it
          // agrees in direction, with a meaningful size, with an observed
          // gap whose own badge is medium or high, the observed delta
          // stands in (dimmed), as on the Insights cards. The
          // model's size requirement keeps a tag partialled toward zero
          // out. Even above that bar, its observed gap may bundle another
          // tag's effect, so cap it at the model's partialled magnitude.
          // Any other low-confidence estimate contributes nothing.
          if (
            observedSignificant &&
            observed !== null &&
            testedContrast !== null &&
            Math.abs(rawSum) >= MODEL_CONFLICT_MIN_EFFECT &&
            Math.sign(rawSum) === Math.sign(testedContrast)
          ) {
            usedObservedFallback[key] = true
            observedAgreementScale[key] = Math.min(
              1,
              Math.abs(rawSum / testedContrast)
            )
            return observed * observedAgreementScale[key]
          }
          return null
        }
        // No model estimate for this tag at all: the observed delta keeps
        // the row honest, exactly what the naive path would produce.
        if (observed !== null) {
          usedObservedFallback[key] = true
          return observed
        }
        return null
      })
      const supportScore = calculateSupportScore(
        daysWithTag.length,
        daysWithoutTag.length
      )
      // Adjusted deltas take no support weighting: the ridge penalty
      // already shrinks coefficients backed by few days. Observed
      // fallbacks in adjusted categories carry their own frequency
      // anchoring (delta vs the overall baseline), so weight 1 is right
      // for them too. Bounded double-count caveat: a conflict fallback is
      // an observed bundle plain-summed next to partialled coefficients of
      // co-occurring tags; saturation bounds the damage and conflicts are
      // rare by construction.
      //
      // The naive support weight below is a no-op in practice, not a
      // safeguard to rely on: the support score saturates at 5 tagged and
      // 8 comparison days, while the eligibility gates already demand 10
      // and 8, so every tag that reaches this point scores exactly 1. It
      // stays because the gates and the saturation points are independent
      // constants, and lowering a gate should not silently drop weighting.
      //
      // The raw values stay unrounded: they get summed, damped, saturated,
      // and compared by the optimizer, and rounding every term to 0.1 first
      // lets the error pile up across a long selection and lets sub-rounding
      // differences decide which tags make the cut. Only the copy the UI
      // reads is rounded.
      const rawWeightedDeltas = mapCategories(
        (key) =>
          (deltas[key] ?? 0) * (adjustedCategories.has(key) ? 1 : supportScore)
      )
      // Observed and naive offsets for leaving the tag out: the untagged
      // days' average against the same baseline the present offset uses.
      // Deriving it from the present delta instead (scaled by -p / (1 - p))
      // only holds when that delta is a plain-mean contrast, and a trimmed
      // tagged mean against the plain baseline could then make excluding a
      // tag raise the estimate past every untagged score. A category whose
      // delta was rejected (null) contributes nothing either way.
      const rawAbsentDeltas = mapCategories((key) => {
        const modelAbsent = modelAbsentDeltas[key]
        if (modelAbsent !== null && !usedObservedFallback[key]) return modelAbsent
        if (deltas[key] === null) return 0
        const untaggedAverage = average(daysWithoutTag.map((day) => day[key]))
        const overallAverage = baselines[key]
        if (untaggedAverage === null || overallAverage === null) return 0
        return (
          (untaggedAverage - overallAverage) *
          observedAgreementScale[key] *
          (adjustedCategories.has(key) ? 1 : supportScore)
        )
      })
      const weightedDeltas = mapCategories((key) =>
        roundToOne(rawWeightedDeltas[key])
      )
      const unattested = mapCategories(
        (key) =>
          adjustedCategories.has(key) &&
          deltas[key] === null &&
          rawAbsentDeltas[key] === 0
      )
      const confidences = mapCategories((key) => {
        if (!adjustedCategories.has(key)) return null
        if (usedObservedFallback[key]) return "low"
        // The contribution's own confidence, which equals the steady-state
        // badge Insights shows whenever both components share one absence
        // share. Null when the model's value was not used.
        return contributionConfidence[key]
      })

      const rawTargetContribution = targetCategories.reduce(
        (total, key) => total + rawWeightedDeltas[key],
        0
      )
      // Including the tag instead of leaving it out, before damping and
      // saturation: its full effect on the days it applies.
      const rawTargetToggle = targetCategories.reduce(
        (total, key) => total + rawWeightedDeltas[key] - rawAbsentDeltas[key],
        0
      )

      return {
        tag,
        daysWithTag: daysWithTag.length,
        daysWithoutTag: daysWithoutTag.length,
        supportScore,
        deltas: mapCategories((key) => {
          const delta = deltas[key]

          return delta === null ? null : roundToOne(delta)
        }),
        rawWeightedDeltas,
        rawAbsentDeltas,
        rawTargetToggle,
        weightedDeltas,
        confidences,
        unattested,
        rawTargetContribution,
        targetContribution: roundToOne(rawTargetContribution)
      }
    })
    .filter(
      (candidate) =>
        candidate.daysWithTag >= OPTIMAL_MIN_TAGGED_DAYS &&
        candidate.daysWithoutTag >= OPTIMAL_MIN_UNTAGGED_DAYS
    )

  const bestDayAverages = mapCategories((key) =>
    tailAverage(
      boundsMetrics
        .map((day) => day[key])
        .filter((value): value is number => value != null),
      "top"
    )
  )
  const worstDayAverages = mapCategories((key) =>
    tailAverage(
      boundsMetrics
        .map((day) => day[key])
        .filter((value): value is number => value != null),
      "bottom"
    )
  )

  // The default set is optimized against the actual estimate, not a naive
  // "every positive contribution" rule, so no single tag added or removed
  // could improve the target estimate. User overrides then adjust it both
  // ways: excluded tags drop out even when helpful, included tags stay in
  // even when they hurt, so "what if" estimates stay honest.
  const selectedTags = optimizeSelection(
    eligibleTags,
    targetCategories,
    baselines,
    bestDayAverages,
    worstDayAverages,
    adjustedCategories
  )

  for (const tag of excludedTags) {
    selectedTags.delete(tag)
  }

  for (const candidate of eligibleTags) {
    if (includedTags.has(candidate.tag)) {
      selectedTags.add(candidate.tag)
    }
  }

  // The raw contribution of a tag says how it performs alone, but with the
  // damped combination a standalone-positive tag can still hurt the final
  // estimate. Rank each tag by its marginal effect against the current
  // selection instead, so the UI numbers match what toggling actually does.
  const currentTargetScore = selectionTargetScore(
    eligibleTags,
    selectedTags,
    targetCategories,
    baselines,
    bestDayAverages,
    worstDayAverages,
    adjustedCategories
  )

  const withTargetImpact = (candidate: (typeof eligibleTags)[number]) => {
    const trial = new Set(selectedTags)

    if (trial.has(candidate.tag)) {
      trial.delete(candidate.tag)
    } else {
      trial.add(candidate.tag)
    }

    const trialScore = selectionTargetScore(
      eligibleTags,
      trial,
      targetCategories,
      baselines,
      bestDayAverages,
      worstDayAverages,
      adjustedCategories
    )
    const {
      daysWithoutTag,
      rawTargetContribution,
      rawTargetToggle,
      ...contribution
    } = candidate

    return {
      ...contribution,
      targetImpact: roundToOne(
        selectedTags.has(candidate.tag)
          ? currentTargetScore - trialScore
          : trialScore - currentTargetScore
      )
    }
  }

  const contributions = eligibleTags
    .filter((candidate) => selectedTags.has(candidate.tag))
    .map(withTargetImpact)
    .sort((left, right) => right.targetImpact - left.targetImpact)

  const otherEligibleTags = eligibleTags
    .filter((candidate) => !selectedTags.has(candidate.tag))
    .map(withTargetImpact)
    .sort((left, right) => right.targetImpact - left.targetImpact)

  const estimates = mapCategories((key) => {
    const baseline = baselines[key]

    if (baseline === null) {
      return null
    }

    return roundToOne(
      clampScore(
        saturatedEstimate(
          baseline,
          contributionSum(
            eligibleTags,
            selectedTags,
            key,
            adjustedCategories.has(key)
          ),
          bestDayAverages[key] ?? baseline,
          worstDayAverages[key] ?? baseline
        )
      )
    )
  })

  return {
    target,
    baselines: mapCategories((key) => {
      const baseline = baselines[key]

      return baseline === null ? null : roundToOne(baseline)
    }),
    bestDayAverages: mapCategories((key) => {
      const bestDayAverage = bestDayAverages[key]

      return bestDayAverage === null ? null : roundToOne(bestDayAverage)
    }),
    estimates,
    estimateDeltas: mapCategories((key) => {
      const baseline = baselines[key]
      const estimate = estimates[key]

      return baseline === null || estimate === null
        ? null
        : roundToOne(estimate - baseline)
    }),
    contributions: contributions.map(stripRawWeights),
    otherEligibleTags: otherEligibleTags.map(stripRawWeights),
    eligibleTagCount: eligibleTags.length,
    adjustedCategories: scoreCategories
      .map((category) => category.key)
      .filter((key) => adjustedCategories.has(key))
  }
}

function stripRawWeights<Contribution extends RawWeightedContribution>(
  candidate: Contribution
) {
  const { rawWeightedDeltas, rawAbsentDeltas, ...contribution } = candidate

  return contribution
}

// The optimal day cannot be better than the user's actually-observed best
// days. Contributions push the estimate toward the best-decile average with
// exponentially diminishing returns instead of past it: small sums behave
// like plain addition, large sums approach the ceiling asymptotically.
// Negative sums mirror this toward the worst-decile average.
function saturatedEstimate(
  baseline: number,
  contributionSum: number,
  ceiling: number,
  floor: number
) {
  if (contributionSum > 0) {
    const headroom = ceiling - baseline

    if (headroom <= 0) {
      return baseline
    }

    return baseline + headroom * (1 - Math.exp(-contributionSum / headroom))
  }

  if (contributionSum < 0) {
    const legroom = baseline - floor

    if (legroom <= 0) {
      return baseline
    }

    return baseline - legroom * (1 - Math.exp(contributionSum / legroom))
  }

  return baseline
}

function tailAverage(values: number[], tail: "bottom" | "top") {
  if (values.length === 0) {
    return null
  }

  const sorted = [...values].sort((left, right) => right - left)
  const count = Math.max(1, Math.round(sorted.length * 0.1))
  const slice = tail === "top" ? sorted.slice(0, count) : sorted.slice(-count)

  return slice.reduce((total, value) => total + value, 0) / count
}

// The optimal day has the selected tags on every day and every other
// eligible tag on none, so selected tags add their present offset and the
// rest their absent one (excluded tags included: excluding a tag means
// leaving it out of the day, not keeping it at its usual rate).
//
// Naive deltas of selected tags overlap heavily on the same good days, so
// summing them would double-count. Harmonic rank damping keeps the
// strongest signal at full weight and gives correlated extras diminishing
// returns. Positive and negative values are damped separately: a large
// negative delta must not steal a top rank and demote every positive
// contribution. Adjusted (ridge) deltas already hold co-occurring tags
// constant, so they sum plainly; damping them would double-correct.
function contributionSum(
  candidates: Array<{ tag: string } & RawWeightedContribution>,
  selection: Set<string>,
  key: ScoreCategory,
  adjusted: boolean
) {
  const values = candidates
    .map((candidate) =>
      selection.has(candidate.tag)
        ? candidate.rawWeightedDeltas[key]
        : candidate.rawAbsentDeltas[key]
    )
    .filter((value) => value !== 0)

  if (adjusted) {
    return values.reduce((total, value) => total + value, 0)
  }

  return (
    dampedSum(values.filter((value) => value > 0)) +
    dampedSum(values.filter((value) => value < 0))
  )
}

function dampedSum(values: number[]) {
  return values
    .sort((left, right) => Math.abs(right) - Math.abs(left))
    .reduce((total, value, index) => total + value / (index + 1), 0)
}

// Greedy local search over the eligible tags: starting from every tag whose
// presence beats its absence before damping, repeatedly apply the single add or remove
// that most improves the summed target estimate, until no single change
// helps. This keeps the default set consistent with the nonlinear damped
// and saturated estimate the cards actually show.
// The summed target estimate for a candidate selection, shared by the
// optimizer and by the per-tag marginal impact numbers shown in the UI.
function selectionTargetScore(
  candidates: Array<{ tag: string } & RawWeightedContribution>,
  selection: Set<string>,
  targetCategories: ScoreCategory[],
  baselines: Record<ScoreCategory, number | null>,
  bestDayAverages: Record<ScoreCategory, number | null>,
  worstDayAverages: Record<ScoreCategory, number | null>,
  adjustedCategories: Set<ScoreCategory>
) {
  return targetCategories.reduce((total, key) => {
    const baseline = baselines[key]

    if (baseline === null) {
      return total
    }

    return (
      total +
      clampScore(
        saturatedEstimate(
          baseline,
          contributionSum(
            candidates,
            selection,
            key,
            adjustedCategories.has(key)
          ),
          bestDayAverages[key] ?? baseline,
          worstDayAverages[key] ?? baseline
        )
      )
    )
  }, 0)
}

function optimizeSelection(
  candidates: Array<
    { tag: string; rawTargetToggle: number } & RawWeightedContribution
  >,
  targetCategories: ScoreCategory[],
  baselines: Record<ScoreCategory, number | null>,
  bestDayAverages: Record<ScoreCategory, number | null>,
  worstDayAverages: Record<ScoreCategory, number | null>,
  adjustedCategories: Set<ScoreCategory>
) {
  const scoreSelection = (selection: Set<string>) =>
    selectionTargetScore(
      candidates,
      selection,
      targetCategories,
      baselines,
      bestDayAverages,
      worstDayAverages,
      adjustedCategories
    )

  const selection = new Set(
    candidates
      .filter((candidate) => candidate.rawTargetToggle > 0)
      .map((candidate) => candidate.tag)
  )
  let currentScore = scoreSelection(selection)

  for (let pass = 0; pass < 100; pass++) {
    let bestTag: string | null = null
    let bestScore = currentScore

    for (const candidate of candidates) {
      const trial = new Set(selection)

      if (trial.has(candidate.tag)) {
        trial.delete(candidate.tag)
      } else {
        trial.add(candidate.tag)
      }

      const trialScore = scoreSelection(trial)

      if (trialScore > bestScore + 1e-6) {
        bestScore = trialScore
        bestTag = candidate.tag
      }
    }

    if (bestTag === null) {
      break
    }

    if (selection.has(bestTag)) {
      selection.delete(bestTag)
    } else {
      selection.add(bestTag)
    }

    currentScore = bestScore
  }

  return selection
}

function mapCategories<Value>(compute: (key: ScoreCategory) => Value) {
  return scoreCategories.reduce(
    (values, category) => {
      values[category.key] = compute(category.key)

      return values
    },
    {} as Record<ScoreCategory, Value>
  )
}

function clampScore(value: number) {
  return Math.min(100, Math.max(0, value))
}

// The calendar day before a YYYY-MM-DD date, independent of timezone.
function previousDate(date: string) {
  const [year, month, day] = date.split("-").map(Number)
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10)
}
