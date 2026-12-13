import { describe, expect, it } from "vitest"

import { createSeededRng } from "./stats"
import { cvFoldOf, fitRidge, selectRidgeLambda, solveSymmetric } from "./regression"

describe("solveSymmetric", () => {
  it("solves a hand-checked 3x3 system", () => {
    // A = [[4,2,0],[2,5,1],[0,1,3]], x = [1,2,3] gives b = [8,15,11].
    const solution = solveSymmetric(
      [
        [4, 2, 0],
        [2, 5, 1],
        [0, 1, 3]
      ],
      [8, 15, 11]
    )
    expect(solution).not.toBeNull()
    expect(solution![0]).toBeCloseTo(1, 8)
    expect(solution![1]).toBeCloseTo(2, 8)
    expect(solution![2]).toBeCloseTo(3, 8)
  })

  it("returns null for a non positive definite matrix", () => {
    expect(
      solveSymmetric(
        [
          [1, 2],
          [2, 1]
        ],
        [1, 1]
      )
    ).toBeNull()
  })

  it("returns null for a singular matrix", () => {
    expect(
      solveSymmetric(
        [
          [1, 1],
          [1, 1]
        ],
        [2, 2]
      )
    ).toBeNull()
  })
})

// Builds n rows of synthetic data: y = intercept + sum(beta_j x_j) + noise.
function synthetic(
  seed: number,
  n: number,
  betas: number[],
  intercept: number,
  noiseSpread: number
) {
  const rng = createSeededRng(seed)
  const rows: number[][] = []
  const outcomes: number[] = []
  for (let i = 0; i < n; i += 1) {
    const row = betas.map(() => (rng() < 0.4 ? 1 : 0))
    let y = intercept + (rng() - 0.5) * noiseSpread
    for (let j = 0; j < betas.length; j += 1) y += betas[j] * row[j]
    rows.push(row)
    outcomes.push(y)
  }
  return { rows, outcomes }
}

