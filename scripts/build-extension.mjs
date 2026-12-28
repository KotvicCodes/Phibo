// Builds the Chrome extension from src/ with Vite.
// npm run build: production build in build/chrome-mv3-prod
// npm run dev:   readable build in build/chrome-mv3-dev, rebuilt on changes
//
// Chrome derives the ID of an unpacked extension from its folder, and the
// ID owns the local database, so renaming these folders would hide the
// user's existing data.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { build } from "vite"

const root = join(import.meta.dirname, "..")
const packagePath = join(root, "package.json")
const iconSizes = [16, 32, 48, 64, 128]
const iconSource = (size) => join(root, "assets", "icons", `icon${size}.png`)

export const extensionDir = join(root, "build", "chrome-mv3-prod")
const devExtensionDir = join(root, "build", "chrome-mv3-dev")

/** The manifest comes from package.json, including its "manifest" field. */
function createManifest(dev) {
  const { displayName, version, description, manifest } = JSON.parse(
    readFileSync(packagePath, "utf8")
  )
  const icons = Object.fromEntries(
    iconSizes.map((size) => [size, `icons/icon${size}.png`])
  )

  return {
    manifest_version: 3,
    name: dev ? `DEV | ${displayName}` : displayName,
    version,
    description,
    icons,
    action: { default_icon: icons, default_popup: "popup/index.html" },
    ...manifest
  }
}

/** Adds the manifest and icons, which no page imports, to the output. */
function extensionFiles(dev) {
  return {
    name: "phibo-extension-files",
    buildStart() {
      this.addWatchFile(packagePath)
      iconSizes.forEach((size) => this.addWatchFile(iconSource(size)))
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "manifest.json",
        source: `${JSON.stringify(createManifest(dev), null, 2)}\n`
      })

      for (const size of iconSizes) {
        this.emitFile({
          type: "asset",
          fileName: `icons/icon${size}.png`,
          source: readFileSync(iconSource(size))
        })
      }
    }
  }
}

/**
 * Tests pass their own outDir so they never touch a loaded extension.
 * @param {{ dev?: boolean, watch?: boolean, outDir?: string }} [options]
 */
export function buildExtension({ dev = false, watch = false, outDir } = {}) {
  return build({
    configFile: false,
    publicDir: false,
    root: join(root, "src"),
    mode: dev ? "development" : "production",
    logLevel: outDir ? "warn" : "info",
    plugins: [extensionFiles(dev)],
    build: {
      outDir: outDir ?? (dev ? devExtensionDir : extensionDir),
      emptyOutDir: true,
      minify: !dev,
      sourcemap: dev,
      watch: watch ? {} : null,
      // Every supported browser preloads modules without the polyfill.
      modulePreload: { polyfill: false },
      rolldownOptions: {
        input: {
          popup: join(root, "src", "popup", "index.html"),
          dashboard: join(root, "src", "tabs", "dashboard.html")
        },
        // Files are read from disk, so names need no cache-busting hash.
        output: {
          entryFileNames: "assets/[name].js",
          chunkFileNames: "assets/shared.js",
          assetFileNames: "assets/[name][extname]"
        }
      }
    }
  })
}

if (import.meta.main) {
  const dev = process.argv.includes("--dev")
  await buildExtension({ dev, watch: dev })
}
