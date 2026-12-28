// Both ends saturate for the tag columns the model penalizes on their raw
// 0/1 scale, where a tag's shrinkage is about m / (m + lambda) with
// m = n p (1 - p), roughly its tagged days for a rare tag: 0.25 shrinks a
// tag on 5 of 60 days by about 5% and anything better supported by less,
// and 1024 leaves under 3% of any tag's effect in a 90 day sample. So a
// pick at either end means "no shrinkage" or "no signal", not that the grid
// cut the search short.
const LAMBDA_CANDIDATES = [0.25, 1, 4, 16, 64, 256, 1024]
const FALLBACK_LAMBDA = 16
// The automatic Newey-West window: this multiple of Andrews' AR(1) plug-in,
// capped at this share of the sample. Wider settings (6x, a third of the
// sample) were tried against persistent null histories and did not lower
// the false-positive rate where it is still high (AR 0.9 scores against a
// tag that switches about ten times in 200 days, where the window already
// sits at the cap), so they would only cost power.
const NEWEY_WEST_WINDOW_FACTOR = 3
const NEWEY_WEST_MAX_SHARE = 0.25
const MIN_CV_ROWS = 60
const DEFAULT_FOLDS = 5
// Rows per cross-validation block. Blocks are dealt to the folds in turn,
// so every fold is spread across the whole history (see selectRidgeLambda).
const CV_BLOCK_ROWS = 7

// Cholesky factorization of a symmetric positive definite A into L L'.
// Returns null when A is not positive definite (or numerically singular).
// Factoring once and reusing the factor across right-hand sides keeps
// repeated solves (and full inversion) at O(k^2) per solve instead of
// redoing the O(k^3) decomposition every time.
function choleskyDecompose(matrix: number[][]): number[][] | null {
  const size = matrix.length
  const lower: number[][] = Array.from({ length: size }, () =>
    new Array<number>(size).fill(0)
  )
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col <= row; col += 1) {
      let sum = matrix[row][col]
      for (let k = 0; k < col; k += 1) {
        sum -= lower[row][k] * lower[col][k]
      }
      if (row === col) {
        if (sum <= 1e-12) return null
        lower[row][row] = Math.sqrt(sum)
      } else {
        lower[row][col] = sum / lower[col][col]
      }
    }
  }
  return lower
}

function choleskySolve(lower: number[][], rhs: number[]): number[] {
  const size = lower.length
  // Forward substitution: L z = b
  const z = new Array<number>(size).fill(0)
  for (let row = 0; row < size; row += 1) {
    let sum = rhs[row]
    for (let k = 0; k < row; k += 1) sum -= lower[row][k] * z[k]
    z[row] = sum / lower[row][row]
  }
  // Back substitution: L' x = z
  const x = new Array<number>(size).fill(0)
  for (let row = size - 1; row >= 0; row -= 1) {
    let sum = z[row]
    for (let k = row + 1; k < size; k += 1) sum -= lower[k][row] * x[k]
    x[row] = sum / lower[row][row]
  }
  return x
}

// Solves A x = b for a symmetric positive definite A via Cholesky.
export function solveSymmetric(
  matrix: number[][],
  rhs: number[]
): number[] | null {
  const lower = choleskyDecompose(matrix)
  return lower === null ? null : choleskySolve(lower, rhs)
}

function invertFromCholesky(lower: number[][]): number[][] {
  const size = lower.length
  const inverse: number[][] = []
  for (let col = 0; col < size; col += 1) {
    const unit = new Array<number>(size).fill(0)
    unit[col] = 1
    inverse.push(choleskySolve(lower, unit))
  }
  // Columns of the inverse, transposed back to rows (symmetric, so equal).
  return inverse
}

export interface RidgeFit {
  intercept: number
  coefficients: number[]
  standardErrors: number[]
  // Variance inflation factor of each column against all the others
  // (1 / (1 - R^2) on the standardized design), or null when standard
  // errors were not requested. Huge values flag columns the data cannot
  // separate from other columns: their individual coefficients are an
  // arbitrary split chosen by the penalty, not evidence. Constant columns
  // report Infinity.
  varianceInflation: number[] | null
  // Number of calendar lags in the Newey-West window. Zero covers two
  // cases: the option was omitted (independent-errors covariance), or the
  // serial-correlation-robust covariance ran with no lags (a residual-
  // weighted, heteroskedasticity-robust estimate).
  neweyWestLags: number
  // Share b = (lags + 1) / n of the sample the Newey-West window covers, 0
  // without lags. Test a coefficient (or a sum) over its standard error
  // with fixedBPValue(z, fixedBShare), not the normal distribution.
  fixedBShare: number
  // Full coefficient covariance on the raw feature scale, so callers can
  // put a standard error on a SUM of coefficients. Null when standard
  // errors were not requested. Rows and columns of constant (dropped)
  // features are zero.
  covariance: number[][] | null
  lambda: number
  usedDays: number
}

