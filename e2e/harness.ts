import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { _electron, type ElectronApplication, type Page } from "playwright-core"
import { expect } from "vitest"

export const appFolder = resolve("build/desktop")
export const demoZip = resolve("docs/demo/phibo-synthetic-oura.zip")
export const electronPath = createRequire(import.meta.url)("electron") as string

// Only for containers that forbid Chromium's sandbox. CI runs sandboxed.
export const sandboxArgs =
  process.env.PHIBO_E2E_NO_SANDBOX === "1" ? ["--no-sandbox"] : []

// Every test gets its own empty profile, so no run touches real data.
export async function createProfile() {
  const path = await mkdtemp(join(tmpdir(), "phibo-e2e-"))

  return {
    path,
    remove: () => rm(path, { force: true, maxRetries: 10, recursive: true, retryDelay: 200 })
  }
}

export async function launch(profile: string, extraArgs: string[] = []) {
  const app = await _electron.launch({
    args: [appFolder, `--user-data-dir=${profile}`, ...extraArgs, ...sandboxArgs],
    executablePath: electronPath
  })

  try {
    const page = await app.firstWindow()
    const problems = watchProblems(page)

    page.setDefaultTimeout(15_000)
    await page.getByRole("button", { name: "Import data" }).waitFor()

    return { app, page, problems }
  } catch (error) {
    // The caller never receives this app, so nothing else can close it.
    await app.close()
    throw error
  }
}

export function watchProblems(page: Page) {
  const problems: string[] = []

  page.on("pageerror", (error) => problems.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      problems.push(message.text())
    }
  })

  return problems
}

export async function importDemo(page: Page) {
  await page.getByRole("button", { name: "Import data" }).click()
  await page.locator('input[type="file"]').setInputFiles(demoZip)
  await page.getByText(/^Imported 181 days and \d+ tags from 6 Oura files/).waitFor()
  await page.getByRole("button", { name: "Close", exact: true }).click()
}

export function openView(page: Page, name: string) {
  return page
    .getByRole("navigation", { name: "Dashboard views" })
    .getByRole("button", { name })
    .click()
}

// What is stored, read straight from the database.
export function storedCounts(page: Page) {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((done, fail) => {
      const request = indexedDB.open("phibo_db")
      request.onsuccess = () => done(request.result)
      request.onerror = () => fail(request.error)
    })
    const count = (store: string) =>
      new Promise<number>((done, fail) => {
        const request = database.transaction(store).objectStore(store).count()
        request.onsuccess = () => done(request.result)
        request.onerror = () => fail(request.error)
      })
    const counts = {
      days: await count("dailyMetrics"),
      tags: await count("tagEntries")
    }

    database.close()

    return counts
  })
}

export async function saveDownloadsTo(app: ElectronApplication, path: string) {
  await app.evaluate(({ session }, savePath) => {
    session.defaultSession.on("will-download", (_event, item) => {
      item.setSavePath(savePath)
    })
  }, path)
}

// Hosts and web addresses named in a Chromium network log (--log-net-log), including requests
// the browser engine makes for itself. The log is complete once the app quit.
export async function contactedHosts(logPath: string) {
  const log = await readFile(logPath, "utf8")

  // A missing or cut-off log would name no hosts and pass for silence.
  // Parsing rejects a cut-off one.
  expect((JSON.parse(log) as { events: unknown[] }).events.length).toBeGreaterThan(0)

  return [
    ...new Set(
      [...log.matchAll(/"(?:host|url)":"([^"]+)"/g)]
        .map((match) => match[1])
        .filter((target) => !/^(phibo|blob|data|devtools):/.test(target))
    )
  ]
}

export function runProcess(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env
) {
  return new Promise<{ code: number | null; output: string }>((done) => {
    const child = execFile(file, args, { env, timeout: 15_000 }, (_error, stdout, stderr) =>
      done({ code: child.exitCode, output: stdout + stderr })
    )
  })
}

export async function expectEventually(check: () => Promise<void>) {
  await expect.poll(async () => {
    try {
      await check()
      return "ok"
    } catch (error) {
      return String(error)
    }
  }, { timeout: 15_000 }).toBe("ok")
}
