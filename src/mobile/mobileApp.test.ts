// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { decryptPhoneTags, encryptPhoneTags } from "../lib/tags/phoneTransfer"
import { mountComponent, type Mounted } from "../ui/component"
import type { PhiboBridge } from "./bridge"
import { createMobileApp, type MobileAppProps } from "./mobileApp"
import { addTag, createPhoneState, readPhoneState, setNote } from "./phoneState"

let mounted: Mounted<MobileAppProps> | undefined
let disk = ""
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
const text = () => document.body.textContent
const saved = () => readPhoneState(disk)

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 0, 10, 23, 50), toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
  disk = ""
  location.hash = ""
  bridge = {
    load: vi.fn(() => disk),
    save: vi.fn((state: string) => { disk = state; return true }),
    erase: vi.fn(() => { disk = ""; return true }),
    saveFile: vi.fn(),
    getReminder: vi.fn(() => -1),
    setReminder: vi.fn(),
    getVersion: () => "1.2.3"
  }
})
afterEach(() => {
  mounted?.destroy()
  mounted = undefined
  vi.useRealTimers()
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

  it("moves on to the new day after midnight, but not away from a past day", async () => {
    start()
    vi.setSystemTime(new Date(2026, 0, 11, 8))
    await vi.advanceTimersByTimeAsync(30_000)
    await click("Add Stress")
    expect(saved().tags[0].date).toBe("2026-01-11")

    await click("Earlier week")
    vi.setSystemTime(new Date(2026, 0, 12, 8))
    await vi.advanceTimersByTimeAsync(30_000)
    await click("Add Stress")
    expect(saved().tags[1].date).toBe("2026-01-04")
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
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    document.dispatchEvent(new Event("visibilitychange"))

    expect(saved().notes).toHaveLength(1)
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
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    document.dispatchEvent(new Event("visibilitychange"))

    expect(text()).toContain("Your tags could not be opened")
    expect(bridge.save).not.toHaveBeenCalled()
  })

  it("asks twice before deleting", async () => {
    start()
    await click("Add Alcohol")
    await openSettings()
    await click("Delete all tags")
    expect(bridge.erase).not.toHaveBeenCalled()
    await click("Tap again to delete")
    expect(saved().tags).toEqual([])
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

    window.dispatchEvent(new CustomEvent("phibo-file", { detail: "saved" }))
    await Promise.resolve()
    expect(text()).toContain("Open it on your computer")
  })

  it("restores a file, and explains a wrong code", async () => {
    const old = setNote(addTag(createPhoneState(), "2026-01-09", "sauna"), "2026-01-09", "nice")
    const content = await encryptPhoneTags(old, old.code)
    const choose = async (code: string) => {
      await type('[aria-label="Code of the file"]', code)
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      Object.defineProperty(input, "files", { configurable: true, value: [{ text: async () => content }] })
      input.dispatchEvent(new Event("change", { bubbles: true }))
    }

    start()
    await openSettings()
    await choose("2222-2222-2222-2222")
    await vi.waitFor(() => expect(text()).toContain("The code does not match"))
    await choose(old.code)
    await vi.waitFor(() => expect(text()).toContain("Restored the tags"))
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