interface Standardized {
  columns: number[][]
  means: number[]
  scales: number[]
  constant: boolean[]
}

function standardizeColumns(rows: number[][], featureCount: number): Standardized {
  const n = rows.length
  const means = new Array<number>(featureCount).fill(0)
  const scales = new Array<number>(featureCount).fill(1)
  const constant = new Array<boolean>(featureCount).fill(false)
  const columns: number[][] = []
  for (let j = 0; j < featureCount; j += 1) {
    let sum = 0
    for (let i = 0; i < n; i += 1) sum += rows[i][j]
    const mean = sum / n
    let variance = 0
    for (let i = 0; i < n; i += 1) {
      const centered = rows[i][j] - mean
      variance += centered * centered
    }
    const scale = Math.sqrt(variance / n)
    means[j] = mean
    if (scale < 1e-9) {
      constant[j] = true
      scales[j] = 1
      columns.push(new Array<number>(n).fill(0))
    } else {
      scales[j] = scale
      const column = new Array<number>(n)
      for (let i = 0; i < n; i += 1) column[i] = (rows[i][j] - mean) / scale
      columns.push(column)
    }
  }
  return { columns, means, scales, constant }
}

interface RidgePrepared {
  n: number
  featureCount: number
  yMean: number
  centeredY: number[]
  columns: number[][]
  means: number[]
  scales: number[]
  constant: boolean[]
  gram: number[][]
  zty: number[]
}

// The expensive, lambda-independent half of a ridge fit: standardization,
// the Gram matrix Z'Z, and Z'y. Lambda only shifts the Gram diagonal, so
// one preparation can serve many lambda candidates.
function prepareRidge(
  rows: number[][],
  outcomes: number[]
): RidgePrepared | null {
  const n = rows.length
  if (n === 0) return null
  const featureCount = rows[0]?.length ?? 0
  if (featureCount === 0) return null

  const yMean = outcomes.reduce((sum, value) => sum + value, 0) / n
  const centeredY = outcomes.map((value) => value - yMean)
  const { columns, means, scales, constant } = standardizeColumns(
    rows,
    featureCount
  )

  const gram: number[][] = Array.from({ length: featureCount }, () =>
    new Array<number>(featureCount).fill(0)
  )
  const zty = new Array<number>(featureCount).fill(0)
  for (let a = 0; a < featureCount; a += 1) {
    const colA = columns[a]
    for (let b = a; b < featureCount; b += 1) {
      const colB = columns[b]
      let dot = 0
      for (let i = 0; i < n; i += 1) dot += colA[i] * colB[i]
      gram[a][b] = dot
      gram[b][a] = dot
    }
    let dotY = 0
    for (let i = 0; i < n; i += 1) dotY += colA[i] * centeredY[i]
    zty[a] = dotY
  }

  return {
    n,
    featureCount,
    yMean,
    centeredY,
    columns,
    means,
    scales,
    constant,
    gram,
    zty
  }
}

interface RidgeSolution {
  intercept: number
  coefficients: number[]
  standardizedCoefficients: number[]
  penalizedFactor: number[][]
}

// Diagonal shift of an unpenalized column, relative to its Gram entry: just
// enough to keep the Cholesky factor defined if controls are (nearly)
// collinear with each other, far too small to shrink anything.
const UNPENALIZED_JITTER = 1e-9

export interface RidgePenaltyOptions {
  // False leaves a column unshrunk (a control the model must hold fully
  // constant); omitted, every column is penalized.
  penalized?: boolean[]
  // Penalize lambda * beta^2 on each column's raw scale instead of its
  // standardized one. For a 0/1 tag column the standardized penalty shrinks
  // by n / (n + lambda) whatever the tag's frequency, so a tag on 5 days is
  // shrunk exactly like one on 200. On the raw scale the shrinkage is about
  // n p (1 - p) / (n p (1 - p) + lambda): rare tags, backed by few days,
  // are shrunk more.
  rawScale?: boolean
}