describe("fitRidge", () => {
  it("recovers known coefficients on noiseless data with tiny lambda", () => {
    const { rows, outcomes } = synthetic(3, 200, [5, -3, 2], 70, 0)
    const fit = fitRidge(rows, outcomes, { lambda: 1e-6 })
    expect(fit).not.toBeNull()
    expect(fit!.intercept).toBeCloseTo(70, 4)
    expect(fit!.coefficients[0]).toBeCloseTo(5, 4)
    expect(fit!.coefficients[1]).toBeCloseTo(-3, 4)
    expect(fit!.coefficients[2]).toBeCloseTo(2, 4)
  })

  it("reports coefficients in raw outcome units despite standardization", () => {
    // A rare binary feature has a small standard deviation; its raw-scale
    // coefficient must still equal the injected point effect.
    const rng = createSeededRng(9)
    const rows: number[][] = []
    const outcomes: number[] = []
    for (let i = 0; i < 400; i += 1) {
      const rare = rng() < 0.06 ? 1 : 0
      rows.push([rare])
      outcomes.push(60 + rare * 8)
    }
    const fit = fitRidge(rows, outcomes, { lambda: 1e-6 })
    expect(fit!.coefficients[0]).toBeCloseTo(8, 3)
  })

  it("shrinks coefficients monotonically as lambda grows", () => {
    const { rows, outcomes } = synthetic(4, 150, [6], 70, 4)
    const magnitudes = [0.01, 1, 10, 100, 1000].map(
      (lambda) => Math.abs(fitRidge(rows, outcomes, { lambda })!.coefficients[0])
    )
    for (let i = 1; i < magnitudes.length; i += 1) {
      expect(magnitudes[i]).toBeLessThan(magnitudes[i - 1])
    }
  })

  it("moves only the intercept when a constant is added to outcomes", () => {
    const { rows, outcomes } = synthetic(5, 150, [4, -2], 70, 4)
    const base = fitRidge(rows, outcomes, { lambda: 2 })!
    const shifted = fitRidge(
      rows,
      outcomes.map((value) => value + 100),
      { lambda: 2 }
    )!
    expect(shifted.intercept).toBeCloseTo(base.intercept + 100, 6)
    expect(shifted.coefficients[0]).toBeCloseTo(base.coefficients[0], 8)
    expect(shifted.coefficients[1]).toBeCloseTo(base.coefficients[1], 8)
  })

  it("leaves unpenalized columns unshrunk while penalizing the rest", () => {
    // Column 0 is a tag, column 1 a control; both carry real effects. A huge
    // lambda shrinks the tag toward zero but must leave the control at its
    // least-squares value, so the control is held fully constant.
    const { rows, outcomes } = synthetic(12, 300, [5, -4], 70, 0)
    const ols = fitRidge(rows, outcomes, { lambda: 1e-9 })!
    const fit = fitRidge(rows, outcomes, {
      lambda: 1e4,
      penalized: [true, false]
    })!
    expect(Math.abs(fit.coefficients[0])).toBeLessThan(0.5)
    // The control only absorbs what the shrunk tag gives up through their
    // small sample correlation, so it stays at the noiseless -4.
    expect(ols.coefficients[1]).toBeCloseTo(-4, 6)
    expect(fit.coefficients[1]).toBeCloseTo(-4, 0)
    expect(fit.standardErrors.every((value) => Number.isFinite(value))).toBe(true)
  })

  it("shrinks a rare tag more than a common one on the raw scale (#44)", () => {
    // Noise-free, true effect 5 on both tags. Standardized penalties shrink
    // every 0/1 column by n / (n + lambda) whatever its frequency; on the
    // raw scale the rare tag, backed by few days, is shrunk more.
    const rows: number[][] = []
    const outcomes: number[] = []
    for (let i = 0; i < 200; i += 1) {
      const rare = i % 20 === 0 ? 1 : 0
      const common = i % 2 === 1 ? 1 : 0
      rows.push([rare, common])
      outcomes.push(70 + 5 * rare + 5 * common)
    }
    const standardized = fitRidge(rows, outcomes, {
      lambda: 16,
      computeStandardErrors: false
    })!
    const raw = fitRidge(rows, outcomes, {
      lambda: 16,
      computeStandardErrors: false,
      rawScale: true
    })!
    expect(standardized.coefficients[0]).toBeCloseTo(
      standardized.coefficients[1],
      0
    )
    expect(raw.coefficients[0]).toBeLessThan(raw.coefficients[1] - 1)
    // m = n p (1 - p): 9.5 for the rare tag, 50 for the common one.
    // Approximately, since the two columns are not exactly orthogonal.
    expect(Math.abs(raw.coefficients[0] / 5 - 9.5 / (9.5 + 16))).toBeLessThan(0.1)
    expect(Math.abs(raw.coefficients[1] / 5 - 50 / (50 + 16))).toBeLessThan(0.1)
  })

  it("fits exactly collinear unpenalized controls without failing", () => {
    const { rows, outcomes } = synthetic(13, 120, [5, 2], 70, 2)
    const withTwin = rows.map((row) => [...row, row[1]])
    const fit = fitRidge(withTwin, outcomes, {
      lambda: 4,
      penalized: [true, false, false]
    })
    expect(fit).not.toBeNull()
    expect(fit!.coefficients[1] + fit!.coefficients[2]).toBeCloseTo(2, 0)
    expect(Number.isFinite(fit!.coefficients[0])).toBe(true)
  })

  it("gives a constant column a zero coefficient without NaN", () => {
    const { rows, outcomes } = synthetic(6, 100, [5], 70, 2)
    const withConstant = rows.map((row) => [...row, 1])
    const fit = fitRidge(withConstant, outcomes, { lambda: 1 })
    expect(fit).not.toBeNull()
    expect(fit!.coefficients[1]).toBe(0)
    expect(fit!.standardErrors[1]).toBe(0)
    expect(fit!.coefficients.every((value) => Number.isFinite(value))).toBe(true)
    expect(fit!.intercept).toBeGreaterThan(60)
  })

  it("splits the effect across perfectly collinear columns", () => {
    const { rows, outcomes } = synthetic(7, 200, [6], 70, 2)
    const duplicated = rows.map((row) => [row[0], row[0]])
    const fit = fitRidge(duplicated, outcomes, { lambda: 1 })
    expect(fit).not.toBeNull()
    expect(fit!.coefficients[0]).toBeCloseTo(fit!.coefficients[1], 6)
    expect(fit!.coefficients[0] + fit!.coefficients[1]).toBeGreaterThan(4)
    expect(fit!.coefficients[0] + fit!.coefficients[1]).toBeLessThan(7)
  })

  it("shrinks standard errors as the sample grows", () => {
    const small = synthetic(8, 80, [5], 70, 10)
    const large = synthetic(8, 1200, [5], 70, 10)
    const smallFit = fitRidge(small.rows, small.outcomes, { lambda: 2 })!
    const largeFit = fitRidge(large.rows, large.outcomes, { lambda: 2 })!
    expect(largeFit.standardErrors[0]).toBeLessThan(smallFit.standardErrors[0])
  })

  it("divides the residual variance by ridge residual degrees of freedom (#13)", () => {
    // One standardized column: the smoother eigenvalue is h = n / (n + lambda),
    // so df = h and df2 = h^2, and the residual degrees of freedom are
    // n - 1 - 2h + h^2 (the intercept takes the 1).
    const n = 40
    const lambda = 10
    const { rows, outcomes } = synthetic(7, n, [5], 20, 6)
    const fit = fitRidge(rows, outcomes, { lambda })!
    const x = rows.map((row) => row[0])
    const mean = x.reduce((sum, value) => sum + value, 0) / n
    const scale = Math.sqrt(
      x.reduce((sum, value) => sum + (value - mean) ** 2, 0) / n
    )
    let rss = 0
    for (let i = 0; i < n; i += 1) {
      const residual = outcomes[i] - fit.intercept - fit.coefficients[0] * x[i]
      rss += residual * residual
    }
    const h = n / (n + lambda)
    const sigmaSquared = rss / (n - 1 - 2 * h + h * h)
    const expectedSe = Math.sqrt((sigmaSquared * n) / (n + lambda) ** 2) / scale
    expect(fit.standardErrors[0]).toBeCloseTo(expectedSe, 6)
  })

  it("is calibrated against a known noise variance on the issue's orthogonal design (#13)", () => {
    // 64 rows, 48 orthogonal standardized columns with X'X = 64 I and
    // lambda = 64: every smoother eigenvalue is 0.5, df = 24, df2 = 12. The
    // responses +-8 e_i over all 64 coordinates form a zero-mean ensemble
    // with covariance I, so averaging the reported coefficient variance over
    // it must equal the true variance of the linear estimator exactly.
    const n = 64
    const p = 48
    const lambda = 64
    const rows = Array.from({ length: n }, (_, i) =>
      Array.from({ length: p }, (_, j) => {
        const angle = (2 * Math.PI * (Math.floor(j / 2) + 1) * i) / n
        return Math.SQRT2 * (j % 2 === 0 ? Math.cos(angle) : Math.sin(angle))
      })
    )
    let averageVariance = 0
    let runs = 0
    for (let i = 0; i < n; i += 1) {
      for (const sign of [8, -8]) {
        const outcomes = Array.from({ length: n }, (_, row) => (row === i ? sign : 0))
        const fit = fitRidge(rows, outcomes, { lambda })!
        averageVariance += fit.covariance![0][0]
        runs += 1
      }
    }
    averageVariance /= runs
    // The ensemble's covariance is (64 / 64) I = I; the coefficient's true
    // variance is lambda-shrunk: (1 / (64 + 64))^2 * 64 = 1 / 256.
    expect(averageVariance).toBeCloseTo(1 / 256, 10)
  })

  it("keeps a strong effect above 2 standard errors and pure noise below", () => {
    const strong = synthetic(10, 400, [8], 70, 6)
    const strongFit = fitRidge(strong.rows, strong.outcomes, { lambda: 2 })!
    expect(Math.abs(strongFit.coefficients[0])).toBeGreaterThan(
      2 * strongFit.standardErrors[0]
    )
    const noise = synthetic(11, 400, [0], 70, 6)
    const noiseFit = fitRidge(noise.rows, noise.outcomes, { lambda: 2 })!
    expect(Math.abs(noiseFit.coefficients[0])).toBeLessThan(
      2 * noiseFit.standardErrors[0]
    )
  })

  it("skipping standard errors changes nothing but the errors", () => {
    const { rows, outcomes } = synthetic(20, 300, [5, -3, 2], 70, 6)
    const full = fitRidge(rows, outcomes, { lambda: 4 })!
    const fast = fitRidge(rows, outcomes, {
      lambda: 4,
      computeStandardErrors: false
    })!
    expect(fast.coefficients).toEqual(full.coefficients)
    expect(fast.intercept).toBe(full.intercept)
    expect(fast.standardErrors.every((value) => value === 0)).toBe(true)
    expect(full.standardErrors.some((value) => value > 0)).toBe(true)
    expect(fast.covariance).toBeNull()
    expect(full.covariance).not.toBeNull()
  })

  it("returns a covariance whose diagonal matches the standard errors", () => {
    const { rows, outcomes } = synthetic(21, 300, [5, -3, 2], 70, 6)
    const fit = fitRidge(rows, outcomes, { lambda: 4 })!

    expect(fit.covariance).not.toBeNull()
    for (let j = 0; j < 3; j += 1) {
      expect(Math.sqrt(fit.covariance![j][j])).toBeCloseTo(
        fit.standardErrors[j],
        10
      )
    }
  })

  it("returns an exactly symmetric covariance", () => {
    const { rows, outcomes } = synthetic(22, 300, [5, -3, 2], 70, 6)
    const fit = fitRidge(rows, outcomes, { lambda: 4 })!

    for (let j = 0; j < 3; j += 1) {
      for (let k = 0; k < 3; k += 1) {
        expect(fit.covariance![j][k]).toBe(fit.covariance![k][j])
      }
    }
  })

  it("gives positively correlated columns a negative covariance", () => {
    // Two columns that fire together on most rows: the fit cannot tell which
    // one earned the effect, so raising one estimate lowers the other. The
    // sum of the two is therefore far better determined than either part,
    // which is exactly what the off-diagonal terms are for.
    const rng = createSeededRng(5)
    const rows: number[][] = []
    const outcomes: number[] = []
    for (let i = 0; i < 300; i += 1) {
      const shared = rng() < 0.4 ? 1 : 0
      const drift = rng() < 0.1 ? 1 : 0
      const left = shared
      const right = shared === 1 && drift === 1 ? 0 : shared
      rows.push([left, right])
      outcomes.push(70 + 4 * left + 4 * right + (rng() - 0.5) * 6)
    }
    const fit = fitRidge(rows, outcomes, { lambda: 1 })!

    expect(fit.covariance![0][1]).toBeLessThan(0)
    const sumVariance =
      fit.covariance![0][0] + fit.covariance![1][1] + 2 * fit.covariance![0][1]
    const independentVariance =
      fit.covariance![0][0] + fit.covariance![1][1]
    expect(sumVariance).toBeGreaterThan(0)
    expect(sumVariance).toBeLessThan(independentVariance)
  })

  it("zeroes the covariance of a constant column", () => {
    const rng = createSeededRng(6)
    const rows: number[][] = []
    const outcomes: number[] = []
    for (let i = 0; i < 120; i += 1) {
      const flag = rng() < 0.4 ? 1 : 0
      rows.push([flag, 1])
      outcomes.push(70 + 5 * flag + (rng() - 0.5) * 4)
    }
    const fit = fitRidge(rows, outcomes, { lambda: 1 })!

    expect(fit.covariance![1][1]).toBe(0)
    expect(fit.covariance![0][1]).toBe(0)
    expect(fit.covariance![0][0]).toBeGreaterThan(0)
  })

  it("returns null on empty input", () => {
    expect(fitRidge([], [], { lambda: 1 })).toBeNull()
    expect(fitRidge([[]], [70], { lambda: 1 })).toBeNull()
  })

  it("handles a single row without exploding", () => {
    const fit = fitRidge([[1]], [70], { lambda: 1 })
    expect(fit).not.toBeNull()
    expect(fit!.coefficients[0]).toBe(0)
    expect(fit!.intercept).toBe(70)
  })
})

