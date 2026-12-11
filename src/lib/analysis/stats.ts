import { WINSORIZE_FRACTION, winsorizedMeanOfFinite } from "./shared"

export type ConfidenceLevel = "high" | "medium" | "low"

const DEFAULT_RESAMPLES = 1000

// mulberry32: tiny deterministic PRNG so confidence labels are stable across
// reloads of the same data.
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// FNV-1a style hash over the string forms of the parts, for stable seeds
// derived from tag names, metric keys, and sample sizes.
export function hashSeed(...parts: Array<string | number>): number {
  let hash = 0x811c9dc5
  for (const part of parts) {
    const text = String(part)
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index)
      hash = Math.imul(hash, 0x01000193)
    }
    hash ^= 0x1f
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

export interface PermutationResult {
  // The observed tagged-minus-untagged contrast of per-group winsorized
  // means: the same statistic the views display.
  delta: number
  pValue: number
  // Resamples actually drawn; fewer than requested when the test stopped
  // early because the result was clearly not significant.
  resamples: number
  blockLength: number
}

// Hits after which a resampling run stops early (Besag and Clifford's
// sequential Monte Carlo p-value). Clearly unremarkable tags stop after a
// few dozen resamples, so the full count is only spent where precision
// matters for the badge.
const STOP_AFTER_HITS = 20

export interface BlockPermutationOptions {
  blockLength?: number
  fraction?: number
  resamples?: number
  seed?: number
  stopAfterHits?: number
  // Test seam: receives each resample's two groups and the contrast the
  // test computed for them, so a test can check the fast path against a
  // plain recomputation. Building the groups costs O(days), so it only
  // happens when a callback is given. It is only called for draws that
  // leave scores on both sides, so it can run fewer times than
  // `resamples`.
  inspectResample?: (sample: {
    tagged: number[]
    untagged: number[]
    delta: number
  }) => void
}

