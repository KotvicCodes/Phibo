// Runs against a packaged app: PHIBO_PACKAGED_APP is the path to its
// executable. Playwright cannot attach to its main process, because the
// package switches off Node debugging, so this drives the page only.
import { spawn, type ChildProcess } from "node:child_process"
import { stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { chromium } from "playwright-core"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  contactedHosts,
  createProfile,
  importDemo,
  runProcess,
  sandboxArgs,
  storedCounts,
  watchProblems
} from "./harness"

const executable = process.env.PHIBO_PACKAGED_APP ?? ""
let profile: Awaited<ReturnType<typeof createProfile>>

beforeEach(async () => {
  profile = await createProfile()
})

// A failed test can leave its app running, which would hold on to the profile.
afterEach(async () => {
  await Promise.all([...runningApps].map(stopApp))
  await profile.remove()
})

const runningApps = new Set<ChildProcess>()

async function stopApp(child: ChildProcess) {
  const exited = new Promise<void>((done) => child.once("exit", () => done()))

  child.kill("SIGKILL")
  await exited
}

async function launchPackaged(extraArgs: string[] = []) {
  const child = spawn(
    executable,
    [`--user-data-dir=${profile.path}`, "--remote-debugging-port=0", ...extraArgs, ...sandboxArgs],
    { stdio: ["ignore", "ignore", "pipe"] }
  )

  runningApps.add(child)
  child.once("exit", () => runningApps.delete(child))

  const endpoint = await readEndpoint(child)
  const browser = await chromium.connectOverCDP(endpoint)
  const context = browser.contexts()[0]
  const page = context.pages()[0] ?? (await context.waitForEvent("page"))
  const problems = watchProblems(page)

  await page.getByRole("button", { name: "Import data" }).waitFor()

  return {
    page,
    problems,
    // Closing the window quits the app the way a user would. macOS keeps an
    // app running without windows, so it is asked to quit instead.
    async close() {
      const exited = new Promise<void>((done) => child.once("exit", () => done()))

      if (process.platform === "darwin") {
        child.kill("SIGTERM")
      } else {
        await page.close().catch(() => {})
      }

      await exited
    }
  }
}

function readEndpoint(child: ChildProcess) {
  return new Promise<string>((done, fail) => {
    let output = ""

    child.stderr!.on("data", (chunk) => {
      output += chunk
      const match = /DevTools listening on (ws:\S+)/.exec(output)

      if (match) {
        done(match[1])
      }
    })
    child.once("exit", (code) => fail(new Error(`Exited with ${code}: ${output}`)))
  })
}

describe.skipIf(!executable)("packaged app", () => {
  it("imports data and keeps it across restarts", async () => {
    const log = join(profile.path, "net.json")
    const first = await launchPackaged([`--log-net-log=${log}`])

    await importDemo(first.page)
    await first.page.getByText("Demo: Evening walk").first().waitFor()
    const counts = await storedCounts(first.page)

    expect(counts.days).toBe(181)
    expect(await first.page.evaluate(() => navigator.storage.persisted())).toBe(true)
    expect(first.problems).toEqual([])
    await first.close()
    expect(await contactedHosts(log)).toEqual([])

    const second = await launchPackaged()

    expect(await storedCounts(second.page)).toEqual(counts)
    await second.close()
  })

  it("contains only the app's own files", async () => {
    // The bundle is about 0.2 MB. A packaging mistake that pulls in the
    // extension's build dependencies makes it hundreds of times larger.
    const folder = dirname(executable)
    const resources =
      process.platform === "darwin"
        ? join(folder, "..", "Resources")
        : join(folder, "resources")

    expect((await stat(join(resources, "app.asar"))).size).toBeLessThan(2_000_000)
  })

  it("cannot be turned into a script runner", async () => {
    const script = join(profile.path, "script.js")
    const args = [`--user-data-dir=${profile.path}`, ...sandboxArgs]

    await writeFile(script, "console.log('phibo-ran-a-script')")
    const running = await launchPackaged()

    // Node leaves switches after a script's path to the script, so the same
    // arguments work whether or not the app can act as Node. The open copy holds the profile, so these exit by themselves unless
    // the script runs.
    for (const result of [
      await runProcess(executable, [script, ...args], {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1"
      }),
      await runProcess(executable, ["--inspect-brk=0", ...args])
    ]) {
      expect(result.output).not.toContain("phibo-ran-a-script")
      expect(result.output).not.toContain("Debugger listening")
    }

    await running.close()
  })
})
