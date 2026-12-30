// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { decryptPhoneTags, encryptPhoneTags } from "../lib/tags/phoneTransfer"
import { mountComponent, type Mounted } from "../ui/component"
import type { PhiboBridge } from "./bridge"
import { createMobileApp, type MobileAppProps } from "./mobileApp"
import { addTag, createPhoneState, readPhoneState, setNote } from "./phoneState"

let mounted: Mounted<MobileAppProps> | undefined
let disk = ""
let fileResult = ""
let openedFile = ""
let bridge: PhiboBridge

const click = async (name: string) => {
  const target = [...document.querySelectorAll<HTMLElement>("button")].find(
    (node) => (node.getAttribute("aria-label") ?? node.textContent)?.trim() === name
  )
  if (!target) throw new Error(`No button "${name}"`)
  target.click()
  await Promise.resolve()
}
const type = async (selector: string, value: string) => {
  const field = document.querySelector<HTMLInputElement>(selector)!
  field.value = value
  field.dispatchEvent(new Event("input", { bubbles: true }))
  await Promise.resolve()
}
const start = () => {
  const host = document.createElement("div")
  document.body.replaceChildren(host)
  mounted = mountComponent(host, createMobileApp, { bridge })
}
const openSettings = async () => {
  location.hash = "#settings"
  window.dispatchEvent(new Event("hashchange"))
  await Promise.resolve()
}
const hide = () => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
  document.dispatchEvent(new Event("visibilitychange"))
}
const finishFile = async (result: string) => {
  fileResult = result
  window.dispatchEvent(new CustomEvent("phibo-file"))
  await Promise.resolve()
}
const text = () => document.body.textContent
const saved = () => readPhoneState(disk)

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 0, 10, 23, 50), toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
  disk = ""
  fileResult = ""
  location.hash = ""
  bridge = {
    load: vi.fn(() => disk),
    save: vi.fn((state: string) => { disk = state; return true }),
    erase: vi.fn(() => { disk = ""; return true }),
    saveFile: vi.fn(),
    openFile: vi.fn(),
    takeOpenedFile: vi.fn(() => openedFile),
    takeFileResult: vi.fn(() => { const result = fileResult; fileResult = ""; return result }),
    getReminder: vi.fn(() => -1),
    setReminder: vi.fn(),
    getVersion: () => "1.2.3"
  }
})
afterEach(() => {
  mounted?.destroy()
  mounted = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("tagging", () => {
  it("adds, creates and removes tags on the chosen day", async () => {
    start()
    await click("Add Alcohol")
    await type('[aria-label="Find or add a tag"]', "Cold Plunge")
    await click('Add "Cold plunge"')

    expect(saved().tags.map(({ date, tag }) => [date, tag])).toEqual([
      ["2026-01-10", "alcohol"], ["2026-01-10", "cold plunge"]
    ])
    await click("Remove Alcohol")
    expect(saved().tags.map((row) => row.tag)).toEqual(["cold plunge"])
    expect(saved().removed).toHaveLength(1)
  })

  it("does not leave a past day when a new one starts", async () => {
    start()
    await click("Earlier week")
    vi.setSystemTime(new Date(2026, 0, 11, 8))
    await vi.advanceTimersByTimeAsync(30_000)
    document.dispatchEvent(new Event("visibilitychange"))
    await Promise.resolve()
    await click("Add Stress")
    expect(saved().tags[0].date).toBe("2026-01-03")
  })

  it("does not switch days under someone who is using the app at midnight", async () => {
    start()
    await type("textarea", "went to bed")
    vi.setSystemTime(new Date(2026, 0, 11, 0, 1))
    await vi.advanceTimersByTimeAsync(30_000)
    await type("textarea", "went to bed late")
    await click("Add Stress")
    hide()

    expect(saved().tags[0].date).toBe("2026-01-10")
    expect(saved().notes).toMatchObject([{ date: "2026-01-10", note: "went to bed late" }])
    expect(document.querySelector("h1")!.textContent).not.toContain("Today")

    vi.mocked(Object.getOwnPropertyDescriptor(document, "visibilityState")!.get!).mockReturnValue("visible")
    document.dispatchEvent(new Event("visibilitychange"))
    await Promise.resolve()
    expect(document.querySelector("h1")!.textContent).toContain("Today")
  })

  it("notices the new day as soon as the app is opened again", async () => {
    start()
    vi.setSystemTime(new Date(2026, 0, 11, 8))
    document.dispatchEvent(new Event("visibilitychange"))
    await Promise.resolve()
    await click("Add Stress")
    expect(saved().tags[0].date).toBe("2026-01-11")
  })

  it.each(["_", "tag_"])("offers nothing to add for %j", async (typed) => {
    start()
    await type('[aria-label="Find or add a tag"]', typed)
    document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    await Promise.resolve()
    expect(document.querySelector('[aria-label="Tags to add"]')!.textContent).toBe("")
    expect(saved().tags).toEqual([])
  })

  it("keeps the note within reach of long tag lists, and finds every tag", async () => {
    let state = createPhoneState()
    for (let n = 0; n < 300; n += 1) state = addTag(state, "2026-01-01", `custom ${n}`)
    disk = JSON.stringify(state)
    start()
    const chips = () => document.querySelectorAll('[aria-label="Tags to add"] .mobile-chip').length
    expect(chips()).toBe(24)
    await type('[aria-label="Find or add a tag"]', "custom 299")
    expect(text()).toContain("Custom 299")
    await type('[aria-label="Find or add a tag"]', "")
    await click("Show all 320 tags")
    expect(chips()).toBe(320)
  })

  it("does not show a tag that could not be saved", async () => {
    start()
    vi.mocked(bridge.save).mockReturnValue(false)
    await click("Add Alcohol")

    expect(text()).toContain("No tags yet.")
    expect(text()).toContain("Could not save that change")
  })
})

describe("notes", () => {
  it("saves while typing pauses", async () => {
    start()
    await type("textarea", "felt ill")
    await vi.advanceTimersByTimeAsync(800)

    expect(saved().notes).toMatchObject([{ date: "2026-01-10", note: "felt ill" }])
    expect(text()).toContain("Add a tag too.")
  })

  it("keeps the space typed before a pause", async () => {
    start()
    await type("textarea", "felt ")
    await vi.advanceTimersByTimeAsync(800)

    expect(saved().notes).toMatchObject([{ note: "felt" }])
    expect(document.querySelector("textarea")!.value).toBe("felt ")
  })

  it("stays with its day when another day is opened right away", async () => {
    start()
    await type("textarea", "felt ill")
    await click("Earlier week")

    expect(saved().notes).toMatchObject([{ date: "2026-01-10", note: "felt ill" }])
    expect(document.querySelector("textarea")!.value).toBe("")
  })

  it("is saved when the app goes to the background", async () => {
    start()
    await type("textarea", "felt ill")
    hide()

    expect(saved().notes).toHaveLength(1)
  })
})

describe("a note that cannot be stored", () => {
  const failOnce = async () => {
    start()
    await click("Add Alcohol")
    vi.mocked(bridge.save).mockReturnValue(false)
    await type("textarea", "important")
  }
  const recover = () =>
    vi.mocked(bridge.save).mockImplementation((state) => { disk = state; return true })

  it("keeps its day open and is stored as soon as that works", async () => {
    await failOnce()
    await click("Earlier week")
    expect(document.querySelector("textarea")!.value).toBe("important")
    expect(document.querySelector("h1")!.textContent).toContain("Today")
    expect(text()).toContain("Could not save that change")

    recover()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(saved().notes).toMatchObject([{ date: "2026-01-10", note: "important" }])
    expect(text()).not.toContain("Could not save that change")
  })

  it("is not left out of a file in silence", async () => {
    await failOnce()
    await openSettings()
    await click("Save file")
    expect(text()).toContain("Could not save that change")
    vi.useRealTimers()
    await new Promise((done) => setTimeout(done, 300))
    expect(bridge.saveFile).not.toHaveBeenCalled()
  })
})

describe("stored tags", () => {
  it("keeps a new code from the first start on", () => {
    start()
    const { code } = saved()
    mounted!.destroy()
    start()
    expect(saved().code).toBe(code)
  })

  it.each(["damaged", "throws"])("never writes over tags it could not read (%s)", async (kind) => {
    disk = "damaged"
    if (kind === "throws") vi.mocked(bridge.load).mockImplementation(() => { throw new Error("Java") })
    start()
    hide()

    expect(text()).toContain("Your tags could not be opened")
    expect(bridge.save).not.toHaveBeenCalled()
  })

  const armErase = async () => {
    start()
    await click("Add Alcohol")
    await openSettings()
    await click("Delete all tags")
  }
  const place = () =>
    [...document.querySelectorAll("section")].at(-1)!.querySelector("button")!

  it("deletes after a separate confirmation", async () => {
    await armErase()
    expect(bridge.erase).not.toHaveBeenCalled()
    await click("Delete everything now")
    expect(saved().tags).toEqual([])
  })

  it("survives a double tap on the same place", async () => {
    await armErase()
    expect(place().textContent).toBe("Keep my tags")
    place().click()
    await Promise.resolve()
    expect(bridge.erase).not.toHaveBeenCalled()
    expect(place().textContent).toBe("Delete all tags")
  })

  it.each([
    ["ten seconds", async () => { await vi.advanceTimersByTimeAsync(10_000) }],
    ["leaving Settings", async () => { location.hash = ""; await openSettings() }],
    ["leaving the app", async () => { hide(); await Promise.resolve() }]
  ])("forgets the first tap after %s", async (_name, leave) => {
    await armErase()
    await leave()
    expect(text()).not.toContain("Delete everything now")
  })

  it("keeps showing the tags when deleting them failed", async () => {
    await armErase()
    vi.mocked(bridge.erase).mockReturnValue(false)
    await click("Delete everything now")
    expect(text()).toContain("Could not delete the tags")
    expect(saved().tags).toHaveLength(1)
  })
})

describe("files", () => {
  it("saves a file that opens with the shown code and includes the unsaved note", async () => {
    start()
    await click("Add Alcohol")
    await type("textarea", "late change")
    await openSettings()
    await click("Save file")
    await vi.waitFor(() => expect(bridge.saveFile).toHaveBeenCalled())

    const [name, content] = vi.mocked(bridge.saveFile).mock.calls[0]
    const code = document.querySelector("output")!.textContent!
    expect(name).toBe("phibo-phone-2026-01-10.phibo")
    expect(await decryptPhoneTags(content, code)).toMatchObject({
      tags: [{ tag: "alcohol" }], notes: [{ note: "late change" }]
    })

    await finishFile("saved")
    expect(text()).toContain("Open it on your computer")
  })

  it("can save a note that has no tag yet", async () => {
    start()
    await type("textarea", "only a note")
    await openSettings()
    await click("Save file")
    await vi.waitFor(() => expect(bridge.saveFile).toHaveBeenCalled())
  })

  it("says when a file was not saved, and lets the user try again", async () => {
    start()
    await click("Add Alcohol")
    await openSettings()
    await click("Save file")
    await vi.waitFor(() => expect(bridge.saveFile).toHaveBeenCalled())
    await finishFile("failed")
    expect(text()).toContain("The file was not saved")
    await click("Save file")
    await vi.waitFor(() => expect(bridge.saveFile).toHaveBeenCalledTimes(2))
  })

  it.each([
    ["saved", "Open it on your computer"],
    ["failed", "The file was not saved"],
    ["unreadable", "Could not read that file"],
    ["opened", "Enter the code and choose it again"]
  ])("still reports %j when Android restarted the app meanwhile", (result, message) => {
    fileResult = result
    start()
    expect(text()).toContain(message)
  })

  it("restores a file, and explains a wrong code", async () => {
    const old = setNote(addTag(createPhoneState(), "2026-01-09", "sauna"), "2026-01-09", "nice")
    const content = await encryptPhoneTags(old, old.code)
    const choose = async (code: string) => {
      await type('[aria-label="Code of the file"]', code)
      await click("Choose file")
      openedFile = content
      await finishFile("opened")
    }

    start()
    await openSettings()
    await choose("2222-2222-2222-2222")
    await vi.waitFor(() => expect(text()).toContain("The code does not match"))
    await choose(old.code)
    await vi.waitFor(() => expect(text()).toContain("Restored the tags"))
    expect(saved()).toEqual({ ...old })
  })

  it("finishes a restore with the code it started with, before anything can be deleted", async () => {
    const old = addTag(createPhoneState(), "2026-01-09", "sauna")
    openedFile = await encryptPhoneTags(old, old.code)

    start()
    await openSettings()
    await type('[aria-label="Code of the file"]', old.code)
    await click("Delete all tags")
    await click("Choose file")
    await finishFile("opened")
    await type('[aria-label="Code of the file"]', "2222-2222-2222-2222")
    await click("Delete everything now")
    await vi.waitFor(() => expect(text()).toContain("Restored the tags"))

    expect(bridge.erase).not.toHaveBeenCalled()
    expect(saved()).toEqual({ ...old })
  })
})

it("shows when notifications are blocked", async () => {
  start()
  await openSettings()
  document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
  expect(bridge.setReminder).toHaveBeenCalledWith(21 * 60)
  window.dispatchEvent(new CustomEvent("phibo-reminder", { detail: "denied" }))
  await Promise.resolve()

  expect(text()).toContain("Notifications are blocked")
  expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false)
})

it("keeps showing the stored reminder time until a new one is accepted", async () => {
  vi.mocked(bridge.getReminder).mockReturnValue(21 * 60)
  start()
  await openSettings()
  const time = document.querySelector<HTMLInputElement>('input[type="time"]')!
  time.value = "08:30"
  time.dispatchEvent(new Event("change", { bubbles: true }))
  expect(bridge.setReminder).toHaveBeenCalledWith(8 * 60 + 30)
  window.dispatchEvent(new CustomEvent("phibo-reminder", { detail: "denied" }))
  await Promise.resolve()
  expect(time.value).toBe("21:00")

  vi.mocked(bridge.getReminder).mockReturnValue(8 * 60 + 30)
  window.dispatchEvent(new CustomEvent("phibo-reminder", { detail: "changed" }))
  await Promise.resolve()
  expect(time.value).toBe("08:30")
})

it("leaves Settings after a restart opened it, when there is no step to go back to", async () => {
  vi.spyOn(history, "back").mockImplementation(() => {})
  fileResult = "saved"
  start()
  expect(text()).toContain("Open it on your computer")
  await click("Back to tags")
  await vi.waitFor(() => expect(text()).toContain("Send and settings"))
})
