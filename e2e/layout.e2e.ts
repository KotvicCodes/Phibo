import type { Page } from "playwright-core"
import { afterAll, beforeAll, expect, it } from "vitest"
import { createProfile, importDemo, launch, openView } from "./harness"

const views = ["Summary", "Insights", "Explore", "Optimal", "Tags", "Settings"]

let profile: Awaited<ReturnType<typeof createProfile>>
let running: Awaited<ReturnType<typeof launch>>

beforeAll(async () => {
  profile = await createProfile()
  running = await launch(profile.path)
  await importDemo(running.page)
  await running.page
    .getByText("Demo: Evening walk")
    .first()
    .waitFor({ state: "attached" })
})

afterAll(async () => {
  await running?.app.close()
  await profile?.remove()
})

// What a person would notice: a page that scrolls sideways, panels on top of
// each other, text that is cut off, or a field too small to read.
function findLayoutProblems(page: Page) {
  return page.evaluate(() => {
    const nodes = [...document.querySelectorAll<HTMLElement>("main *")].filter(
      (node) => node.getClientRects().length > 0
    )
    const name = (node: Element) => `${node.tagName}.${node.getAttribute("class")}`
    const problems: string[] = []
    const sideways = document.documentElement.scrollWidth - window.innerWidth

    if (sideways > 0) problems.push(`page scrolls ${sideways} px sideways`)

    for (const node of nodes) {
      const style = getComputedStyle(node)
      const cut =
        (node.tagName === "BUTTON" ||
          (style.textOverflow === "ellipsis" && style.overflowX === "hidden")) &&
        node.scrollWidth > node.clientWidth + 1

      if (cut) problems.push(`${name(node)} cuts "${node.textContent}"`)
      if (
        node instanceof HTMLInputElement &&
        node.type === "text" &&
        node.offsetWidth < 120
      ) {
        problems.push(`${name(node)} is only ${node.offsetWidth} px wide`)
      }
    }

    const panels = nodes.filter((node) => /(^|-)(panel|card)\b/.test(node.className))

    for (const [index, first] of panels.entries()) {
      for (const second of panels.slice(index + 1)) {
        if (first.contains(second) || second.contains(first)) continue

        const a = first.getBoundingClientRect()
        const b = second.getBoundingClientRect()
        const wide = Math.min(a.right, b.right) - Math.max(a.left, b.left)
        const high = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)

        if (wide > 1 && high > 1) {
          problems.push(`${name(first)} and ${name(second)} overlap`)
        }
      }
    }

    return [...new Set(problems)]
  })
}

// 480 is the narrowest desktop window; 390 is a browser window beside
// another one.
it.each([390, 480, 700, 1280])("fits every view in a window %i px wide", async (width) => {
  const { page } = running
  const problems: Record<string, string[]> = {}

  await page.setViewportSize({ width, height: 844 })

  for (const view of views) {
    await openView(page, view)
    await page.locator(".dashboard-view-tabs .active", { hasText: view }).waitFor()
    await page.waitForTimeout(300)
    problems[view] = await findLayoutProblems(page)
  }

  expect(problems).toEqual(Object.fromEntries(views.map((view) => [view, []])))
})

it("brings the detail of a chosen insight on screen in a narrow window", async () => {
  const { page } = running

  await page.setViewportSize({ width: 480, height: 844 })
  await openView(page, "Insights")
  await page.getByRole("button", { name: /Demo: Late meal/ }).click()
  await page
    .getByRole("heading", { level: 2, name: "Demo: Late meal" })
    .waitFor()
  await expect
    .poll(
      () =>
        page.locator(".trend-panel").evaluate((panel) => {
          const { top } = panel.getBoundingClientRect()

          return top >= -1 && top < window.innerHeight / 2
        }),
      { timeout: 15_000 }
    )
    .toBe(true)
})

it("follows the system's dark mode", async () => {
  const { page } = running
  const textColor = () =>
    page.evaluate(() => getComputedStyle(document.body).color)

  await page.emulateMedia({ colorScheme: "light" })
  expect(await textColor()).toBe("rgb(23, 32, 27)")
  await page.emulateMedia({ colorScheme: "dark" })
  expect(await textColor()).toBe("rgb(232, 235, 228)")
})

it("keeps the chosen view's tab in sight in a narrow window", async () => {
  const { page } = running

  await page.setViewportSize({ width: 390, height: 800 })
  for (const view of ["Settings", "Insights", "Tags"]) {
    // A click from the page itself, because Playwright would scroll first.
    const hidden = await page.evaluate(async (name) => {
      const bar = document.querySelector(".dashboard-view-tabs")!

      ;[...bar.querySelectorAll("button")].find((tab) => tab.textContent === name)!.click()
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      const [outer, tab] = [bar, bar.querySelector(".active")!].map((node) => node.getBoundingClientRect())

      return Math.max(outer.left - tab.left, tab.right - outer.right)
    }, view)

    expect(hidden, view).toBeLessThanOrEqual(1)
  }
})
