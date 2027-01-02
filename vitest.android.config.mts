import { defineConfig } from "vitest/config"

// Tests that drive the built APK on an emulator. Kept out of `npm test`
// because they need one running, and they erase Phibo's data on it.
export default defineConfig({
  test: {
    // The first hook waits for a busy emulator.
    hookTimeout: 300_000,
    include: ["e2e/**/*.android.ts"],
    testTimeout: 90_000
  }
})
