// Drives Phibo on an emulator: adb for Android itself, and the WebView's
// debugging socket (debug builds only) for the page.
import { execFile } from "node:child_process"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { expect } from "vitest"

export const appId = "com.kotviccodes.phibo"
export const apk = (type: "debug" | "release") =>
  resolve(`android/app/build/outputs/apk/${type}/app-${type}.apk`)

const run = promisify(execFile)
const adbPath = process.env.ANDROID_HOME
  ? join(process.env.ANDROID_HOME, "platform-tools", "adb")
  : "adb"

export async function adb(...args: string[]) {
  const { stdout } = await run(adbPath, args, { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 })

  return stdout
}

export const shell = (command: string) => adb("shell", command)

export const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))

export async function until<T>(
  what: string,
  check: () => Promise<T | false | null | undefined>,
  seen: () => Promise<string> = async () => ""
): Promise<T> {
  const timeout = 30_000
  const end = Date.now() + timeout
  let last: unknown

  while (Date.now() < end) {
    try {
      const value = await check()

      if (value) {
        return value
      }
    } catch (error) {
      last = error
    }

    await wait(300)
  }

  const instead = (await seen().catch(String)).replace(/\s+/g, " ").slice(0, 1500)

  throw new Error(`Timed out waiting for ${what}. ${last ?? ""} ${instead && `Found: ${instead}`}`)
}

// Call before anything else: these tests uninstall Phibo, which would erase
// the tags on a real phone that happens to be plugged in.
export async function requireEmulator() {
  if ((await shell("getprop ro.boot.qemu")).trim() !== "1") {
    throw new Error("These tests erase Phibo's data, so they only run on an emulator.")
  }
}

// Right after its start an emulator is busy for a while and then freezes for
// seconds, which loses taps and repeats keys. Goes on after two minutes anyway,
// so a busy emulator still gets its chance.
export async function waitUntilQuiet() {
  const readTimes = async () => {
    const [user, nice, system, idle, disk, ...rest] = (await shell("head -n 1 /proc/stat"))
      .trim().split(/\s+/).slice(1).map(Number)
    const waiting = idle + disk

    return { waiting, all: waiting + [user, nice, system, ...rest].reduce((sum, time) => sum + time, 0) }
  }
  const start = Date.now()
  let before = await readTimes()

  for (let quiet = 0; quiet < 5 && Date.now() - start < 120_000; ) {
    await wait(2000)
    const now = await readTimes()

    quiet = (now.waiting - before.waiting) / (now.all - before.all) > 0.6 ? quiet + 1 : 0
    before = now
  }

  console.log(`Waited ${Math.round((Date.now() - start) / 1000)} s for the emulator to settle.`)
}

export async function installFresh(type: "debug" | "release") {
  await adb("uninstall", appId).catch(() => "")
  await adb("install", apk(type))
}

export const stopApp = () => shell(`am force-stop ${appId}`)

export async function startApp() {
  await shell(`am start -W -n ${appId}/.MainActivity`)
}

// A connection to the page inside the running app. While the emulator is still
// busy starting, the first one can open and then never answer.
export async function openPage() {
  try {
    return await connectToPage()
  } catch (error) {
    if (!String(error).includes("did not answer")) throw error
    return connectToPage()
  }
}

