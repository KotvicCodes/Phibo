import { describe, expect, it } from "vitest"

import { fixedBPValue } from "./fixedB"
import { normalPValueFromZ } from "./stats"

describe("fixedBPValue", () => {
  it("is the normal test without lags", () => {
    for (const z of [0.5, 1.44, 1.96, 3]) {
      expect(fixedBPValue(z, 0)).toBeCloseTo(normalPValueFromZ(z)!, 10)
    }
  })

  it("hits each tabulated level at its simulated critical value", () => {
    // b = 0.2 row of scripts/fixed-b-table.mjs.
    expect(fixedBPValue(2.5347, 0.2)).toBeCloseTo(0.05, 3)
    expect(fixedBPValue(1.7615, 0.2)).toBeCloseTo(0.15, 3)
    expect(fixedBPValue(3.6191, 0.2)).toBeCloseTo(0.01, 3)
  })

  it("matches Kiefer and Vogelsang's 5% critical value curve", () => {
    for (const b of [0.05, 0.1, 0.2]) {
      const cv = 1.96 + 2.9694 * b + 0.416 * b ** 2 - 0.5324 * b ** 3
      const p = fixedBPValue(cv, b) as number
      expect(p).toBeGreaterThan(0.04)
      expect(p).toBeLessThan(0.055)
    }
  })

  it("is monotone in the t-ratio and grows with the window share", () => {
    let previous = 1
    for (let z = 0; z <= 8; z += 0.05) {
      const p = fixedBPValue(z, 0.13) as number
      expect(p).toBeLessThanOrEqual(previous + 1e-12)
      previous = p
    }
    expect(fixedBPValue(2, 0.25)!).toBeGreaterThan(fixedBPValue(2, 0.05)!)
    expect(fixedBPValue(2, 0.05)!).toBeGreaterThan(fixedBPValue(2, 0)!)
  })
})
