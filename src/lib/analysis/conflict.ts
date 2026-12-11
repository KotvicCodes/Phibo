// One rule, shared by Insights, Explore and Optimal, for when a model value
// contradicts the observed direction hard enough to be overruled. The
// observed delta must be significant (a medium or high observed badge) and
// the model value large enough to make a directional claim at all: a
// coefficient partialled to near zero with the opposite sign is the desired
// confounding outcome, not a flip.
//
// The bar stays a magnitude bar even though the model's standard error is
// available. Requiring the model to be SE-significant before a conflict
// counts would let an imprecise opposing coefficient through, which is the
// sign flip this guard exists to stop. Precision is not truth: a confounded
// coefficient can be tightly estimated.
export const MODEL_CONFLICT_MIN_EFFECT = 1.5

export function opposesObserved(
  modelValue: number,
  observedDelta: number | null,
  observedSignificant: boolean
) {
  return (
    observedSignificant &&
    observedDelta !== null &&
    Math.abs(modelValue) >= MODEL_CONFLICT_MIN_EFFECT &&
    Math.sign(observedDelta) !== 0 &&
    Math.sign(modelValue) !== Math.sign(observedDelta)
  )
}
