// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildExtension } from "./build-extension.mjs"

const { version, manifest: declared } = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")
)

describe.each([{ dev: false }, { dev: true }])("extension build (dev: $dev)", ({ dev }) => {
  let outDir
  const read = (path) => readFileSync(join(outDir, path), "utf8")

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), "phibo-build-"))
    await buildExtension({ dev, outDir })
  })

  afterAll(() => rmSync(outDir, { recursive: true, force: true }))

  it("asks Chrome for nothing beyond what package.json declares", () => {
    const manifest = JSON.parse(read("manifest.json"))

    expect(manifest.version).toBe(version)
    // An extra key here could widen what web pages or the extension can do,
    // such as web_accessible_resources or a relaxed content policy.
    expect(Object.keys(manifest).sort()).toEqual(
      [
        "action",
        "description",
        "icons",
        "manifest_version",
        "name",
        "version",
        ...Object.keys(declared)
      ].sort()
    )
    expect(manifest).toMatchObject(declared)
  })

  it("contains every file the manifest and pages refer to", () => {
    const files = readdirSync(outDir, { recursive: true }).map((path) =>
      path.replaceAll("\\", "/")
    )
    const { action, icons } = JSON.parse(read("manifest.json"))

    // The popup opens tabs/dashboard.html by this exact path.
    const pages = [action.default_popup, "tabs/dashboard.html"]
    expect(files).toEqual(
      expect.arrayContaining([
        ...pages,
        ...Object.values(icons),
        ...Object.values(action.default_icon)
      ])
    )

    for (const page of pages) {
      const links = [...read(page).matchAll(/(?:src|href)="([^"]+)"/g)].map((match) =>
        match[1].replace(/^\//, "")
      )

      expect(links.some((link) => link.endsWith(".js"))).toBe(true)
      expect(links.some((link) => link.endsWith(".css"))).toBe(true)
      expect(files).toEqual(expect.arrayContaining(links))
    }
  })
})
