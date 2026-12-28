// Zips the production build into build/chrome-mv3-prod.zip.
// Run with: npm run build && npm run package
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { extensionDir } from "./build-extension.mjs"
import { createZip } from "./zipWriter.mjs"

if (!existsSync(join(extensionDir, "manifest.json"))) {
  console.error("No production build found. Run npm run build first.")
  process.exit(1)
}

const entries = readdirSync(extensionDir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name))
  .sort()
  .map((path) => ({
    name: relative(extensionDir, path).split(sep).join("/"),
    data: readFileSync(path)
  }))

const zip = createZip(entries)
writeFileSync(`${extensionDir}.zip`, zip)
console.log(`Packaged ${entries.length} files (${Math.ceil(zip.length / 1024)} kB).`)
