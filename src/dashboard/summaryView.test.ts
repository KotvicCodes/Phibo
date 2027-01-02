// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { toHabitTag, type Habit, type HabitKey } from "../lib/analysis/habits"
import type { SleepFinding, SleepSummary } from "../lib/analysis/sleepSummary"
import { mountComponent } from "../ui/component"
import { summaryHiddenSettingKey } from "./storedSettings"
import { describeFinding, describeNoDifference, describeShortly, formatClock } from "./summaryText"

let summary: SleepSummary

vi.mock("../lib/analysis/sleepSummary", async (original) => ({
  ...(await original<typeof import("../lib/analysis/sleepSummary")>()),
  peekSleepSummary: () => summary
}))

const { createSummaryView } = await import("./summaryView")

function finding(tag: string, patch: Partial<SleepFinding> = {}): SleepFinding {
  return {
    tag, habit: null, effect: -5.2, low: -8.4, high: -2.1, confidence: "high",
    nightsWith: 30, nights: 120, possibleGain: 1, ...patch
  }
}

const habit = (key: HabitKey, threshold: number | null): Habit => ({
  key, threshold, dates: new Set(), knownDates: new Set()
})

function setup() {
  const host = document.createElement("div")

  document.body.append(host)
  const view = mountComponent(host, createSummaryView, {
    nights: [], tagEntries: [], storedMetrics: [], evening: "2026-01-10"
  })
  const titles = () => [...host.querySelectorAll("h3")].map((node) => node.textContent)
  const click = async (name: string) => {
    const button = [...host.querySelectorAll("button")].find(
      (node) => (node.getAttribute("aria-label") ?? node.textContent) === name
    )!

    button.click()
    await Promise.resolve()
  }

  return { host, titles, click, view }
}

beforeEach(() => {
  summary = {
    findings: ["late meal", "coffee", "alcohol", "nap"].map((tag) => finding(tag)),
    noDifference: [finding("meditation", { low: -1.2, high: 2.3, confidence: "low" })],
    unclear: [finding("travel", { nightsWith: 7, confidence: "low" })],
    nights: 120, nightsNeeded: 60, habitNights: 0, inseparable: [], habitsHoldTags: true
  }
})

afterEach(() => {
  localStorage.clear()
  document.body.replaceChildren()
})

describe("summary page", () => {
  it("shows three findings and where the others went", () => {
    const { host, titles, view } = setup()

    expect(titles()).toEqual([
      "Fewer nights with Late meal", "Fewer nights with Coffee", "Fewer nights with Alcohol"
    ])
    const lists = [...host.querySelectorAll(".summary-others")].map((node) => node.textContent)
    expect(lists[0]).toContain("The points are for such nights in a row.")
    expect(lists[0]).toContain("Nap about 5 points lower, well supported")
    expect(lists[1]).toContain("Meditation at most 3 points either way")
    expect(lists[2]).toContain("Travel 7 of 120 nights")
    view.destroy()
  })

  it("starts an experiment from a finding, and then points to the running one", async () => {
    const { host, click, view } = setup()

    await click("Test it: No Coffee")
    expect(host.querySelector("input")!.value).toBe("No Coffee")
    expect(document.activeElement).toBe(host.querySelector("input"))
    await click("Start tonight")
    expect(host.textContent).toContain("Tonight, night 1 of 28")
    await click("Test it: No Alcohol")
    expect(document.activeElement).toBe(host.querySelector(".experiment"))
    view.destroy()
  })

  it.each([
    [0, "Import your Oura export first."],
    [41, "Phibo needs 60 nights with a sleep score to tell a pattern from chance. You have 41."]
  ])("says what is missing after %i nights", (nights, text) => {
    summary = { ...summary, findings: [], noDifference: [], unclear: [], nights }
    const { host, view } = setup()

    expect(host.querySelector(".empty-state")!.textContent).toContain(text)
    view.destroy()
  })

  it("moves the next finding up when one cannot be changed, and brings it back", async () => {
    const { host, titles, click, view } = setup()

    await click("Coffee: I cannot change this")
    expect(titles()).toEqual([
      "Fewer nights with Late meal", "Fewer nights with Alcohol", "Fewer nights with Nap"
    ])
    expect(localStorage.getItem(summaryHiddenSettingKey)).toBe('["coffee"]')
    expect(host.textContent).toContain("1 left out because you cannot change it.")
    await click("Show again")
    expect(titles()[1]).toBe("Fewer nights with Coffee")
    view.destroy()
  })

  it("says so when nothing stands out or there are too few nights", () => {
    summary = { ...summary, findings: [] }
    const first = setup()
    expect(first.host.textContent).toContain("None of the 2 things Phibo checked")
    first.view.destroy()

    summary = { ...summary, noDifference: [], unclear: [], nights: 23 }
    const second = setup()
    expect(second.host.textContent).toContain("You have 23.")
    second.view.destroy()
  })

  it("names what always comes together instead of leaving it out", () => {
    summary = {
      ...summary, findings: [], noDifference: [], unclear: [],
      inseparable: [
        { tag: "tea", habit: null, from: ["reading", "Mondays"] },
        { tag: "late work", habit: null, from: [`${toHabitTag("steps")} (the day before)`] }
      ]
    }
    const { host, view } = setup()

    expect(host.textContent).toContain("None of the 2 things Phibo checked")
    expect(host.textContent).toContain("Tea cannot be told apart from Reading and Mondays")
    expect(host.textContent).toContain("Late work cannot be told apart from many steps (the day before)")
    view.destroy()
  })

  it("says whether tags were held constant for what Oura records", () => {
    const first = setup()
    expect(first.host.textContent).toContain("Your other tags are held constant too.")
    first.view.destroy()

    summary = { ...summary, habitsHoldTags: false }
    const second = setup()
    expect(second.host.textContent).toContain("They cover too little of your history")
    second.view.destroy()
  })

  it("keeps a renamed tag left out when another window renames it", async () => {
    localStorage.setItem(summaryHiddenSettingKey, '["coffee"]')
    const { host, titles, view } = setup()

    summary = { ...summary, findings: [finding("late meal"), finding("espresso")] }
    localStorage.setItem(summaryHiddenSettingKey, '["espresso"]')
    view.update({ nights: [], tagEntries: [], storedMetrics: [], evening: "2026-01-10" })
    await Promise.resolve()
    expect(titles()).toEqual(["Fewer nights with Late meal"])
    expect(host.textContent).toContain("1 left out because you cannot change it.")
    view.destroy()
  })

  it("marks a hint as one", () => {
    summary = { ...summary, findings: [finding("nap", { confidence: "medium" })] }
    const { host, view } = setup()

    expect(host.textContent).toContain("Only a hint")
    expect(host.textContent).toContain("about half of such hints were chance")
    view.destroy()
  })
})