// The cheap, per-lambda half: shift the Gram diagonal, factor, solve, and
// map the coefficients back to the raw feature scale. Constant columns are
// all zeros after standardization and always take lambda, which keeps
// their diagonal positive.
function solvePrepared(
  prepared: RidgePrepared,
  lambda: number,
  penalty: RidgePenaltyOptions = {}
): RidgeSolution | null {
  const { featureCount, gram, zty, yMean, means, scales, constant } = prepared
  const { penalized, rawScale } = penalty
  const penalizedGram = gram.map((row, index) =>
    row.map((value, col) => {
      if (index !== col) return value
      if (constant[index]) return value + lambda
      if (penalized === undefined || penalized[index]) {
        // beta_raw = beta_std / scale, so lambda beta_raw^2 is
        // (lambda / scale^2) beta_std^2.
        return value + (rawScale ? lambda / scales[index] ** 2 : lambda)
      }
      return value * (1 + UNPENALIZED_JITTER)
    })
  )
  const penalizedFactor = choleskyDecompose(penalizedGram)
  if (penalizedFactor === null) return null
  const standardizedCoefficients = choleskySolve(penalizedFactor, zty)

  const coefficients = new Array<number>(featureCount).fill(0)
  let intercept = yMean
  for (let j = 0; j < featureCount; j += 1) {
    if (constant[j]) continue
    coefficients[j] = standardizedCoefficients[j] / scales[j]
    intercept -= coefficients[j] * means[j]
  }

  return { intercept, coefficients, standardizedCoefficients, penalizedFactor }
}

