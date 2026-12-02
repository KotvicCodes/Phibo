import {
  getRankedTagInsights,
  takeTopInsights,
  type calculateTagCorrelations,
  type PrimaryInsightMetric,
  type TagInsight,
  type TagMetricCorrelation
} from "./correlations"
import type { InsightConfidenceModel } from "./insightConfidence"
import { roundToOne } from "./shared"
import type { ConfidenceLevel } from "./stats"
import { pooledSteadyStateConfidence, type TagEffectsModel } from "./tagEffects"

const primaryMetrics: PrimaryInsightMetric[] = ["sleepScore", "readinessScore"]

// Same bar as the naive ranking's weighted-impact cutoff, but in plain
// score points: the ridge coefficients need no support weighting (the
// penalty already shrinks thin tags) and no per-metric weight heuristic.
const MIN_ADJUSTED_IMPACT = 1.5

// Whether a model value contradicts the observed direction hard enough to
// be overruled. A model value only makes a directional claim when it is
// itself meaningful: a coefficient partialled to near zero with the
// opposite sign is the desired confounding outcome, not a flip.
//
// The bar stays a magnitude bar even though the summed standard error is
// now available. Requiring the model to be SE-significant before a conflict
// counts would let an imprecise opposing coefficient through, which is the
// sign flip this guard exists to stop. Precision is not truth: a confounded
// coefficient can be tightly estimated.
function opposesObserved(
  modelValue: number,
  observedDelta: number | null,
  observedSignificant: boolean
) {
  return (
    observedSignificant &&
    observedDelta !== null &&
    Math.abs(modelValue) >= MIN_ADJUSTED_IMPACT &&
    Math.sign(observedDelta) !== 0 &&
    Math.sign(modelValue) !== Math.sign(observedDelta)
  )
}

// Ranks the rewarding and concerning insights by the model's guarded
// steady-state effect (only medium-plus components count), with the
// observed effect as an independent safety anchor. The model may refine an
// observed effect, and it may zero out a tag that merely rides along with
// another (the late-meal case), but it must never flip the direction of a
// strong significant observed effect: a tag is its whole lived bundle, and
// at low sample sizes a collinear ridge fit can redistribute effects into
// a sign flip that no in-model confidence can detect (precision is not
// truth). Decision per tag and metric:
// - guarded effect (medium-plus components) exists: use it, unless it
//   opposes a significant observed delta, then the observed delta wins
//   ("observed-conflict").
// - only low-confidence components: the raw sum's direction decides.
//   Opposing a significant observed delta -> observed wins
//   ("observed-conflict"); agreeing with meaningful magnitude -> observed
//   shows ("observed"); partialled under the impact bar -> no candidate,
//   so a confounded tag cannot resurrect through the fallback.
// - no model estimate at all: significant observed delta shows
//   ("observed"), else no candidate.
// observedConfidence null means the guard and the observed fallback are
// both off (guarded effects only); the view always passes the model once
// its deferred pass lands.
export function getAdjustedTagInsights(
  models: Record<PrimaryInsightMetric, TagEffectsModel | null>,
  correlations: ReturnType<typeof calculateTagCorrelations>,
  observedConfidence: InsightConfidenceModel | null
): { rewarding: TagInsight[]; concerning: TagInsight[] } {
  const naive = getRankedTagInsights(correlations)
  if (models.sleepScore === null && models.readinessScore === null) {
    return naive
  }

  const pooledConfidence = pooledSteadyStateConfidence([
    models.sleepScore,
    models.readinessScore
  ])
  const candidates: TagInsight[] = []
  for (const metric of primaryMetrics) {
    const model = models[metric]
    if (model === null) {
      // A metric whose model never fit falls back to the naive insights,
      // but not to the naive ranking weight. That weight multiplies the
      // delta by the support score and a per-metric heuristic (sleep counts
      // 1.2x), while adjusted candidates rank on plain score points, so the
      // two would be compared on different scales and a naive sleep insight
      // could outrank a larger adjusted one purely through the multiplier.
      // Support still decides which naive insights qualify at all, inside
      // getRankedTagInsights; only the ordering weight is rewritten here.
      // Like the observed fallbacks of a metric that has a model, a naive
      // card needs a significant observed contrast: otherwise one score
      // would show unverified gaps while the other demands evidence. Until
      // the deferred observed pass lands (null), neither metric shows them.
      candidates.push(
        ...[...naive.rewarding, ...naive.concerning]
          .filter((insight) => {
            if (insight.metric !== metric) return false
            const level = observedConfidence?.results.get(
              `${insight.tag}-${metric}`
            )?.level
            return level === "medium" || level === "high"
          })
          .map((insight) => ({
            ...insight,
            supportScore: 1,
            weightedImpact: Math.abs(insight.delta)
          }))
      )
      continue
    }
    for (const correlation of correlations) {
      const effect = model.effects.get(correlation.tag)
      // The cards are picked from the sleep and readiness models together,
      // so whether the model may speak, and its badge, use the confidence
      // corrected across that pooled family (the detail panel reads the
      // same pooled value).
      const pooledLevel = pooledConfidence.get(`${metric}:${correlation.tag}`) ?? null
      const guarded =
        pooledLevel === "medium" || pooledLevel === "high"
          ? (effect?.steadyStateEffect ?? null)
          : null
      // The raw ungated sum distinguishes "the model estimated this tag
      // but cannot attest a reliable effect" from "the model was never
      // able to estimate it". Without this, a confounded tag partialled
      // to ~0 (whose tiny coefficient is low confidence BECAUSE it is
      // tiny) would resurrect through the observed fallback.
      const rawSum =
        effect == null ||
        (effect.sameDayEffect === null && effect.nextDayEffect === null)
          ? null
          : (effect.sameDayEffect ?? 0) + (effect.nextDayEffect ?? 0)
      const observedDelta = correlation.deltas[metric] ?? null
      const observedLevel = observedConfidence?.results.get(
        `${correlation.tag}-${metric}`
      )?.level
      const observedSignificant =
        (observedLevel === "medium" || observedLevel === "high") &&
        observedDelta !== null

      const opposes = (modelValue: number) =>
        opposesObserved(modelValue, observedDelta, observedSignificant)

      let value: number
      let evidence: TagInsight["evidence"]
      // Only the model-sourced branch earns a model-side badge. The
      // observed branches show a number the model did not produce, so its
      // precision would be describing something else.
      let adjustedConfidence: ConfidenceLevel | undefined
      if (guarded !== null) {
        // Sign comparisons run on unrounded values; a guarded effect near
        // zero is the desired partialling outcome, not a flip.
        if (opposes(guarded)) {
          value = observedDelta as number
          evidence = "observed-conflict"
        } else {
          value = guarded
          evidence = "adjusted"
          // Benjamini-Hochberg corrected across every tag's steady-state
          // contrast in both score models, the family the ranked cards are
          // searched from; an unadjusted z-score or a single model's family
          // would undo part of that correction. Gated on the model's own
          // sample, never the correlations' counts (which by default drop
          // untagged days), so the card and the detail panel always agree.
          adjustedConfidence = pooledLevel ?? undefined
        }
      } else if (rawSum !== null) {
        // All components are low confidence. The model still estimated
        // the tag, so its direction decides what the observed effect may
        // do: a conflicting model is overruled by a significant observed
        // effect, a weakly agreeing model lets the observed effect show,
        // and a model that partialled the tag under the impact bar keeps
        // it out (the observed effect belongs to its co-travelers).
        if (opposes(rawSum)) {
          value = observedDelta as number
          evidence = "observed-conflict"
        } else if (
          observedSignificant &&
          Math.abs(rawSum) >= MIN_ADJUSTED_IMPACT
        ) {
          value = observedDelta as number
          evidence = "observed"
        } else {
          continue
        }
      } else if (observedSignificant) {
        // The model has no estimate for this tag at all.
        value = observedDelta as number
        evidence = "observed"
      } else {
        continue
      }

      // The bar applies to the unrounded value so it agrees with the
      // opposes() check above; otherwise a value just under the bar could
      // round up past it and slip through with an unguarded direction.
      if (Math.abs(value) < MIN_ADJUSTED_IMPACT) continue
      const delta = roundToOne(value)
      candidates.push({
        kind: delta > 0 ? "rewarding" : "concerning",
        metric,
        tag: correlation.tag,
        daysWithTag: correlation.daysWithTag,
        delta,
        supportScore: 1,
        weightedImpact: Math.abs(delta),
        evidence,
        adjustedConfidence
      })
    }
  }

  return {
    rewarding: takeTopInsights(candidates, "rewarding"),
    concerning: takeTopInsights(candidates, "concerning")
  }
}

