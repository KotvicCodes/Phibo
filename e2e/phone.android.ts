import "fake-indexeddb/auto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, expect, it } from "vitest"
import { db } from "../src/lib/db"
import { importPhoneFile } from "../src/lib/tags/phoneImport"
import {
  adb, appId, expectOnScreen, installFresh, openPage, requireEmulator, shell, startApp, stopApp, waitUntilQuiet,
  tapInPage, tapOnScreen, until, wait
} from "./device"

// In order: each test continues with the phone as the one before left it.
let page: Awaited<ReturnType<typeof openPage>>
let sdk = 0
let code = ""
const day = () => page.evaluate<string>(`(() => {
  const now = new Date()
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-")
})()`)

async function reopen() {
  page?.close()
  await stopApp()
  await startApp()
  page = await openPage()
}

const downloads = "/storage/emulated/0/Download"

// Updates the list Android's file picker shows, as copying by cable does. A
// file removed without this can stay in that list.
const updatePicker = (name: string) =>
  shell(`content call --uri content://media --method scan_file --arg "${downloads}/${name}"`)

const resumed = async () =>
  (await shell("dumpsys activity activities")).split("\n")
    .some((line) => /ResumedActivity/.test(line) && line.includes(appId))

beforeAll(async () => {
  await requireEmulator()
  sdk = Number(await shell("getprop ro.build.version.sdk"))
  // The connection drops while adb restarts as root, sometimes too early.
  await until("root access", async () => {
    await adb("root")
    await adb("wait-for-device")
    return (await shell("id -u")).trim() === "0"
  })
  await waitUntilQuiet()
  // Room for the whole run, so a failure can be traced afterwards.
  await adb("logcat", "-G", "16M")
  await shell(`rm -f ${downloads}/*.phibo`)
  await installFresh("debug")
  await startApp()
  page = await openPage()
})

afterAll(() => page?.close())

it("adds a tag with real taps and typing, clear of the system bars and keyboard", async () => {
  await tapOnScreen(/^Add Alcohol$/)
  await until("the tag", () =>
    page.evaluate(`!!document.querySelector('[aria-label="Remove Alcohol"]')`)
  )
  await tapInPage(page, '[aria-label="Find or add a tag"]')
  // Typing before the field has the focus would go nowhere.
  await until("the field to take the focus", () =>
    page.evaluate(`document.activeElement.getAttribute("aria-label") === "Find or add a tag"`)
  )
  // A stalled emulator repeats a key or drops one, so wrong text is typed again.
  await until("the typed text", async () => {
    await page.evaluate(`document.activeElement.value = ""`)
    await shell("input text coldplunge")
    await wait(500)
    return page.evaluate(`document.activeElement.value === "coldplunge"`)
  }, () => page.evaluate(`document.activeElement.value`))
  await until("the keyboard", async () =>
    (await shell("dumpsys input_method")).includes("mInputShown=true")
  )
  // The focused field stays above the keyboard.
  const { bottom, height } = await page.evaluate<{ bottom: number; height: number }>(
    `(() => ({ bottom: document.activeElement.getBoundingClientRect().bottom, height: innerHeight }))()`
  )
  expect(bottom).toBeLessThanOrEqual(height)
  // Asks the keyboard not to learn from tags and notes.
  const keyboard = await shell("dumpsys input_method")
  const options = [...keyboard.matchAll(/imeOptions=0x([0-9a-f]+)/g)]
  expect(options.some(([, value]) => (parseInt(value, 16) & 0x1000000) !== 0)).toBe(true)
  // And not to correct the name: "coldplunge" became "Cold plunge".
  const types = [...keyboard.matchAll(/inputType=0x([0-9a-f]+)/g)]
    .map(([, value]) => parseInt(value, 16))
    // Text fields of a page, not those of other apps in the same list.
    .filter((type) => (type & 0xff0) === 0xa0)
  expect(types.length).toBeGreaterThan(0)
  expect(types.filter((type) => (type & 0x8000) !== 0)).toEqual([])
  await shell("input keyevent ENTER")
  await until("the new tag", () =>
    page.evaluate(`!!document.querySelector('[aria-label="Remove Coldplunge"]')`)
  )
  await shell("input keyevent BACK")
  expect(await resumed()).toBe(true)
})

