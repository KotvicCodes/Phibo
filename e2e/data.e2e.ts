import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import {
  createTransferCode,
  encryptPhoneTags,
  newPhoneTagId
} from "../src/lib/tags/phoneTransfer"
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
  // A new user starts on the Summary, which answers from the demo's tags.
  await first.page.getByRole("heading", { name: "Fewer nights with Demo: Late meal" }).waitFor()

  for (const view of ["Summary", "Explore", "Optimal", "Tags", "Settings", "Insights"]) {
    await openView(first.page, view)
    await expect.poll(() => first.page.locator("main").innerText()).toMatch(/\S{3}/)
  }

  await openView(first.page, "Summary")
  await first.page.getByText("An ordinary week.").waitFor()
  for (let week = 0; week < 5; week += 1) {
    await first.page.getByRole("button", { name: "Earlier week" }).click()
  }
  await first.page.getByText("Maybe different, or just chance: shorter sleep").waitFor()
  await first.page.getByRole("button", { name: "Test it: No Demo: Late meal" }).click()
  await first.page.getByRole("button", { name: "Start tonight" }).click()
  await first.page.getByText("Tonight, night 1 of 28").waitFor()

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
  await openView(second.page, "Summary")
  await second.page.getByText("Tonight, night 1 of 28").waitFor()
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

  await page.getByLabel("Restore tags").setInputFiles(backupPath)
  await page.getByText(`Restored ${before.tags} tags`).waitFor()
  expect(await storedCounts(page)).toEqual({ days: 0, tags: before.tags })
  expect(problems).toEqual([])
})

it("imports tags from the phone app", async () => {
  const { page, problems } = await start()
  const code = createTransferCode()
  const path = join(profile.path, "phone.phibo")
  const createdAt = "2026-01-02T08:00:00.000Z"

  await writeFile(
    path,
    await encryptPhoneTags(
      {
        tags: [{ id: newPhoneTagId(), date: "2026-01-02", tag: "cold plunge", createdAt }],
        removed: [],
        notes: [{ date: "2026-01-02", note: "felt great", updatedAt: createdAt }]
      },
      code
    )
  )
  await openView(page, "Settings")
  await page.getByLabel("Code from the phone app").fill(code)
  await page.getByLabel("Phone file").setInputFiles(path)
  await page.getByText("Added 1 tags").waitFor()
  expect(await storedCounts(page)).toEqual({ days: 0, tags: 1 })
  expect(problems).toEqual([])
})
