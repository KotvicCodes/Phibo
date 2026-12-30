import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import {
  contactedHosts,
  createProfile,
  expectEventually,
  importDemo,
  launch,
  openView,
  saveDownloadsTo,
  storedCounts
} from "./harness"

let profile: Awaited<ReturnType<typeof createProfile>>
let running: Awaited<ReturnType<typeof launch>> | null = null

async function start() {
  running = await launch(profile.path)

  return running
}

async function stop() {
  await running?.app.close()
  running = null
}

beforeEach(async () => {
  profile = await createProfile()
})

afterEach(async () => {
  await stop()
  await profile.remove()
})

it("imports an export, analyzes it, and keeps it across restarts", async () => {
  const first = await start()

  await importDemo(first.page)
  await first.page.getByText("Demo: Evening walk").first().waitFor()

  for (const view of ["Explore", "Optimal", "Tags", "Settings", "Insights"]) {
    await openView(first.page, view)
    await expect.poll(() => first.page.locator("main").innerText()).toMatch(/\S{3}/)
  }

  await openView(first.page, "Explore")
  await first.page.getByRole("button", { name: "Demo: Late meal" }).click()

  for (const chart of ["scatter", "timeline"]) {
    await first.page.getByRole("button", { name: chart, exact: true }).click()
    await first.page.locator("svg").first().waitFor()
  }

  const counts = await storedCounts(first.page)

  expect(counts.days).toBe(181)
  expect(counts.tags).toBeGreaterThan(0)
  expect(first.problems).toEqual([])
  // Closed right after the last change, so settings must be flushed on quit.
  await openView(first.page, "Tags")
  await stop()

  const second = await start()

  expect(await storedCounts(second.page)).toEqual(counts)
  await second.page.locator(".dashboard-view-tabs .active", { hasText: "Tags" }).waitFor()
  expect(second.problems).toEqual([])
})

it("contacts no server, not even for the browser engine's own needs", async () => {
  const log = join(profile.path, "net.json")

  running = await launch(profile.path, [`--log-net-log=${log}`])
  await importDemo(running.page)
  // Long enough for downloads that the engine starts shortly after launch.
  await running.page.waitForTimeout(3000)
  await stop()

  expect(await contactedHosts(log)).toEqual([])
})

it("saves a tag backup, deletes everything, and restores the tags", async () => {
  const { app, page, problems } = await start()
  const backupPath = join(profile.path, "backup.json")

  await importDemo(page)
  const before = await storedCounts(page)

  await saveDownloadsTo(app, backupPath)
  await openView(page, "Settings")
  await page.getByRole("button", { name: /export/i }).first().click()
  await expectEventually(async () => {
    const backup = JSON.parse(await readFile(backupPath, "utf8"))
    expect(backup.schema).toBe("phibo-tag-backup")
    expect(backup.tagEntries).toHaveLength(before.tags)
  })

  await page.getByRole("button", { name: "Delete local data" }).click()
  await page.getByRole("button", { name: "Confirm delete" }).click()
  await page.getByText("All imported Oura data was deleted").waitFor()
  expect(await storedCounts(page)).toEqual({ days: 0, tags: 0 })
  expect(await page.getByText("Oura key").count()).toBe(0)

  await page.locator('input[type="file"]').setInputFiles(backupPath)
  await page.getByText(`Restored ${before.tags} tags`).waitFor()
  expect(await storedCounts(page)).toEqual({ days: 0, tags: before.tags })
  expect(problems).toEqual([])
})
