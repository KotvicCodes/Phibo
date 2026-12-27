// Builds the phone app's page into build/android/web, which the Gradle
// project in android/ packages into the APK.
// Run with: npm run build:android
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "vite"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

await build({
  configFile: false,
  logLevel: "warn",
  publicDir: false,
  root: join(root, "src", "mobile"),
  build: {
    emptyOutDir: true,
    // The polyfill uses fetch, which the content security policy forbids.
    modulePreload: false,
    outDir: join(root, "build", "android", "web"),
    // Phones without Play updates can keep an old WebView for years.
    target: "chrome87"
  }
})