// Closed-form ridge on standardized columns. Coefficients and standard
// errors are mapped back to the raw feature scale, so with binary tag
// features a coefficient reads directly in outcome units (score points).
//
// Standard errors use the sandwich P^-1 S P^-1 with P = Z'Z + lambda D,
// where D is diagonal: 1 for penalized columns (1 / scale^2 with
// `rawScale`) and 0 for unpenalized ones (`penalized`, default all).
// With independent errors S = sigma^2 Z'Z. The noise variance divides the
// RSS by ridge's residual degrees of freedom, n - 1 - 2 df + df2 with
// df = trace(H) and df2 = trace(H'H) for the smoother H (the intercept takes
// the 1): ridge's smoother is not idempotent, so its prediction degrees of
// freedom (df) are not its residual ones, and using n - df understates the
// noise.
//
// Daily health data is serially correlated, so callers can pass
// `neweyWestLags` ("auto" or a number) with the calendar day of each row:
// S then becomes the Bartlett-weighted Newey-West estimate over calendar
// lags, with the same residual degrees-of-freedom scaling, so persistent
// residuals lined up with persistent tags widen the errors instead of
// passing for independent evidence. "auto" picks the lag window from the
// residuals' lag-1 autocorrelation (Andrews' AR(1) plug-in rule).
export function fitRidge(
  rows: number[][],
  outcomes: number[],
  options: {
    lambda: number
    computeStandardErrors?: boolean
    neweyWestLags?: number | "auto"
    penalized?: boolean[]
    rawScale?: boolean
    rowDays?: number[]
  }
): RidgeFit | null {
  const { lambda } = options
  if (
    typeof options.neweyWestLags === "number" &&
    !Number.isFinite(options.neweyWestLags)
  ) {
    throw new RangeError("neweyWestLags must be a finite number or \"auto\"")
  }
  const computeStandardErrors = options.computeStandardErrors ?? true

  const prepared = prepareRidge(rows, outcomes)
  if (prepared === null) return null
  const solved = solvePrepared(prepared, lambda, {
    penalized: options.penalized,
    rawScale: options.rawScale
  })
  if (solved === null) return null
  const { n, featureCount, columns, centeredY, scales, constant, gram } =
    prepared

  // Standard errors dominate the cost of a fit (matrix inversion), so the
  // cross-validation path skips them; it only needs predictions.
  const standardErrors = new Array<number>(featureCount).fill(0)
  let covariance: number[][] | null = null
  let varianceInflation: number[] | null = null
  let neweyWestLags = 0
  let fixedBShare = 0
  if (computeStandardErrors) {
    // Residuals of the standardized fit.
    let rss = 0
    const residuals = new Array<number>(n)
    for (let i = 0; i < n; i += 1) {
      let predicted = 0
      for (let j = 0; j < featureCount; j += 1) {
        predicted += columns[j][i] * solved.standardizedCoefficients[j]
      }
      const residual = centeredY[i] - predicted
      residuals[i] = residual
      rss += residual * residual
    }
    // Sandwich covariance on the standardized scale, reusing the Cholesky
    // factor already computed for the coefficient solve. The whole matrix
    // is kept, not only its diagonal: a caller that reports the SUM of
    // several coefficients (same-day plus next-day carry-over, or every tag
    // in a selection) needs the off-diagonal terms, and collinear tag
    // columns carry large ones. Adding variances alone would badly misstate
    // the precision of those sums.
    const penalizedInverse = invertFromCholesky(solved.penalizedFactor)
    // G P^-1, computed once and reused for every row of the product below.
    const gramTimesInverse: number[][] = Array.from(
      { length: featureCount },
      () => new Array<number>(featureCount).fill(0)
    )
    for (let a = 0; a < featureCount; a += 1) {
      for (let k = 0; k < featureCount; k += 1) {
        let sum = 0
        for (let b = 0; b < featureCount; b += 1) {
          sum += gram[a][b] * penalizedInverse[b][k]
        }
        gramTimesInverse[a][k] = sum
      }
    }

    // trace(H) and trace(H'H) for H = Z P^-1 Z': with M = G P^-1,
    // trace(H) = trace(M) and trace(H H) = sum of M[a][k] * M[k][a]. The
    // intercept adds its own exact projection, hence the extra 1 below.
    let effectiveDof = 0
    let effectiveDofSquared = 0
    for (let a = 0; a < featureCount; a += 1) {
      effectiveDof += gramTimesInverse[a][a]
      for (let k = 0; k < featureCount; k += 1) {
        effectiveDofSquared += gramTimesInverse[a][k] * gramTimesInverse[k][a]
      }
    }
    const residualDof = Math.max(
      1,
      n - 1 - 2 * effectiveDof + effectiveDofSquared
    )

    // The middle of the sandwich on the standardized scale.
    const lagWindow =
      options.neweyWestLags === undefined
        ? null
        : options.neweyWestLags === "auto"
          ? autoNeweyWestLags(residuals, options.rowDays)
          : Math.max(0, Math.floor(options.neweyWestLags))
    let middle: number[][]
    if (lagWindow === null) {
      const sigmaSquared = rss / residualDof
      middle = gram.map((row) => row.map((value) => sigmaSquared * value))
    } else {
      neweyWestLags = lagWindow
      // With a lag window that is a sizable share b of the sample, the
      // Bartlett estimate is biased down and its t-ratios have fatter tails
      // than the normal. That is corrected where the p-value is taken
      // (fixedBPValue with fixedBShare), at every level, rather than by one
      // variance rescale that is only right at one level.
      fixedBShare = lagWindow > 0 ? Math.min(1, (lagWindow + 1) / n) : 0
      middle = neweyWestMiddle(
        columns,
        residuals,
        options.rowDays,
        lagWindow
      ).map((row) => row.map((value) => (value * n) / residualDof))
    }
    // M P^-1 for the middle matrix, reused for every row of the product.
    const middleTimesInverse: number[][] = Array.from(
      { length: featureCount },
      () => new Array<number>(featureCount).fill(0)
    )
    for (let a = 0; a < featureCount; a += 1) {
      for (let k = 0; k < featureCount; k += 1) {
        let sum = 0
        for (let b = 0; b < featureCount; b += 1) {
          sum += middle[a][b] * penalizedInverse[b][k]
        }
        middleTimesInverse[a][k] = sum
      }
    }

    // Cov(b) = P^-1 S P^-1, then divided back onto the raw feature scale.
    // Only the upper triangle is computed and mirrored, so the result is
    // exactly symmetric.
    covariance = Array.from({ length: featureCount }, () =>
      new Array<number>(featureCount).fill(0)
    )
    for (let j = 0; j < featureCount; j += 1) {
      if (constant[j]) continue
      for (let k = j; k < featureCount; k += 1) {
        if (constant[k]) continue
        let sum = 0
        for (let a = 0; a < featureCount; a += 1) {
          sum += penalizedInverse[j][a] * middleTimesInverse[a][k]
        }
        const value = sum / (scales[j] * scales[k])
        covariance[j][k] = value
        covariance[k][j] = value
      }
    }

    varianceInflation = varianceInflationFactors(gram, constant)

    // Derived from the same matrix so a variance and its standard error can
    // never disagree.
    for (let j = 0; j < featureCount; j += 1) {
      standardErrors[j] = Math.sqrt(Math.max(0, covariance[j][j]))
    }
  }

  return {
    intercept: solved.intercept,
    coefficients: solved.coefficients,
    standardErrors,
    covariance,
    varianceInflation,
    neweyWestLags,
    fixedBShare,
    lambda,
    usedDays: n
  }
}