describe("finding texts", () => {
  it("gives a tag its size, range, and share of nights", () => {
    expect(describeFinding(finding("late meal"))).toMatchObject({
      title: "Fewer nights with Late meal",
      result:
        "When they come in a row, nights with Late meal score about 5 points lower than other nights. Most likely 2 to 8 points.",
      share: "You tagged it on 25% of nights."
    })
    expect(
      describeFinding(finding("reading", { effect: 3, low: -0.6, high: 6.8 })).result
    ).toContain("about 3 points higher than other nights. Most likely 1 point lower to 7 higher.")
  })

  it("always describes the better side of a habit", () => {
    const early = { habit: habit("earlyBedtime", 24.25) }

    expect(describeFinding(finding("habit:earlyBedtime", { ...early, effect: 4, low: 2, high: 6 }))).toMatchObject({
      title: "Go to bed before 00:15",
      result:
        "When they come in a row, nights you went to bed before 00:15 score about 4 points higher than other nights. Most likely 2 to 6 points.",
      share: "You already do this on 25% of nights."
    })
    expect(describeFinding(finding("habit:earlyBedtime", early))).toMatchObject({
      title: "Go to bed after 00:15",
      result:
        "When they come in a row, nights you went to bed after 00:15 score about 5 points higher than other nights. Most likely 2 to 8 points.",
      share: "You already do this on 75% of nights."
    })
  })

  it("does not round a tiny difference up to a whole point", () => {
    const tiny = finding("nap", { effect: -0.3, low: -0.45, high: -0.1 })

    expect(describeFinding(tiny).result).toBe(
      "When they come in a row, nights with Nap score less than 1 point lower than other nights."
    )
    expect(describeFinding({ ...tiny, low: -0.9 }).result).toContain(
      "less than 1 point lower than other nights. Most likely 0 to 1 point."
    )
    expect(describeShortly(tiny)).toBe("less than 1 point lower, well supported")
  })

  it("rounds the largest possible difference up, never down", () => {
    expect(describeNoDifference(finding("x", { low: -2.1, high: 0.4 }))).toBe("at most 3 points either way")
  })

  it("writes bedtimes on a 24-hour clock", () => {
    expect([22.5, 23.75, 24, 25.25].map(formatClock)).toEqual(["22:30", "23:45", "00:00", "01:15"])
  })
})
