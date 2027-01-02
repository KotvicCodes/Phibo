import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const themePath = join("src", "theme.css")
const [lightCss, darkCss] = readFileSync(themePath, "utf8").split("@media")
const files = readdirSync("src", { recursive: true, encoding: "utf8" })
  .map((file) => join("src", file))
  .filter((file) => /\.(css|ts)$/.test(file) && !file.includes(".test."))
// In code only quoted colors count, since comments name issues like #104.
const colorPattern = /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\(/gi
const quotedColorPattern = /["'`](?:#[0-9a-f]{3,8}\b|(?:rgb|hsl)a?\()/gi

type Rgb = [number, number, number]

function readColors(css: string) {
  return new Map(
    [...css.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value])
  )
}

const themes = { light: readColors(lightCss), dark: readColors(darkCss) }

// A see-through color is read as it looks on the given background.
function toRgb(value: string, behind: Rgb = [0, 0, 0]): Rgb {
  if (value.startsWith("#")) {
    const hex = value.length === 4 ? value.replace(/[^#]/g, "$&$&") : value

    return [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) as Rgb
  }

  const [red, green, blue, alpha = 1] = value.match(/[\d.]+/g)!.map(Number)

  return [red, green, blue].map(
    (channel, index) => channel * alpha + behind[index] * (1 - alpha)
  ) as Rgb
}

function luminance(color: Rgb) {
  const [red, green, blue] = color.map((channel) => {
    const part = channel / 255

    return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4
  })

  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

// The WCAG contrast ratio, from 1 (the same color) to 21.
function contrast(first: Rgb, second: Rgb) {
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a)

  return (light + 0.05) / (dark + 0.05)
}

describe("theme", () => {
  it("is the only file that names colors", () => {
    const named = files
      // The desktop window needs a color before the page has loaded.
      .filter((file) => file !== themePath && file !== join("src", "desktop", "main.ts"))
      .flatMap((file) =>
        [
          ...readFileSync(file, "utf8").matchAll(
            file.endsWith(".css") ? colorPattern : quotedColorPattern
          )
        ].map(
          ([color]) => `${file}: ${color}`
        )
      )

    expect(named).toEqual([])
  })

  it("defines every color in both sets", () => {
    const used = new Set(
      files.flatMap((file) =>
        [...readFileSync(file, "utf8").matchAll(/var\(--([\w-]+)\)/g)].map(([, name]) => name)
      )
    )

    expect([...themes.dark.keys()]).toEqual([...themes.light.keys()])
    expect([...used].filter((name) => !themes.light.has(name))).toEqual([])
    expect([...themes.light.keys()].filter((name) => !used.has(name))).toEqual([])
  })

  it("opens the desktop window in the color of the page", () => {
    const main = readFileSync("src/desktop/main.ts", "utf8")

    expect(main).toContain(
      `shouldUseDarkColors ? "${themes.dark.get("page")}" : "${themes.light.get("page")}"`
    )
  })

  it.each([["values", "light"], ["values-night", "dark"]] as const)(
    "gives Android's %s the colors of the page",
    (folder, name) => {
      const xml = readFileSync(`android/app/src/main/res/${folder}/colors.xml`, "utf8").toLowerCase()

      expect(xml).toContain(`name="background">${themes[name].get("page")}<`)
      expect(xml).toContain(`name="accent">${themes[name].get("strong")}<`)
    }
  )

  it("reads every way to write a color", () => {
    for (const color of ["#123", "#112233", "rgb(17, 34, 51)", "rgba(17, 34, 51, 1)"]) {
      expect(toRgb(color)).toEqual([17, 34, 51])
    }
  })

  // 4.5 is the WCAG AA limit for text of this size.
  it.each(["light", "dark"] as const)("keeps %s text readable", (name) => {
    const colors = themes[name]
    const page = toRgb(colors.get("page")!)
    const surface = toRgb(colors.get("surface")!)
    const on = (background: string) => toRgb(colors.get(background)!, surface)
    const unreadable: string[] = []
    const check = (text: string, background: string, behind: Rgb) => {
      const ratio = contrast(toRgb(colors.get(text)!), behind)

      // Written so that a color the parser cannot read fails too.
      if (!(ratio >= 4.5)) unreadable.push(`${text} on ${background}: ${ratio.toFixed(2)}`)
    }

    for (const text of ["text", "text-muted", "accent", "good-text", "bad", "danger"]) {
      check(text, "page", page)
      for (const background of ["surface", "chip", "raised", "surface-hover", "accent-soft"]) {
        check(text, background, on(background))
      }
    }

    for (const badge of ["badge-good", "badge-caution", "badge-neutral", "tint"]) {
      check("text-muted", badge, on(badge))
    }

    check("text-muted", "page-end", toRgb(colors.get("page-end")!))
    check("on-strong", "strong", on("strong"))
    check("on-strong", "strong-hover", on("strong-hover"))
    check("on-strong", "good-text", on("good-text"))
    check("on-strong", "danger", on("danger"))
    check("on-accent", "accent", on("accent"))

    expect(unreadable).toEqual([])
  })
})
