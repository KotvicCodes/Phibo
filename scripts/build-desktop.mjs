// Builds the desktop app into build/desktop, a self-contained app folder
// that Electron can run and electron-builder can package.
// Run with: npm run build:desktop
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "vite"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const outDir = join(root, "build", "desktop")
const { version, description } = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8")
)
const shared = { configFile: false, logLevel: "warn", publicDir: false }

await build({
  ...shared,
  root: join(root, "src", "desktop"),
  build: {
    emptyOutDir: true,
    // The polyfill uses fetch, which the content security policy forbids.
    modulePreload: false,
    outDir: join(outDir, "renderer"),
    target: "esnext"
  }
})

await build({
  ...shared,
  root,
  build: {
    emptyOutDir: false,
    outDir,
    rollupOptions: { external: ["electron"], output: { entryFileNames: "main.js" } },
    ssr: join(root, "src", "desktop", "main.ts"),
    target: "esnext"
  }
})

writeFileSync(
  join(outDir, "package.json"),
  `${JSON.stringify(
    {
      name: "phibo",
      productName: "Phibo",
      version,
      description,
      // Linux packages must name a homepage and a maintainer address.
      homepage: "https://github.com/KotvicCodes/Phibo",
      author: "KotvicCodes <KotvicCodes@users.noreply.github.com>",
      type: "module",
      main: "main.js"
    },
    null,
    2
  )}\n`
)