export interface DiscoveryImpact {
  metric: PrimaryInsightMetric
  delta: number
  confidence: ConfidenceLevel | null
  evidence: NonNullable<TagInsight["evidence"]>
}

// The single number a discovery card shows, picked from the primary scores
// by largest magnitude. Discoveries are about novelty rather than proven
// effect, but the number still has to obey the same rules as everywhere
// else: prefer the model's guarded effect when it speaks, never let it
// reverse a significant observed direction, and say which evidence the
// number came from so the badge describes the right thing.
//
// Most discoveries are new or long-unused tags with too few nights for the
// model to have a coefficient at all, so the observed delta is the normal
// case here and a low badge on it is the honest answer, not a defect.
export function getDiscoveryImpact(
  correlation: TagMetricCorrelation | undefined,
  models: Record<PrimaryInsightMetric, TagEffectsModel | null>,
  observedConfidence: InsightConfidenceModel | null
): DiscoveryImpact | null {
  if (correlation == null) return null

  // The same pooled sleep and readiness family the cards use, so a
  // discovery speaks for the model, and badges it, exactly when a card
  // for the same tag and score would.
  const pooledConfidence = pooledSteadyStateConfidence([
    models.sleepScore,
    models.readinessScore
  ])
  let best: DiscoveryImpact | null = null
  for (const metric of primaryMetrics) {
    const observedDelta = correlation.deltas[metric] ?? null
    const observedLevel =
      observedConfidence?.results.get(`${correlation.tag}-${metric}`)?.level ??
      null
    const observedSignificant =
      (observedLevel === "medium" || observedLevel === "high") &&
      observedDelta !== null
    const pooledLevel =
      pooledConfidence.get(`${metric}:${correlation.tag}`) ?? null
    const steadyState =
      models[metric]?.effects.get(correlation.tag)?.steadyStateEffect ?? null
    const guarded =
      (pooledLevel === "medium" || pooledLevel === "high") && steadyState !== null
        ? { effect: steadyState }
        : null

    let candidate: DiscoveryImpact | null = null
    if (
      guarded !== null &&
      !opposesObserved(guarded.effect, observedDelta, observedSignificant)
    ) {
      candidate = {
        metric,
        delta: roundToOne(guarded.effect),
        // The same pooled steady-state badge the cards show.
        confidence: pooledLevel,
        evidence: "adjusted"
      }
    } else if (observedDelta !== null) {
      candidate = {
        metric,
        delta: observedDelta,
        confidence: observedLevel,
        evidence: guarded === null ? "observed" : "observed-conflict"
      }
    }

    if (
      candidate !== null &&
      (best === null || Math.abs(candidate.delta) > Math.abs(best.delta))
    ) {
      best = candidate
    }
  }
  return best
}
