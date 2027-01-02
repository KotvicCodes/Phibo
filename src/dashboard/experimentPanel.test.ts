// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest"
import type { DailyMetricRow } from "../lib/db/types"
import { parseExperiments, type Experiment } from "../lib/experiments"
import { mountComponent } from "../ui/component"
import { createExperimentPanel } from "./experimentPanel"
import { shiftDate } from "./format"
import { addExperiment, addMissingExperiments, getSavedExperiments } from "./savedExperiments"

const day = (date: string, sleepScore: number | null) => ({ date, sleepScore }) as DailyMetricRow
const plan = "1001".repeat(4)
const experiment = (patch: Partial<Experiment> = {}): Experiment => ({
  id: "one", name: "No late coffee", startDate: "2026-01-01", plan, ...patch
})
// The night that starts on an evening is dated by the next morning.
const nightsOf = (effect: number, count = plan.length) =>
  [...plan].slice(0, count).map((night, index) =>
    day(shiftDate("2026-01-01", index + 1), 75 + (index % 3) + (night === "1" ? effect : 0))
  )

function setup(today: string, storedMetrics: DailyMetricRow[] = []) {
  const host = document.createElement("div")

  document.body.append(host)
  const view = mountComponent(host, createExperimentPanel, { storedMetrics, today })
  const click = async (name: string) => {
    const button = [...host.querySelectorAll("button")].find(
      (node) => (node.getAttribute("aria-label") ?? node.textContent) === name
    )!

    button.click()
    await Promise.resolve()
  }
  const type = (value: string) => {
    const input = host.querySelector("input")!

    input.value = value
    input.dispatchEvent(new Event("input", { bubbles: true }))
  }

  return { host, view, click, type }
}

afterEach(() => {
  localStorage.clear()
  document.body.replaceChildren()
})

describe("experiment panel", () => {
  it("starts an experiment tonight with a drawn plan", async () => {
    const { host, click, type, view } = setup("2026-03-28")

    await click("Start tonight")
    expect(getSavedExperiments()).toEqual([])
    type("  No caffeine after 14:00 ")
    await click("2 weeks")
    await click("Start tonight")
    const [saved] = getSavedExperiments()

    expect(saved).toMatchObject({ name: "No caffeine after 14:00", startDate: "2026-03-28" })
    expect(saved.plan).toMatch(/^(01|10){7}$/)
    expect(host.querySelector("form")).toBeNull()
    expect(host.textContent).toContain("Tonight, night 1 of 14")
    expect(host.querySelector(".experiment-tonight-task")!.textContent).toBe(
      saved.plan[0] === "1" ? "No caffeine after 14:00" : "As usual"
    )
    view.destroy()
  })

  it("keeps the scores hidden until the last night is over", () => {
    addExperiment(experiment())
    const { host, view } = setup("2026-01-16", nightsOf(9, 15))

    expect(host.textContent).toContain("Tonight, night 16 of 16")
    expect(host.textContent).not.toMatch(/\d points?/)
    view.destroy()
  })

  it("asks for the newest data, then reports the result", () => {
    addExperiment(experiment())
    const early = setup("2026-01-17", nightsOf(9, 15))

    expect(early.host.textContent).toContain("Import your newest Oura data to see the result")
    expect(early.host.textContent).toContain("up to Jan 17")
    early.view.destroy()

    const { host, view } = setup("2026-01-17", nightsOf(9))

    expect(host.querySelector(".experiment-better")!.textContent).toBe(
      "It made your sleep score about 9 points higher"
    )
    expect(host.textContent).toContain("Based on 8 pairs of nights.")
    expect(host.textContent).toContain("What it cannot tell")
    // A new one can start.
    expect(host.querySelector("form")).not.toBeNull()
    view.destroy()
  })

  it.each([
    [-9, "It made your sleep score about 9 points lower"],
    [0, "It makes little difference to your sleep score"]
  ])("reports an effect of %i points", (effect, title) => {
    addExperiment(experiment())
    const { host, view } = setup("2026-02-01", nightsOf(effect))

    expect(host.querySelector(".experiment-result")!.textContent).toBe(title)
    view.destroy()
  })

  it("does not call too few nights a result", () => {
    addExperiment(experiment())
    const { host, view } = setup("2026-02-01", nightsOf(9).slice(8))

    expect(host.textContent).toContain("Too few nights for a result")
    view.destroy()
  })

  it("deletes only after a second click", async () => {
    addExperiment(experiment())
    addExperiment(experiment({ id: "two", name: "Meditate", startDate: "2025-11-01" }))
    const { click, view } = setup("2026-01-05")

    await click("Delete the experiment Meditate")
    expect(getSavedExperiments()).toHaveLength(2)
    await click("Confirm deleting the experiment Meditate")
    expect(getSavedExperiments().map(({ id }) => id)).toEqual(["one"])
    view.destroy()
  })
})

describe("saved experiments", () => {
  it("drops what is not an experiment", () => {
    expect(
      parseExperiments([
        experiment(), null, "text",
        experiment({ plan: "1101" }), experiment({ startDate: "2026-02-30" }),
        experiment({ name: " " }), experiment({ plan: "10".repeat(61) })
      ])
    ).toEqual([experiment()])
    localStorage.setItem("phibo.experiments", "{broken")
    expect(getSavedExperiments()).toEqual([])
  })

  it("adds the experiments of a backup once", () => {
    addExperiment(experiment())
    const other = experiment({ id: "two" })

    expect(addMissingExperiments([experiment({ name: "Older name" }), other])).toBe(1)
    expect(addMissingExperiments([other])).toBe(0)
    expect(getSavedExperiments()).toEqual([experiment(), other])
  })
})