// Permutation test of a tag's observed contrast on calendar-ordered daily
// data that respects serial dependence.
//
// The statistic is the difference of per-group winsorized means
// (winsorizedMeanOfFinite on each side), exactly what the Insights and
// Explore deltas show, so the badge tests the number on screen.
//
// Shuffling single days assumes they are exchangeable, which fails for
// persistent scores and habits: a tag that runs in streaks lined up against
// a slowly drifting score looks significant far too often. Instead the
// tag's calendar sequence is rotated by a random offset and cut into blocks
// that are shuffled whole, so streaks keep their length while their
// alignment with the scores is broken. The block length grows with the
// joint persistence of the tag and the score (see estimateBlockLength);
// with no persistence it is one day, which is the ordinary permutation
// test. Unscored days stay as gaps in the calendar, so blocks never close a
// gap. Days left out of the analysis should not be laid out at all (see
// buildCalendarSeries' `compact`): the tag can never fall on them, so
// letting the shuffled tag land there only drops tagged values from the
// resamples and widens the null distribution.
//
// `values` and `tagged` hold one entry per calendar day; a missing score is
// NaN. A resample costs O(tagged days + winsorized tail), plus one draw per
// block when blocks span several days, not O(days): the smaller group's
// mapped values are winsorized directly and the larger group's winsorized
// mean comes from walking a presorted value list past the smaller group's
// members.
export function blockPermutationTestDelta(
  values: number[],
  tagged: boolean[],
  options?: BlockPermutationOptions
): PermutationResult | null {
  const steps = blockPermutationTestSteps(values, tagged, options)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

// Resamples between yields of blockPermutationTestSteps: small enough that
// a slice stays a few milliseconds on long histories, large enough that
// the generator overhead does not show.
const RESAMPLES_PER_STEP = 200

// The same test as blockPermutationTestDelta, pausing every
// RESAMPLES_PER_STEP resamples so a caller can spread one long test over
// several idle callbacks. Draws, early stopping and the result are
// identical to the one-shot call.
export function* blockPermutationTestSteps(
  values: number[],
  tagged: boolean[],
  options?: BlockPermutationOptions
): Generator<void, PermutationResult | null, void> {
  const n = Math.min(values.length, tagged.length)
  const fraction = options?.fraction ?? WINSORIZE_FRACTION
  const present: number[] = []
  const taggedValues: number[] = []
  const untaggedValues: number[] = []
  let total = 0
  let taggedPositionCount = 0

  for (let position = 0; position < n; position += 1) {
    if (tagged[position]) taggedPositionCount += 1
    const value = values[position]
    if (!Number.isFinite(value)) continue
    present.push(position)
    total += value
    if (tagged[position]) taggedValues.push(value)
    else untaggedValues.push(value)
  }

  if (taggedValues.length === 0 || untaggedValues.length === 0) return null

  const delta =
    (winsorizedMeanOfFinite(taggedValues, fraction) as number) -
    (winsorizedMeanOfFinite(untaggedValues, fraction) as number)
  const observedMagnitude = Math.abs(delta)
  const tolerance = 1e-9 * Math.max(1, observedMagnitude)
  const blockLength = Math.max(
    1,
    Math.floor(options?.blockLength ?? estimateBlockLength(values, tagged, n))
  )
  const blockCount = Math.floor(n / blockLength)

  if (blockCount < 2) {
    return { delta, pValue: 1, resamples: 0, blockLength }
  }

  // Ranks of the present values, for the larger group's walk.
  const order = [...present].sort(
    (left, right) => values[left] - values[right] || left - right
  )
  const sortedValues = order.map((position) => values[position])
  const rankOf = new Int32Array(n).fill(-1)
  order.forEach((position, rank) => {
    rankOf[position] = rank
  })

  // The tag moves, the scores stay. Only the smaller of the tagged and
  // untagged position sets needs mapping each resample.
  const minorityIsTagged = taggedPositionCount <= n - taggedPositionCount
  const minorityPositions: number[] = []
  for (let position = 0; position < n; position += 1) {
    if (tagged[position] === minorityIsTagged) minorityPositions.push(position)
  }

  const resamples = options?.resamples ?? DEFAULT_RESAMPLES
  const stopAfterHits = options?.stopAfterHits ?? STOP_AFTER_HITS
  const rng = createSeededRng(options?.seed ?? 1)
  const blockPool = Int32Array.from({ length: blockCount }, (_, index) => index)
  const assignedBlock = new Int32Array(blockCount)
  const assignedStamp = new Int32Array(blockCount).fill(-1)
  // Blocks of one fixed length only ever move by multiples of it, so a tag
  // whose period divides the length (every other day against an even
  // length) would keep its phase in every resample and the test would lose
  // all power. Multi-day blocks are therefore cut at the estimated length
  // or one day longer, independently per block: a block's new start then
  // depends on how many longer blocks land before it, so each block can
  // change phase, and the longer cuts only add protection. Single days are
  // the ordinary permutation test and keep the lazy fixed-length draw.
  const variableCuts = blockLength > 1
  const blockStart = new Int32Array(blockCount)
  const blockSize = new Int32Array(blockCount)
  const shuffledStart = new Int32Array(blockCount)
  const marked = new Uint8Array(sortedValues.length)
  const markedRanks: number[] = []
  const minorityValues: number[] = []
  let hits = 0
  let drawn = 0

  for (let resample = 0; resample < resamples; resample += 1) {
    if (resample > 0 && resample % RESAMPLES_PER_STEP === 0) yield
    const offset = Math.floor(rng() * n)
    let blockedSpan = blockCount * blockLength
    let cutCount = 0

    if (variableCuts) {
      blockedSpan = 0
      while (n - blockedSpan >= blockLength) {
        const size =
          rng() < 0.5 && n - blockedSpan > blockLength
            ? blockLength + 1
            : blockLength
        blockStart[cutCount] = blockedSpan
        blockSize[cutCount] = size
        blockedSpan += size
        cutCount += 1
      }
      for (let index = 0; index < cutCount; index += 1) blockPool[index] = index
      for (let index = cutCount - 1; index > 0; index -= 1) {
        const pick = Math.floor(rng() * (index + 1))
        const swapped = blockPool[pick]
        blockPool[pick] = blockPool[index]
        blockPool[index] = swapped
      }
      let next = 0
      for (let index = 0; index < cutCount; index += 1) {
        const block = blockPool[index]
        shuffledStart[block] = next
        next += blockSize[block]
      }
    }

    let blocksAssigned = 0
    let minoritySum = 0
    minorityValues.length = 0
    markedRanks.length = 0

    for (const position of minorityPositions) {
      const rotated = (position - offset + n) % n
      let moved = rotated

      if (variableCuts && rotated < blockedSpan) {
        let low = 0
        let high = cutCount - 1
        while (low < high) {
          const middle = (low + high + 1) >> 1
          if (blockStart[middle] <= rotated) low = middle
          else high = middle - 1
        }
        moved = shuffledStart[low] + (rotated - blockStart[low])
      } else if (rotated < blockedSpan) {
        const block = Math.floor(rotated / blockLength)

        // Lazy partial Fisher-Yates: only blocks that hold a minority
        // position draw their destination.
        if (assignedStamp[block] !== resample) {
          const pick =
            blocksAssigned +
            Math.floor(rng() * (blockCount - blocksAssigned))
          const destination = blockPool[pick]
          blockPool[pick] = blockPool[blocksAssigned]
          blockPool[blocksAssigned] = destination
          blocksAssigned += 1
          assignedBlock[block] = destination
          assignedStamp[block] = resample
        }

        moved = assignedBlock[block] * blockLength + (rotated % blockLength)
      }

      const target = (moved + offset) % n
      const rank = rankOf[target]
      if (rank < 0) continue
      const value = values[target]
      minorityValues.push(value)
      minoritySum += value
      marked[rank] = 1
      markedRanks.push(rank)
    }

    const majorityCount = sortedValues.length - minorityValues.length

    // A draw that leaves either side without scores has no contrast. It is
    // left out rather than counted as a hit, which would inflate p.
    if (minorityValues.length === 0 || majorityCount === 0) {
      for (const rank of markedRanks) marked[rank] = 0
      continue
    }

    drawn += 1
    const minorityMean = winsorizedMeanOfFinite(
      minorityValues,
      fraction
    ) as number
    const majorityMean = walkWinsorizedMean(
      sortedValues,
      marked,
      majorityCount,
      total - minoritySum,
      fraction
    )
    const shuffledDelta = minorityIsTagged
      ? minorityMean - majorityMean
      : majorityMean - minorityMean
    const isHit = Math.abs(shuffledDelta) >= observedMagnitude - tolerance

    if (options?.inspectResample) {
      const majority = sortedValues.filter((_, rank) => !marked[rank])
      options.inspectResample({
        tagged: minorityIsTagged ? [...minorityValues] : majority,
        untagged: minorityIsTagged ? majority : [...minorityValues],
        delta: shuffledDelta
      })
    }

    for (const rank of markedRanks) marked[rank] = 0

    if (isHit) {
      hits += 1
      if (hits >= stopAfterHits) {
        return { delta, pValue: hits / drawn, resamples: drawn, blockLength }
      }
    }
  }

  return {
    delta,
    // Add-one smoothing keeps p above zero; a permutation test can never
    // certify impossibility, only rarity.
    pValue: (1 + hits) / (1 + drawn),
    resamples: drawn,
    blockLength
  }
}

// Winsorized mean of the unmarked values in `sortedValues` (ascending),
// given their count and sum, with the interpolated thresholds of
// winsorizedMeanOfFinite: the k + 1 lowest values (positions 0..k) all
// become the low threshold, which lies between positions k and k + 1, and
// the highest mirror that.
function walkWinsorizedMean(
  sortedValues: number[],
  marked: Uint8Array,
  count: number,
  sum: number,
  fraction: number
) {
  const t = fraction * count
  if (count < 2 || t <= 0) return sum / count
  const k = Math.floor(t)
  const r = t - k

  // Sum of positions 0..k and the values at positions k and k + 1.
  const walk = (from: number, step: number) => {
    let tailSum = 0
    let at = 0
    let next = 0
    let seen = 0
    for (
      let index = from;
      index >= 0 && index < sortedValues.length;
      index += step
    ) {
      if (marked[index]) continue
      if (seen <= k) {
        tailSum += sortedValues[index]
        at = sortedValues[index]
      } else {
        next = sortedValues[index]
        break
      }
      seen += 1
    }
    return { tailSum, threshold: at + r * (next - at) }
  }
  const lowTail = walk(0, 1)
  const highTail = walk(sortedValues.length - 1, -1)

  return (
    (sum -
      lowTail.tailSum +
      (k + 1) * lowTail.threshold -
      highTail.tailSum +
      (k + 1) * highTail.threshold) /
    count
  )
}

// Block length for blockPermutationTestDelta. The variance of a mean
// contrast between two series grows with the product of their
// autocorrelations, so with lag-1 autocorrelations rx (tag) and ry (score)
// and AR(1)-like decay the product's integrated time is
// tau = 1 + 2 * rho / (1 - rho) days, rho = rx * ry. Shuffled blocks only
// keep the tag's dependence within a block, so they must be several times
// tau long: simulated persistent null histories (AR 0.7 to 0.95 scores,
// streaky tags) hold the nominal 5% rate at about 8 * tau, while shorter
// blocks still overstate significance. At least 5 blocks are kept to
// shuffle. Without joint persistence the length is one day, the ordinary
// permutation test.
export function estimateBlockLength(
  values: number[],
  tagged: boolean[],
  n = Math.min(values.length, tagged.length)
) {
  const tagSeries = Array.from({ length: n }, (_, index) =>
    tagged[index] ? 1 : 0
  )
  // The score's persistence is measured on residuals from the two group
  // means: a real effect of a streaky tag makes the raw scores look
  // persistent too, and counting that would only cost the test power.
  const groupMean = (isTagged: boolean) => {
    let sum = 0
    let count = 0
    for (let index = 0; index < n; index += 1) {
      if (tagged[index] === isTagged && Number.isFinite(values[index])) {
        sum += values[index]
        count += 1
      }
    }
    return count > 0 ? sum / count : 0
  }
  const taggedMean = groupMean(true)
  const untaggedMean = groupMean(false)
  const residuals = Array.from(
    { length: n },
    (_, index) => values[index] - (tagged[index] ? taggedMean : untaggedMean)
  )
  // The product is what matters, so two negative autocorrelations (a tag
  // that alternates against a score that alternates) count as persistence
  // too. When gaps leave too few nearby score pairs to measure the score's
  // persistence, it is assumed to be as strong as possible rather than
  // absent, so missing days can never switch the protection off.
  // The joint estimate reads the tag only on scored days, the same pairs
  // the residuals are measured on: tags on unscored days never enter the
  // contrast, and their pattern could cancel the scored days' persistence.
  // The fallback, with no measurable score pairs, reads the whole calendar.
  const scoredTagSeries = tagSeries.map((value, index) =>
    Number.isFinite(residuals[index]) ? value : Number.NaN
  )
  const persistence =
    jointPerDayPersistence(scoredTagSeries, residuals) ??
    Math.abs(perDayAutocorrelation(tagSeries) ?? 0)

  if (persistence < 0.1) return 1

  const rho = Math.min(persistence, 0.99)
  const tau = 1 + (2 * rho) / (1 - rho)

  return Math.max(1, Math.min(Math.ceil(8 * tau), Math.floor(n / 5)))
}

// Per-day autocorrelation of a series with gaps: the autocorrelation at
// the shortest calendar lag (up to a week) that has at least 10 pairs of
// finite values, converted to one day as for an AR(1) process. Null when no
// lag qualifies. An even lag cannot tell the daily sign, so it reads as
// positive persistence.
function perDayAutocorrelation(series: number[]) {
  for (let lag = 1; lag <= 7; lag += 1) {
    const result = autocorrelationAtLag(series, lag)
    if (result === null) continue
    return toPerDay(result, lag)
  }
  return null
}

// Per-day joint persistence of the tag and the score residuals, measured at
// the shortest calendar lag (up to a week) where the residuals have enough
// pairs. Both series are measured at that same lag and on the same scored
// days: a score recorded every other day is only seen at lag 2, and a
// positive lag-2 correlation fits a daily alternation as well as a daily
// streak. Under AR(1) decay the lag-L product is the per-day product to
// the power L, so its root is the per-day persistence. An even lag cannot
// tell whether the daily product is positive or negative, so it counts as
// positive and keeps the protection. A lag only qualifies when it covers
// at least half as many pairs as the best-covered lag: a short daily
// stretch in an every-other-day history gives lag 1 its ten pairs, but an
// estimate from that stretch alone must not decide for the whole history.
// Null when the residuals have no measurable lag.
function jointPerDayPersistence(tagSeries: number[], residuals: number[]) {
  const pairCounts = Array.from({ length: 8 }, (_, lag) =>
    lag === 0 ? 0 : finitePairCount(residuals, lag)
  )
  const enough = Math.max(10, Math.max(...pairCounts) / 2)
  for (let lag = 1; lag <= 7; lag += 1) {
    if (pairCounts[lag] < enough) continue
    const scoreResult = autocorrelationAtLag(residuals, lag)
    if (scoreResult === null) continue
    const tagResult = autocorrelationAtLag(tagSeries, lag) ?? 0
    return toPerDay(tagResult * scoreResult, lag)
  }
  return null
}

function finitePairCount(series: number[], lag: number) {
  let pairs = 0
  for (let index = lag; index < series.length; index += 1) {
    if (Number.isFinite(series[index - lag]) && Number.isFinite(series[index])) {
      pairs += 1
    }
  }
  return pairs
}

function toPerDay(correlation: number, lag: number) {
  const magnitude = Math.abs(correlation) ** (1 / lag)
  return correlation < 0 && lag % 2 === 1 ? -magnitude : magnitude
}

// Autocorrelation at `lag` over pairs where both values are finite, or null
// with fewer than 10 such pairs. The pair count is checked first, so a
// constant series only reads as unpersistent where the lag is measurable.
function autocorrelationAtLag(series: number[], lag: number) {
  const finite = series.filter((value) => Number.isFinite(value))
  if (finite.length < 3) return null
  const mean = finite.reduce((sum, value) => sum + value, 0) / finite.length

  let covariance = 0
  let pairs = 0
  for (let index = lag; index < series.length; index += 1) {
    const previous = series[index - lag]
    const current = series[index]
    if (!Number.isFinite(previous) || !Number.isFinite(current)) continue
    covariance += (previous - mean) * (current - mean)
    pairs += 1
  }
  if (pairs < 10) return null

  let variance = 0
  for (const value of finite) variance += (value - mean) ** 2
  if (variance === 0) return 0

  return covariance / pairs / (variance / finite.length)
}

// Longest stretch of empty days the calendar keeps between two known days.
// A longer gap is cut to this length: it still separates the two sides by
// far more than any lag the persistence estimate reads, while one stray
// far-off date cannot make every pair allocate a calendar of millions of
// days.
const MAX_CALENDAR_GAP_DAYS = 366

// Lays dated observations out on a calendar from the first to the last
// date, one slot per day, so time-aware tests see real day distances.
// Days without a row (or without a finite value) become NaN gaps and are
// untagged; a gap day carrying the tag still counts as tagged, so the tag's
// streak structure is kept even where the score is missing. `taggedDates`
// marks tag days that may have no row at all (no metrics synced that day):
// those inside the rows' span become tagged gaps, adding no score and not
// widening the calendar. Empty stretches longer than MAX_CALENDAR_GAP_DAYS
// are shortened to it.
//
// `compact` is for samples that dropped days on purpose (the "exclude
// untagged days" setting): days without a row are then not in the sample
// rather than unscored, so they get no slot and the known days sit next
// to each other in calendar order. Rows with a missing value and tag days
// without a row still become gaps, since the tag can fall on those.
export function buildCalendarSeries(
  rows: Array<{ date: string; value: number | null | undefined; tagged: boolean }>,
  taggedDates?: Iterable<string>,
  options?: { compact?: boolean }
) {
  const dayNumber = (date: string) => {
    const [year, month, day] = date.split("-").map(Number)
    return Math.round(Date.UTC(year, month - 1, day) / 86_400_000)
  }
  const numbers = rows.map((row) => dayNumber(row.date))
  const valid = numbers.filter((number) => Number.isFinite(number))
  if (valid.length === 0) return { values: [] as number[], tagged: [] as boolean[] }

  const first = Math.min(...valid)
  const last = Math.max(...valid)
  const tagOnlyDays: number[] = []
  for (const date of taggedDates ?? []) {
    const number = dayNumber(date)
    if (number >= first && number <= last) tagOnlyDays.push(number)
  }

  // Slot of every known day, walking them in calendar order.
  const known = [...new Set([...valid, ...tagOnlyDays])].sort(
    (left, right) => left - right
  )
  const slotOf = new Map<number, number>()
  let slot = 0
  known.forEach((number, index) => {
    if (index > 0) {
      slot += options?.compact
        ? 1
        : Math.min(number - known[index - 1], MAX_CALENDAR_GAP_DAYS + 1)
    }
    slotOf.set(number, slot)
  })

  const length = slot + 1
  const values = new Array<number>(length).fill(Number.NaN)
  const tagged = new Array<boolean>(length).fill(false)

  rows.forEach((row, index) => {
    const position = slotOf.get(numbers[index])
    if (position === undefined) return
    if (typeof row.value === "number" && Number.isFinite(row.value)) {
      values[position] = row.value
    }
    tagged[position] = tagged[position] || row.tagged
  })

  for (const number of tagOnlyDays) tagged[slotOf.get(number) as number] = true

  return { values, tagged }
}

// Benjamini-Hochberg step-up adjustment: converts p-values from a family of
// simultaneous tests into q-values (false discovery rates). Position
// preserving; null entries pass through and do not count toward the family
// size. Uses the cumulative-minimum fix so q-values are monotone in p.
export function benjaminiHochberg(
  pValues: Array<number | null>
): Array<number | null> {
  const indexed = pValues
    .map((pValue, index) => ({ pValue, index }))
    .filter(
      (entry): entry is { pValue: number; index: number } =>
        entry.pValue !== null && Number.isFinite(entry.pValue)
    )
  const familySize = indexed.length
  const qValues: Array<number | null> = pValues.map(() => null)
  if (familySize === 0) return qValues

  indexed.sort((left, right) => left.pValue - right.pValue)
  let runningMinimum = 1
  for (let rank = familySize; rank >= 1; rank -= 1) {
    const entry = indexed[rank - 1]
    // The largest p-value's adjusted value is itself; computing it as
    // (p * n) / n instead can land one ulp below p and break the q >= p
    // invariant, so the boundary is taken exactly.
    const raw =
      rank === familySize
        ? entry.pValue
        : (entry.pValue * familySize) / rank
    runningMinimum = Math.min(runningMinimum, raw)
    qValues[entry.index] = Math.min(1, runningMinimum)
  }
  return qValues
}

// Two-sided normal tail probability for a z-score, so coefficient
// significance can enter the same Benjamini-Hochberg machinery the
// permutation families use. Abramowitz and Stegun 7.1.26 for erf, accurate
// to about 1.5e-7, far tighter than the 0.05 and 0.15 cuts it feeds.
export function normalPValueFromZ(z: number): number | null {
  if (!Number.isFinite(z)) return null
  const x = Math.abs(z) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * x)
  const erf =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
      t +
      0.254829592) *
      t *
      Math.exp(-x * x)
  return Math.min(1, Math.max(0, 1 - erf))
}