describe("selectRidgeLambda", () => {
  it("returns the fallback when the sample is too small", () => {
    const { rows, outcomes } = synthetic(12, 30, [5], 70, 4)
    expect(selectRidgeLambda(rows, outcomes)).toBe(16)
  })

  it("prefers light shrinkage for strong clean signal", () => {
    const { rows, outcomes } = synthetic(13, 400, [10, -8], 70, 2)
    const lambda = selectRidgeLambda(rows, outcomes)
    expect(lambda).toBeLessThanOrEqual(4)
  })

  it("prefers heavy shrinkage for pure noise", () => {
    const { rows, outcomes } = synthetic(14, 400, [0, 0, 0, 0], 70, 20)
    const lambda = selectRidgeLambda(rows, outcomes)
    expect(lambda).toBeGreaterThanOrEqual(16)
  })

  it("is deterministic", () => {
    const { rows, outcomes } = synthetic(15, 200, [5, -3], 70, 8)
    expect(selectRidgeLambda(rows, outcomes)).toBe(
      selectRidgeLambda(rows, outcomes)
    )
  })

  it("matches a brute-force per-lambda cross-validation exactly", () => {
    // Reference implementation: refit from scratch for every fold and
    // lambda. The production version prepares each fold once and reuses it
    // across lambdas; both must pick the same candidate.
    const candidates = [1, 4, 16, 64]
    const folds = 5
    const bruteForce = (rows: number[][], outcomes: number[]) => {
      const n = rows.length
      let bestLambda = 16
      let bestError = Number.POSITIVE_INFINITY
      for (const lambda of candidates) {
        let total = 0
        let scored = 0
        for (let fold = 0; fold < folds; fold += 1) {
          const held = rows.map((_, i) => cvFoldOf(i, folds) === fold)
          const fit = fitRidge(
            rows.filter((_, i) => !held[i]),
            outcomes.filter((_, i) => !held[i]),
            { lambda, computeStandardErrors: false }
          )
          if (fit === null) continue
          let squared = 0
          let count = 0
          for (let i = 0; i < n; i += 1) {
            if (!held[i]) continue
            let predicted = fit.intercept
            for (let j = 0; j < rows[i].length; j += 1) {
              predicted += fit.coefficients[j] * rows[i][j]
            }
            squared += (outcomes[i] - predicted) ** 2
            count += 1
          }
          total += squared / count
          scored += 1
        }
        if (scored === 0) continue
        const mean = total / scored
        if (mean <= bestError) {
          bestError = mean
          bestLambda = lambda
        }
      }
      return bestLambda
    }
    for (const seed of [21, 22, 23, 24, 25]) {
      const { rows, outcomes } = synthetic(seed, 250, [6, -4, 0, 2], 70, 10)
      expect(selectRidgeLambda(rows, outcomes, { candidates, folds })).toBe(
        bruteForce(rows, outcomes)
      )
    }
  })

  it("spreads every fold across the history in short blocks", () => {
    const folds = Array.from({ length: 70 }, (_, i) => cvFoldOf(i, 5))
    // Seven-row blocks dealt in turn: rows 0-6 fold 0, 7-13 fold 1, and
    // fold 0 again from row 35.
    expect(folds.slice(0, 15)).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2])
    expect(folds[35]).toBe(0)
    expect(new Set(folds.slice(35))).toEqual(new Set([0, 1, 2, 3, 4]))
  })

  it("always returns a candidate or the fallback", () => {
    const { rows, outcomes } = synthetic(16, 100, [5], 70, 8)
    const lambda = selectRidgeLambda(rows, outcomes, { candidates: [2, 8] })
    expect([2, 8, 16]).toContain(lambda)
  })

  it("rejects a non-finite explicit lag count instead of hanging", () => {
    const { rows, outcomes } = synthetic(3, 80, [4], 70, 5)
    for (const lags of [Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(() =>
        fitRidge(rows, outcomes, { lambda: 4, neweyWestLags: lags })
      ).toThrow(RangeError)
    }
    expect(
      fitRidge(rows, outcomes, { lambda: 4, neweyWestLags: 0 })?.neweyWestLags
    ).toBe(0)
  })

  it("picks the same automatic lag window whatever the row order", () => {
    const n = 120
    const rng = createSeededRng(8)
    let y = 0
    const rows: number[][] = []
    const outcomes: number[] = []
    for (let i = 0; i < n; i += 1) {
      y = 0.8 * y + (rng() - 0.5)
      rows.push([i % 5 === 0 ? 1 : 0])
      outcomes.push(70 + 5 * y)
    }
    const days = rows.map((_, i) => i)
    const order = [...days].sort((a, b) => (a % 2) - (b % 2) || a - b)
    const sorted = fitRidge(rows, outcomes, {
      lambda: 4,
      neweyWestLags: "auto",
      rowDays: days
    })!
    const shuffled = fitRidge(
      order.map((i) => rows[i]),
      order.map((i) => outcomes[i]),
      { lambda: 4, neweyWestLags: "auto", rowDays: order }
    )!
    expect(sorted.neweyWestLags).toBeGreaterThan(0)
    expect(shuffled.neweyWestLags).toBe(sorted.neweyWestLags)
    expect(shuffled.standardErrors[0]).toBeCloseTo(sorted.standardErrors[0], 9)
  })
})