it("keeps tags and a just typed note when Android stops the app", async () => {
  await page.fill("textarea", "private words")
  await shell("input keyevent HOME")
  await wait(1000)
  await reopen()

  expect(await page.evaluate("document.querySelector('textarea').value")).toBe("private words")
  expect(await page.text()).toContain("Coldplunge")
})

it("stores nothing readable on the phone", async () => {
  const files = await shell(`find /data/data/${appId} -type f`)

  expect(files).toContain("files/tags.bin")
  const search = (word: string) =>
    shell(`grep -rlia ${word} /data/data/${appId} /data/user_de/0/${appId} || true`)
  // Proves the search itself works: this word is in the reminder settings.
  await page.evaluate("phiboAndroid.setReminder(-1)")
  await until("the control word", async () => (await search("minutes")).includes(appId))
  expect((await search("coldplunge")).trim()).toBe("")
  expect((await search('"private words"')).trim()).toBe("")
})

it("cannot reach the network", async () => {
  const requests: string[] = []
  const server = createServer((request, response) => {
    requests.push(request.url ?? "")
    response.end("ok")
  }).listen(0, "0.0.0.0")
  await new Promise((done) => server.once("listening", done))
  const { port } = server.address() as AddressInfo
  const target = `http://10.0.2.2:${port}`

  try {
    // The emulator itself can reach the server, so silence below means blocked.
    await shell(`printf 'GET /control HTTP/1.0\\r\\n\\r\\n' | nc -w 3 10.0.2.2 ${port} || true`)
    await until("the control request", async () => requests.includes("/control"))

    await page.evaluate(`(async () => {
      await fetch("${target}/fetch").catch(() => {})
      const image = new Image(); image.src = "${target}/image"
      const frame = document.createElement("iframe"); frame.src = "${target}/frame"; document.body.append(frame)
      navigator.sendBeacon?.("${target}/beacon")
      try { new WebSocket("ws://10.0.2.2:${port}/socket") } catch {}
      window.open("${target}/window")
      location.href = "${target}/navigate"
    })()`)
    await wait(3000)
    expect(requests).toEqual(["/control"])
    expect(await page.evaluate("location.host")).toBe("phibo.invalid")
    expect(await page.text()).toContain("Coldplunge")
    expect(await resumed()).toBe(true)
  } finally {
    server.close()
  }

  // The page's own policy, apart from Android's: even its own file is refused.
  expect(await page.evaluate(`fetch("/index.html").then(() => "loaded", () => "blocked")`)).toBe("blocked")
  expect(
    await page.evaluate(`(() => {
      const script = document.createElement("script")
      script.textContent = "window.injected = true"
      document.body.append(script)
      return window.injected === true
    })()`)
  ).toBe(false)

  // Android's own rule holds even if every rule in the app failed.
  const details = await shell(`dumpsys package ${appId}`)
  expect(details).toMatch(/flags=\[[^\]]*HAS_CODE/)
  expect(details).not.toMatch(/flags=\[[^\]]*ALLOW_BACKUP/)
  const requested = details.match(/requested permissions:[\s\S]*?install permissions:/)?.[0]
  expect(requested).toContain("RECEIVE_BOOT_COMPLETED")
  expect(requested).not.toContain("android.permission.INTERNET")
})

it("saves an encrypted file that the computer imports", async () => {
  await reopen()
  const today = await day()
  await page.click("Send and settings")
  code = await page.evaluate("document.querySelector('output').textContent")
  await page.click("Save file")
  await tapOnScreen(/^save$/i)
  await page.waitForText("Open it on your computer")

  const [path] = (await shell("ls /sdcard/Download/phibo-phone-*")).trim().split("\n")
  const content = await shell(`cat ${path}`)
  expect(content).not.toMatch(/coldplunge|private/i)
  expect(await importPhoneFile({ text: async () => content }, code)).toMatchObject({ added: 2 })
  expect(
    (await db.tagEntries.toArray()).map((row) => [row.date, row.tag, row.comment]).sort()
  ).toEqual([
    [today, "alcohol", "private words"],
    [today, "coldplunge", "private words"]
  ])
  // Nothing of the file stays behind in the app.
  expect(await shell(`ls /data/data/${appId}/cache`)).not.toContain("transfer.phibo")
})

it("returns from settings with the back button", async () => {
  await shell("input keyevent BACK")
  await page.waitForText("Send and settings")
  expect(await resumed()).toBe(true)
})

