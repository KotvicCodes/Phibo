import { normalPValueFromZ } from "./stats"

// Fixed-b p-values for t-ratios whose variance comes from the Bartlett
// (Newey-West) window-sum estimator in regression.ts. With a lag window
// that is a sizable share b of the sample, that estimate is biased down
// and its t-ratios have fatter tails than the normal, by a different
// factor at every level (Kiefer and Vogelsang). A single variance rescale
// can only be right at one level, so the badges' 0.15 cut and the smaller
// levels Benjamini-Hochberg needs were off. This maps a t-ratio to its
// p-value at every level instead.
//
// Two-sided p-values the table resolves.
const LEVELS = [0.5, 0.3, 0.2, 0.15, 0.1, 0.05, 0.02, 0.01, 0.005, 0.002, 0.001]
// Standard normal |z| at those levels.
const NORMAL_CRITICAL = [0.6745, 1.0364, 1.2816, 1.4395, 1.6449, 1.96, 2.3263, 2.5758, 2.807, 3.0902, 3.2905]
// [b, |t| critical value at each level], simulated by
// scripts/fixed-b-table.mjs (T = 500, 200000 draws per row). The b = 0
// row is the exact normal one.
const CRITICAL_VALUES: Array<[number, number[]]> = [
  [0, [0.6745, 1.0364, 1.2816, 1.4395, 1.6449, 1.96, 2.3263, 2.5758, 2.807, 3.0902, 3.2905]],
  [0.02, [0.6855, 1.0562, 1.3098, 1.4712, 1.6837, 2.0084, 2.4025, 2.6746, 2.9251, 3.231, 3.4623]],
  [0.04, [0.6956, 1.0749, 1.3317, 1.4989, 1.7217, 2.0665, 2.4845, 2.7606, 3.0437, 3.4012, 3.6629]],
  [0.06, [0.7028, 1.0903, 1.3568, 1.5304, 1.7622, 2.1202, 2.5517, 2.8588, 3.1589, 3.5233, 3.7962]],
  [0.08, [0.7198, 1.1117, 1.3856, 1.5683, 1.8035, 2.1848, 2.6307, 2.9725, 3.2929, 3.6937, 3.9854]],
  [0.1, [0.7243, 1.1284, 1.4087, 1.5938, 1.8425, 2.2369, 2.7167, 3.0571, 3.4021, 3.8071, 4.1054]],
  [0.13, [0.7471, 1.1612, 1.452, 1.6438, 1.9088, 2.3347, 2.8593, 3.2384, 3.5849, 4.1079, 4.4576]],
  [0.16, [0.7639, 1.1914, 1.4983, 1.6999, 1.9691, 2.41, 2.9789, 3.398, 3.8174, 4.3082, 4.6974]],
  [0.2, [0.7862, 1.2306, 1.547, 1.7615, 2.0478, 2.5347, 3.1586, 3.6191, 4.0456, 4.6735, 5.0738]],
  [0.25, [0.815, 1.2858, 1.6244, 1.8533, 2.1724, 2.6958, 3.3754, 3.8845, 4.4183, 5.0727, 5.6171]],
  [0.3, [0.84, 1.3339, 1.698, 1.9426, 2.2795, 2.8521, 3.6144, 4.1688, 4.728, 5.5075, 6.0693]],
  [0.35, [0.8791, 1.3982, 1.7805, 2.0441, 2.409, 3.0201, 3.8068, 4.4121, 5.0244, 5.8204, 6.4761]]
]

function criticalValuesAt(share: number): number[] {
  const last = CRITICAL_VALUES[CRITICAL_VALUES.length - 1]
  if (share >= last[0]) return last[1]
  for (let index = 1; index < CRITICAL_VALUES.length; index += 1) {
    const [upperShare, upper] = CRITICAL_VALUES[index]
    if (share > upperShare) continue
    const [lowerShare, lower] = CRITICAL_VALUES[index - 1]
    const weight = (share - lowerShare) / (upperShare - lowerShare)
    return lower.map((value, level) => value + weight * (upper[level] - value))
  }
  return last[1]
}

// Two-sided p-value of a t-ratio under the fixed-b null for a lag window
// covering share b of the sample (b = (lags + 1) / n; 0 when there are no
// lags, which is the normal test). Between tabulated levels the t-ratio is
// mapped onto the normal scale piecewise linearly, so the p-value is exact
// at every tabulated level and monotone in between. Past the smallest
// level the tail is scaled by that level's ratio.
export function fixedBPValue(z: number, share: number): number | null {
  if (!Number.isFinite(z)) return null
  const t = Math.abs(z)
  if (!(share > 0)) return normalPValueFromZ(t)
  const critical = criticalValuesAt(share)
  if (t <= critical[0]) {
    return normalPValueFromZ((t * NORMAL_CRITICAL[0]) / critical[0])
  }
  for (let level = 1; level < LEVELS.length; level += 1) {
    if (t > critical[level]) continue
    const fraction =
      (t - critical[level - 1]) / (critical[level] - critical[level - 1])
    return normalPValueFromZ(
      NORMAL_CRITICAL[level - 1] +
        fraction * (NORMAL_CRITICAL[level] - NORMAL_CRITICAL[level - 1])
    )
  }
  const last = LEVELS.length - 1
  return normalPValueFromZ((t * NORMAL_CRITICAL[last]) / critical[last])
}