// Newey-West middle matrix with Bartlett weights over calendar lags:
// sum over |l| <= L of (1 - |l| / (L + 1)) Gamma_l, Gamma_l = sum_t u_t u_{t-l}'
// with u_t = e_t z_t. Computed as (1 / (L + 1)) times the sum of outer
// products of moving calendar-window sums of u, which equals the Bartlett
// sum exactly and costs one k x k outer product per calendar day instead
// of one per pair of rows and lag. Days without a row contribute nothing,
// so calendar gaps are respected.
function neweyWestMiddle(
  columns: number[][],
  residuals: number[],
  rowDays: number[] | undefined,
  lags: number
) {
  const featureCount = columns.length
  const n = residuals.length
  const days = (rowDays ?? residuals.map((_, index) => index)).map(Math.round)
  const firstDay = Math.min(...days)
  const span = Math.max(...days) - firstDay + 1
  const byDay: Array<number[] | null> = new Array(span).fill(null)
  for (let i = 0; i < n; i += 1) {
    const u = new Array<number>(featureCount)
    for (let j = 0; j < featureCount; j += 1) u[j] = residuals[i] * columns[j][i]
    const slot = Math.round(days[i] - firstDay)
    const existing = byDay[slot]
    if (existing) {
      for (let j = 0; j < featureCount; j += 1) existing[j] += u[j]
    } else {
      byDay[slot] = u
    }
  }

  const middle: number[][] = Array.from({ length: featureCount }, () =>
    new Array<number>(featureCount).fill(0)
  )
  const windowSum = new Array<number>(featureCount).fill(0)
  // Windows cover [start, start + lags] for every start from -lags to the
  // last day, so edge pairs get the same weights as interior ones.
  for (let end = 0; end < span + lags; end += 1) {
    const entering = end < span ? byDay[end] : null
    if (entering) for (let j = 0; j < featureCount; j += 1) windowSum[j] += entering[j]
    const leavingDay = end - lags - 1
    const leaving = leavingDay >= 0 ? byDay[leavingDay] : null
    if (leaving) for (let j = 0; j < featureCount; j += 1) windowSum[j] -= leaving[j]
    for (let a = 0; a < featureCount; a += 1) {
      const left = windowSum[a]
      if (left === 0) continue
      const row = middle[a]
      for (let b = a; b < featureCount; b += 1) row[b] += left * windowSum[b]
    }
  }
  for (let a = 0; a < featureCount; a += 1) {
    for (let b = a; b < featureCount; b += 1) {
      const value = middle[a][b] / (lags + 1)
      middle[a][b] = value
      middle[b][a] = value
    }
  }
  return middle
}

// Lag window for the Bartlett kernel: three times Andrews' AR(1) plug-in
// 1.1447 * (alpha * n)^(1/3), alpha = 4 rho^2 / (1 - rho^2)^2, using the
// lag-1 autocorrelation of residuals on adjacent calendar days, capped at a
// quarter of the rows. Plain Andrews windows still overstated significance
// on persistent null histories (AR 0.9 scores against streaky tags); the
// wider window plus the fixed-b scaling in fitRidge brought them down to
// about the rate seen on independent data.
function autoNeweyWestLags(residuals: number[], rowDays: number[] | undefined) {
  const n = residuals.length
  const days = rowDays ?? residuals.map((_, index) => index)
  let variance = 0
  for (const residual of residuals) variance += residual * residual
  variance /= n
  // Pairs are found by calendar day, so the rows may arrive in any order.
  const residualByDay = new Map<number, number>()
  days.forEach((day, index) => {
    const key = Math.round(day)
    residualByDay.set(key, (residualByDay.get(key) ?? 0) + residuals[index])
  })
  let covariance = 0
  let pairs = 0
  for (const [day, residual] of residualByDay) {
    const previous = residualByDay.get(day - 1)
    if (previous === undefined) continue
    covariance += residual * previous
    pairs += 1
  }
  if (pairs === 0 || variance === 0) return 0
  const rho = Math.max(0, Math.min(0.97, covariance / pairs / variance))
  if (rho === 0) return 0
  const alpha = (4 * rho * rho) / (1 - rho * rho) ** 2
  return Math.min(
    Math.floor(n * NEWEY_WEST_MAX_SHARE),
    Math.floor(NEWEY_WEST_WINDOW_FACTOR * 1.1447 * Math.cbrt(alpha * n))
  )
}