it("replaces an older file, but leaves one alone that it cannot read", async () => {
  const stored = "/data/media/0/Download/older.phibo"
  const replaceOlder = async () => {
    await page.click("Save file")
    await tapOnScreen(/^older\.phibo$/)
    await tapOnScreen(/^save$/i)
    await tapOnScreen(/^ok$/i)
  }

  await shell(`echo older backup > ${downloads}/older.phibo`)
  await updatePicker("older.phibo")
  await page.click("Send and settings")
  const mode = (await shell(`stat -c %a ${stored}`)).trim()
  await shell(`chmod 000 ${stored}`)
  await replaceOlder()
  await page.waitForText("The file was not saved")
  expect(await shell(`cat ${stored}`)).toBe("older backup\n")

  await shell(`chmod ${mode} ${stored}`)
  await replaceOlder()
  await page.waitForText("Open it on your computer")
  const content = await shell(`cat ${stored}`)
  expect(await importPhoneFile({ text: async () => content }, code)).toMatchObject({ added: 0 })

  await shell(`rm ${downloads}/older.phibo`)
  await updatePicker("older.phibo")
  await page.click("Back to tags")
  await page.waitForText("Send and settings")
})

it("still reports a saved file when Android closes the app behind the dialog", async () => {
  await page.click("Send and settings")
  await page.click("Save file")
  await expectOnScreen(/^save$/i)
  page.close()
  await shell(`kill -9 $(pidof ${appId})`)
  await tapOnScreen(/^save$/i)
  page = await openPage()
  await page.waitForText("Open it on your computer")
  const files = (await shell("ls /sdcard/Download/ | grep phibo-phone")).trim().split("\n")
  expect(files).toHaveLength(2)
  const second = files.find((name) => name.includes("(")) ?? ""
  const content = await shell(`cat "${downloads}/${second}"`)
  expect(await importPhoneFile({ text: async () => content }, code)).toMatchObject({ added: 0 })
  await shell(`rm "${downloads}/${second}"`)
  await updatePicker(second)
  // Nobody has touched the restarted page, and both ways back still work.
  await shell("input keyevent BACK")
  await page.waitForText("Send and settings")
  await page.click("Send and settings")
  await page.click("Back to tags")
  await page.waitForText("Send and settings")
  expect(await resumed()).toBe(true)
})

it("recovers when the page's process ends", async () => {
  page.close()
  await shell("kill -9 $(ps -A -o PID,NAME | grep -i webview | grep -i sandboxed | awk '{print $1}')")
  await wait(1000)
  page = await openPage()
  expect(await page.text()).toContain("Coldplunge")
  expect(await resumed()).toBe(true)
})

it("says so when a tag cannot be stored, and shows only what is", async () => {
  const folder = `/data/data/${appId}/files`
  await shell(`chmod 500 ${folder}`)

  try {
    await page.click("Add Stress")
    await page.waitForText("Could not save that change")
    expect(await page.evaluate(`!!document.querySelector('[aria-label="Remove Stress"]')`)).toBe(false)
  } finally {
    await shell(`chmod 700 ${folder}`)
  }
  await page.click("Add Stress")
  await until("the tag", () =>
    page.evaluate(`!!document.querySelector('[aria-label="Remove Stress"]')`)
  )
  await page.click("Remove Stress")
})

it("reports a cancelled save without losing anything", async () => {
  await page.click("Send and settings")
  await page.click("Save file")
  await expectOnScreen(/^save$/i)
  await until("the dialog to close", async () => {
    await shell("input keyevent BACK")
    await wait(700)
    return resumed()
  })
  await until("the button to work again", () =>
    page.evaluate(`[...document.querySelectorAll("button")].some((b) => b.textContent === "Save file" && !b.disabled)`)
  )
})

it("says so when the chosen file is gone", async () => {
  await shell(`cp ${downloads}/phibo-phone-*.phibo ${downloads}/lost.phibo`)
  await updatePicker("lost.phibo")
  await page.fill('[aria-label="Code of the file"]', code)
  await page.click("Choose file")
  // Removed behind Android's back while the picker shows it. Android may drop
  // it from the list by itself if it goes any earlier.
  await tapOnScreen(/^lost\.phibo$/, () => shell("rm /data/media/0/Download/lost.phibo"))
  await page.waitForText("Could not read that file")
  await updatePicker("lost.phibo")
})

