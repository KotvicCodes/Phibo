import { defineConfig } from "vitest/config"

// End-to-end tests that drive the built desktop app. Kept out of `npm test`
// because they need a build and a display.
export default defineConfig({
  test: {
    fileParallelism: true,
    hookTimeout: 60_000,
    include: ["e2e/**/*.e2e.ts"],
    maxWorkers: 2,
    testTimeout: 60_000
  }
})