async function connectToPage() {
  const pid = await until("the app to run", async () =>
    (await shell(`pidof ${appId}`).catch(() => "")).trim()
  )
  const port = (
    await adb("forward", "tcp:0", `localabstract:webview_devtools_remote_${pid}`)
  ).trim()
  const address = await until("the page", async () => {
    const pages = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as {
      type: string
      url: string
      webSocketDebuggerUrl: string
    }[]

    return pages.find((page) => page.type === "page" && page.url.includes("phibo.invalid"))
      ?.webSocketDebuggerUrl
  })
  const socket = new WebSocket(address)
  const waiting = new Map<number, (message: any) => void>()
  let nextId = 1

  await new Promise((done, fail) => {
    socket.onopen = done
    socket.onerror = () => fail(new Error("The page did not accept a connection."))
  })
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  }

  const send = (method: string, params: object) =>
    new Promise<any>((done, fail) => {
      const id = nextId++
      const timer = setTimeout(() => fail(new Error(`${method} did not answer.`)), 15_000)

      waiting.set(id, (message) => {
        clearTimeout(timer)
        done(message)
      })
      socket.send(JSON.stringify({ id, method, params }))
    })

  async function evaluate<T>(expression: string): Promise<T> {
    const { result, error } = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    })

    if (error || result.exceptionDetails) {
      throw new Error(
        error?.message ??
          result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text
      )
    }

    return result.result.value
  }

  const page = {
    evaluate,
    text: () => evaluate<string>("document.body.innerText"),
    waitForText: (text: string) =>
      until(`"${text}" on the page`, async () => (await page.text()).includes(text), page.text),
    click: (name: string) =>
      until(`the "${name}" button`, () =>
        evaluate<boolean>(`(() => {
          const name = ${JSON.stringify(name)}
          const button = [...document.querySelectorAll("button")].find(
            (node) => (node.getAttribute("aria-label") ?? node.textContent).trim() === name)
          if (!button || button.disabled) return false
          button.click()
          return true
        })()`),
        () => page.text()
      ),
    fill: (selector: string, value: string) =>
      evaluate(`(() => {
        const field = document.querySelector(${JSON.stringify(selector)})
        field.value = ${JSON.stringify(value)}
        field.dispatchEvent(new Event("input", { bubbles: true }))
      })()`),
    close: () => socket.close()
  }

  await until("the app's page", async () =>
    /Send and settings|Back to tags|could not be opened/.test(await page.text())
  )

  return page
}

// Android's own screens, such as the file dialogs, as text with positions.
export async function screen() {
  await shell("uiautomator dump /sdcard/phibo-screen.xml")
  const xml = await shell("cat /sdcard/phibo-screen.xml")

  return [...xml.matchAll(/<node [^>]*>/g)].map(([node]) => {
    const read = (name: string) => node.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? ""
    const [left, top, right, bottom] = (read("bounds").match(/\d+/g) ?? []).map(Number)

    return {
      text: read("text") || read("content-desc"),
      enabled: read("enabled") === "true",
      isPage: read("class") === "android.webkit.WebView",
      left,
      top,
      x: Math.round((left + right) / 2),
      y: Math.round((top + bottom) / 2)
    }
  })
}

const screenTexts = async () =>
  (await screen()).map((node) => node.text).filter(Boolean).join(" | ")

// Waits until the target stays in place, because Android's dialogs move their
// content while they open and a tap would then miss.
export async function tapOnScreen(matches: RegExp, justBefore?: () => Promise<unknown>) {
  let before = ""
  const target = await until(
    `${matches} to rest on the screen`,
    async () => {
      const node = (await screen()).find((item) => item.enabled && matches.test(item.text))
      const place = node ? `${node.x},${node.y}` : ""
      const rests = place !== "" && place === before

      before = place
      return rests && node
    },
    screenTexts
  )

  await justBefore?.()
  await shell(`input tap ${target.x} ${target.y}`)
}

// A real tap on a part of the page. Android names buttons on the screen, but
// not text fields, so this works from the element's position.
export async function tapInPage(page: Awaited<ReturnType<typeof openPage>>, selector: string) {
  const frame = await until("the page on the screen", async () =>
    (await screen()).find((node) => node.isPage)
  )
  const { x, y } = await page.evaluate<{ x: number; y: number }>(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)})
    element.scrollIntoView({ block: "center" })
    const box = element.getBoundingClientRect()
    return {
      x: (box.left + box.width / 2) * devicePixelRatio,
      y: (box.top + box.height / 2) * devicePixelRatio
    }
  })()`)

  await shell(`input tap ${Math.round(frame.left + x)} ${Math.round(frame.top + y)}`)
}

export async function expectOnScreen(matches: RegExp) {
  const nodes = await until(`${matches} on the screen`, async () => {
    const found = (await screen()).filter((node) => matches.test(node.text))

    return found.length > 0 && found
  }, screenTexts)

  expect(nodes.length).toBeGreaterThan(0)
}
