// Simulates the fixed-b null distribution of a t-ratio whose variance comes
// from the Bartlett window-sum estimator in src/lib/analysis/regression.ts
// (bandwidth L + 1 = b * T), and prints the critical values that
// src/lib/analysis/fixedB.ts tabulates. Deterministic: rerun to reproduce.
//
//   node scripts/fixed-b-table.mjs
const T = 500
const REPS = 200000
const SHARES = [0, 0.02, 0.04, 0.06, 0.08, 0.1, 0.13, 0.16, 0.2, 0.25, 0.3, 0.35]
// Two-sided p-values the table resolves.
const LEVELS = [0.5, 0.3, 0.2, 0.15, 0.1, 0.05, 0.02, 0.01, 0.005, 0.002, 0.001]

let state = 0x9e3779b9
function uniform() {
  // xorshift32
  state ^= state << 13
  state >>>= 0
  state ^= state >>> 17
  state ^= state << 5
  state >>>= 0
  return (state + 0.5) / 4294967296
}
function normal() {
  return Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform())
}

const values = new Float64Array(T)
const prefix = new Float64Array(T + 1)
const rows = []
for (const share of SHARES) {
  const window = Math.max(1, Math.round(share * T)) // L + 1
  const stats = new Float64Array(REPS)
  for (let rep = 0; rep < REPS; rep += 1) {
    let sum = 0
    for (let t = 0; t < T; t += 1) {
      values[t] = normal()
      sum += values[t]
    }
    const mean = sum / T
    prefix[0] = 0
    for (let t = 0; t < T; t += 1) prefix[t + 1] = prefix[t] + values[t] - mean
    // Windows [start, start + window - 1] for start from -(window - 1) to
    // T - 1, clipped to the sample, as neweyWestMiddle lays them out.
    let total = 0
    for (let start = -(window - 1); start < T; start += 1) {
      const from = Math.max(0, start)
      const to = Math.min(T, start + window)
      const windowSum = prefix[to] - prefix[from]
      total += windowSum * windowSum
    }
    const omega = total / window / T
    stats[rep] = Math.abs((Math.sqrt(T) * mean) / Math.sqrt(omega))
  }
  stats.sort()
  const quantiles = LEVELS.map((level) => {
    const position = (1 - level) * (REPS - 1)
    const low = Math.floor(position)
    const high = Math.min(REPS - 1, low + 1)
    return stats[low] + (position - low) * (stats[high] - stats[low])
  })
  rows.push([share, quantiles.map((value) => Number(value.toFixed(4)))])
  console.error(`b=${share} done`)
}
console.log(JSON.stringify({ levels: LEVELS, rows }))