// The phone's own file, and one that was copied to it.
it.each([
  ["saved", /^phibo-phone-[\d-]+\.phibo$/],
  ["copied", /^copied\.phibo$/]
])("restores a %s file on an empty phone, every time", async (_, name) => {
  await shell(`cp ${downloads}/phibo-phone-*.phibo ${downloads}/copied.phibo`)
  await updatePicker("copied.phibo")

  for (let round = 0; round < 3; round += 1) {
    page.close()
    // Clearing a running app also ends its task up to a second later, which
    // can hit the app that was just started again.
    await stopApp()
    await shell(`pm clear ${appId}`)
    await startApp()
    page = await openPage()
    expect(await page.text()).toContain("No tags yet.")
    await page.click("Send and settings")
    await page.fill('[aria-label="Code of the file"]', code)
    await page.click("Choose file")
    await tapOnScreen(name)
    await page.waitForText("Restored the tags")
  }
  await reopen()
  expect(await page.text()).toContain("Coldplunge")
}, 180_000)

it("keeps typed text when the phone rotates", async () => {
  await page.fill('[aria-label="Find or add a tag"]', "half typed")
  await shell("settings put system accelerometer_rotation 0")
  await shell("settings put system user_rotation 1")
  await until("landscape", () => page.evaluate("innerWidth > innerHeight"))
  expect(await page.evaluate(`document.querySelector('[aria-label="Find or add a tag"]').value`)).toBe("half typed")
  await shell("settings put system user_rotation 0")
  await until("portrait", () => page.evaluate("innerWidth < innerHeight"))
})

it("follows the phone between light and dark without losing typed text", async () => {
  // One pixel of the status bar's background and one of the page.
  const pixels = async () => {
    await shell("screencap /data/local/tmp/screen.raw")
    const read = async (offset: number) =>
      (await shell(`od -An -tu1 -j ${offset} -N 4 /data/local/tmp/screen.raw`)).trim().split(/\s+/).map(Number)
    const [low, high] = await read(0)
    const width = low + 256 * high
    const at = (x: number, y: number) => read(16 + (y * width + x) * 4)

    return [await at(4, 20), await at(4, 600)].map((pixel) => pixel.slice(0, 3).join())
  }
  const field = '[aria-label="Find or add a tag"]'

  await page.fill(field, "half typed")
  for (const [night, color] of [["yes", "18,22,19"], ["no", "235,231,220"], ["yes", "18,22,19"]]) {
    await shell(`cmd uimode night ${night}`)
    await until(`the page with night ${night}`, () =>
      page.evaluate(`matchMedia("(prefers-color-scheme: dark)").matches === ${night === "yes"}`)
    )
    await until(`the colors with night ${night}`, async () =>
      (await pixels()).every((pixel) => pixel === color), async () => (await pixels()).join(" | ")
    )
    expect(await page.evaluate(`document.querySelector('${field}').value`)).toBe("half typed")
  }

  // Also right from the start.
  await reopen()
  expect(await page.evaluate(`matchMedia("(prefers-color-scheme: dark)").matches`)).toBe(true)
  await until("the dark colors after a start", async () =>
    (await pixels()).every((pixel) => pixel === "18,22,19"), async () => (await pixels()).join(" | ")
  )
  await shell("cmd uimode night no")
})

it("reminds daily, also after a restart, without naming any tag", async () => {
  // Only pending alarms. The dump also lists past and cancelled ones.
  const alarm = async () =>
    (await shell("dumpsys alarm")).split("\n").some((line) =>
      /^\s*RTC_WAKEUP #\d+: Alarm\{/.test(line) && line.includes(appId)
    )
  await page.click("Send and settings")
  await page.evaluate(`document.querySelector('input[type="checkbox"]').click()`)

  if (sdk >= 33) {
    await tapOnScreen(/^Allow$/)
  }
  await until("the alarm", alarm)
  await until("the time field", () =>
    page.evaluate(`document.querySelector('input[type="time"]')?.value === "21:00"`)
  )

  // Stopping an app drops its alarms, as a restart does.
  page.close()
  await stopApp()
  await until("the alarm to be gone", async () => !(await alarm()))
  await shell(
    `am broadcast --include-stopped-packages -a android.intent.action.BOOT_COMPLETED -n ${appId}/.ReminderReceiver`
  )
  await until("the alarm after a restart", alarm)
  expect(await shell("dumpsys notification --noredact")).not.toContain("Anything to tag today?")
  await shell(`am broadcast -n ${appId}/.ReminderReceiver`)
  const notifications = await until("the notification", async () => {
    const text = await shell("dumpsys notification --noredact")
    return text.includes("Anything to tag today?") && text
  })
  expect(notifications).not.toMatch(/coldplunge/i)
  await until("the next alarm", alarm)
  await stopApp()
  await until("the alarm to be gone again", async () => !(await alarm()))
  await startApp()
  await until("the alarm after opening the app", alarm)
  page = await openPage()
})