// VIF_j = G_jj * [G^-1]_jj on the standardized Gram matrix, i.e.
// 1 / (1 - R^2) of column j regressed on the others. A tiny ridge keeps the
// inverse finite for exactly collinear designs, where the factor becomes
// enormous instead of undefined.
function varianceInflationFactors(gram: number[][], constant: boolean[]) {
  const size = gram.length
  const ridge = 1e-9 * Math.max(1, ...gram.map((row, index) => row[index]))
  const lower = choleskyDecompose(
    gram.map((row, index) =>
      row.map((value, col) =>
        index === col ? value + (constant[index] ? 1 : ridge) : value
      )
    )
  )
  if (lower === null) return new Array<number>(size).fill(Number.POSITIVE_INFINITY)
  const inverse = invertFromCholesky(lower)
  return gram.map((row, index) =>
    constant[index] ? Number.POSITIVE_INFINITY : row[index] * inverse[index][index]
  )
}

// Picks lambda by blocked k-fold cross-validation. Rows (which must arrive
// date-sorted) are cut into short blocks of CV_BLOCK_ROWS consecutive days,
// and block b is held out in fold b mod k. Each held-out block keeps most of
// the autocorrelation of daily health data away from its training days,
// while every fold still spans the whole history.
//
// Folds that were one contiguous fifth of the history made the unpenalized
// season and trend controls, nearly collinear over short spans, extrapolate
// across the gap. Their held-out error then swamped the comparison between
// lambdas, and the pick jumped erratically, often to the top of the grid,
// where every tag effect is shrunk to almost nothing (#101). With short
// interleaved blocks the controls only interpolate.
//
// Ties break toward the larger lambda.
export function selectRidgeLambda(
  rows: number[][],
  outcomes: number[],
  options?: {
    candidates?: number[]
    folds?: number
    penalized?: boolean[]
    rawScale?: boolean
  }
): number {
  const candidates = options?.candidates ?? LAMBDA_CANDIDATES
  const folds = options?.folds ?? DEFAULT_FOLDS
  const n = rows.length
  if (n < MIN_CV_ROWS || candidates.length === 0) return FALLBACK_LAMBDA

  const totals = new Array<number>(candidates.length).fill(0)
  const scored = new Array<number>(candidates.length).fill(0)
  for (let fold = 0; fold < folds; fold += 1) {
    const trainRows: number[][] = []
    const trainOutcomes: number[] = []
    const testRows: number[][] = []
    const testOutcomes: number[] = []
    for (let i = 0; i < n; i += 1) {
      if (cvFoldOf(i, folds) === fold) {
        testRows.push(rows[i])
        testOutcomes.push(outcomes[i])
      } else {
        trainRows.push(rows[i])
        trainOutcomes.push(outcomes[i])
      }
    }
    if (testRows.length === 0) continue
    // One preparation per fold serves every lambda candidate, since lambda
    // only shifts the Gram diagonal.
    const prepared = prepareRidge(trainRows, trainOutcomes)
    if (prepared === null) continue
    for (let index = 0; index < candidates.length; index += 1) {
      const solution = solvePrepared(prepared, candidates[index], {
        penalized: options?.penalized,
        rawScale: options?.rawScale
      })
      if (solution === null) continue
      let squared = 0
      for (let i = 0; i < testRows.length; i += 1) {
        let predicted = solution.intercept
        for (let j = 0; j < testRows[i].length; j += 1) {
          predicted += solution.coefficients[j] * testRows[i][j]
        }
        const error = testOutcomes[i] - predicted
        squared += error * error
      }
      totals[index] += squared / testRows.length
      scored[index] += 1
    }
  }

  let bestLambda = FALLBACK_LAMBDA
  let bestError = Number.POSITIVE_INFINITY
  for (let index = 0; index < candidates.length; index += 1) {
    if (scored[index] === 0) continue
    const mean = totals[index] / scored[index]
    // <= so ties move toward more shrinkage (candidates ascend).
    if (mean <= bestError) {
      bestError = mean
      bestLambda = candidates[index]
    }
  }
  return bestLambda
}

// The cross-validation fold of row i: its block of CV_BLOCK_ROWS rows,
// dealt to the folds in turn.
export function cvFoldOf(index: number, folds: number) {
  return Math.floor(index / CV_BLOCK_ROWS) % folds
}