function confidenceFromCounts(
  strength: "high" | "medium" | "none",
  taggedCount: number,
  untaggedCount: number
): ConfidenceLevel {
  if (strength === "high" && taggedCount >= 10 && untaggedCount >= 20) {
    return "high"
  }
  if (strength !== "none" && taggedCount >= 5 && untaggedCount >= 10) {
    return "medium"
  }
  return "low"
}

export function confidenceFromPValue(
  pValue: number | null,
  taggedCount: number,
  untaggedCount: number
): ConfidenceLevel {
  if (pValue === null || !Number.isFinite(pValue)) return "low"
  const strength = pValue < 0.05 ? "high" : pValue < 0.15 ? "medium" : "none"
  return confidenceFromCounts(strength, taggedCount, untaggedCount)
}

export function confidenceFromEffectSe(
  effect: number,
  standardError: number,
  taggedCount: number,
  untaggedCount: number
): ConfidenceLevel {
  if (!Number.isFinite(effect) || !Number.isFinite(standardError)) return "low"
  if (standardError < 0) return "low"
  // A zero standard error means the effect is pinned down exactly, so a
  // non-zero effect is maximally significant (infinite ratio), mirroring the
  // p-value path where p approaching zero reads high, not low. Only a zero
  // effect with zero error is genuinely uninformative.
  if (standardError === 0) {
    return confidenceFromCounts(
      effect === 0 ? "none" : "high",
      taggedCount,
      untaggedCount
    )
  }
  // The same two-sided p cuts (0.05 and 0.15) every other badge uses, so a
  // z-score earns the same level here as anywhere else: z = 1.96 and 1.44,
  // not the looser 2 and 1.3 this used to apply.
  return confidenceFromPValue(
    normalPValueFromZ(effect / standardError),
    taggedCount,
    untaggedCount
  )
}