it("keeps a reminder that was changed right before the app ended", async () => {
  for (const time of ["20:15", "20:30", "21:00"]) {
    await page.click("Send and settings")
    const pid = (await shell(`pidof ${appId}`)).trim()
    await page.evaluate(`new Promise((done) => {
      const field = document.querySelector('input[type="time"]')
      addEventListener("phibo-reminder", done, { once: true })
      field.value = "${time}"
      field.dispatchEvent(new Event("change", { bubbles: true }))
    }).then(() => true)`)
    await shell(`kill -9 ${pid}`)
    page.close()
    // Android may not have noticed the end yet and would then open nothing.
    await stopApp()
    await startApp()
    page = await openPage()
    await page.click("Send and settings")
    expect(await page.evaluate(`document.querySelector('input[type="time"]').value`)).toBe(time)
    await page.click("Back to tags")
  }
})

// Android 13 and later ask for permission instead, which the test above grants.
it("refuses a reminder that Android would never show", async () => {
  if (sdk >= 33) return

  const toggleNotifications = async () => {
    await shell(
      `am start -W -a android.settings.APP_NOTIFICATION_SETTINGS --es android.provider.extra.APP_PACKAGE ${appId}`
    )
    await tapOnScreen(/^All Phibo notifications$/)
    await wait(500)
    await startApp()
  }

  await page.click("Send and settings")
  await toggleNotifications()
  await page.evaluate("phiboAndroid.setReminder(20 * 60)")
  await page.waitForText("Notifications are blocked")
  expect(await page.evaluate("phiboAndroid.getReminder()")).toBe(21 * 60)

  await toggleNotifications()
  await page.evaluate("phiboAndroid.setReminder(20 * 60)")
  await until("the new time", () => page.evaluate("phiboAndroid.getReminder() === 20 * 60"))
  await page.click("Back to tags")
})

it("never replaces stored tags it cannot read", async () => {
  page.close()
  await stopApp()
  const path = `/data/data/${appId}/files/tags.bin`
  const good = (await shell(`md5sum ${path}`)).split(" ")[0]
  await shell(`cp -p ${path} /data/local/tmp/tags.bin`)
  await shell(`printf 'damaged content that is long enough' > ${path}`)
  const damaged = (await shell(`md5sum ${path}`)).split(" ")[0]
  await startApp()
  page = await openPage()
  await page.waitForText("Your tags could not be opened")
  await shell("input keyevent HOME")
  await wait(1000)
  expect((await shell(`md5sum ${path}`)).split(" ")[0]).toBe(damaged)

  await stopApp()
  await shell(`cat /data/local/tmp/tags.bin > ${path}`)
  expect((await shell(`md5sum ${path}`)).split(" ")[0]).toBe(good)
  await reopen()
  expect(await page.text()).toContain("Coldplunge")
})

it("deletes everything on request", async () => {
  await page.click("Send and settings")
  await page.click("Delete all tags")
  await page.click("Delete everything now")
  await page.waitForText("were deleted from this phone")
  const next = await page.evaluate("document.querySelector('output').textContent")
  expect(next).not.toBe(code)
  await reopen()
  expect(await page.text()).toContain("No tags yet.")
})

it("runs as a release build that cannot be debugged", async () => {
  page.close()
  await installFresh("release")
  // The page of a release build is closed to inspection on a normal phone.
  // Rooted emulators open it for every app, so this checks the flag that
  // decides it elsewhere.
  expect(await shell(`dumpsys package ${appId}`)).not.toMatch(/flags=\[[^\]]*DEBUGGABLE/)
  await expect(shell(`run-as ${appId} ls`)).rejects.toThrow()

  await startApp()
  page = await openPage()
  await page.click("Add Alcohol")
  await until("the tag", () =>
    page.evaluate(`!!document.querySelector('[aria-label="Remove Alcohol"]')`)
  )
  await reopen()
  expect(await page.evaluate(`!!document.querySelector('[aria-label="Remove Alcohol"]')`)).toBe(true)
})
