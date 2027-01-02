import {
  calculateSleepSummaryMemoized,
  peekSleepSummary,
  type InseparableFactor,
  type SleepFinding,
  type SleepSummary
} from "../lib/analysis/sleepSummary"
import { calculateTagEffectsMemoized } from "../lib/analysis/tagEffects"
import type { DailyMetricRow, TagEntryRow } from "../lib/db/types"
import { memo, type Component } from "../ui/component"
import { h, type Child } from "../ui/dom"
import { deferToIdle } from "./deferToIdle"
import { createExperimentPanel } from "./experimentPanel"
import { getSavedTagList, summaryHiddenSettingKey } from "./storedSettings"
import {
  describeFinding,
  describeInseparable,
  describeNoDifference,
  describeShortly,
  getFindingName,
  getRangeShares,
  supportTexts
} from "./summaryText"
import { createWeekPanel } from "./weekPanel"
import "./summaryView.css"

export interface SummaryViewProps {
  // Every imported night, paired with the day before it.
  nights: DailyMetricRow[]
  tagEntries: TagEntryRow[]
  // The days as Oura dates them, for the nights of an experiment.
  storedMetrics: DailyMetricRow[]
  evening: string
}

const SHOWN_FINDINGS = 3

const isSameTag = (left: string, right: string) =>
  left.toLocaleLowerCase() === right.toLocaleLowerCase()

export function createSummaryView(
  initialProps: SummaryViewProps,
  invalidate: () => void
): Component<SummaryViewProps> {
  let props = initialProps
  let summary: SleepSummary | null = null
  let token = 0
  const week = createWeekPanel(initialProps, invalidate)
  const experiments = createExperimentPanel(initialProps, invalidate)
  let hiddenTags = getSavedTagList(summaryHiddenSettingKey)

  // The two model fits take a moment on a long history, so the page paints
  // first and each fit gets its own idle callback.
  const schedule = memo((nights: DailyMetricRow[], tags: TagEntryRow[]) => {
    const current = ++token

    summary = peekSleepSummary(nights, tags)

    if (summary === null) {
      deferToIdle(() => {
        if (current !== token) return
        calculateTagEffectsMemoized(nights, tags, "sleepScore")
        deferToIdle(() => {
          if (current !== token) return
          summary = calculateSleepSummaryMemoized(nights, tags)
          invalidate()
        })
      })
    }
  })

  const isHidden = (finding: SleepFinding) =>
    hiddenTags.some((tag) => isSameTag(tag, finding.tag))

  function setHiddenTags(tags: string[]) {
    hiddenTags = tags
    localStorage.setItem(summaryHiddenSettingKey, JSON.stringify(tags))
  }

  function findingCard(finding: SleepFinding, index: number): Child {
    const text = describeFinding(finding)
    const level = finding.confidence === "high" ? "high" : "medium"
    const support = supportTexts[level]
    const range = getRangeShares(finding)

    return h(
      "li",
      { class: "summary-finding", key: finding.tag },
      h("span", { class: "summary-rank", "aria-hidden": "true" }, `${index + 1}`),
      " ",
      h(
        "div",
        { class: "summary-finding-body" },
        h(
          "div",
          { class: "summary-finding-title" },
          h("h3", null, text.title),
          " ",
          h("span", { class: `confidence-badge ${level}` }, support.label)
        ),
        " ",
        h("p", { class: "summary-result" }, text.result, " ", text.share),
        " ",
        h(
          "div",
          { class: "summary-range", "aria-hidden": "true" },
          h("span", null, "Worse"),
          " ",
          h(
            "div",
            { class: "summary-range-track" },
            h("div", {
              class: [
                "summary-range-bar",
                range.effect > 50 ? "summary-better" : "summary-worse"
              ],
              style: `left: ${range.low}%; width: ${Math.max(range.high - range.low, 1)}%`
            }),
            " ",
            h("div", { class: "summary-range-dot", style: `left: ${range.effect}%` })
          ),
          " ",
          h("span", null, "Better")
        ),
        " ",
        h(
          "dl",
          { class: "summary-doubts" },
          h("dt", null, "How sure"),
          " ",
          h("dd", null, support.meaning),
          " ",
          h("dt", null, "What it cannot tell"),
          " ",
          h("dd", null, "Whether one causes the other. ", text.caveat)
        ),
        " ",
        h(
          "div",
          { class: "summary-actions" },
          h(
            "button",
            {
              type: "button",
              class: "summary-link",
              "aria-label": `Test it: ${text.experiment}`,
              on: { click: () => experiments.suggest(text.experiment) }
            },
            "Test it"
          ),
          " ",
          h(
            "button",
            {
              type: "button",
              class: "summary-link",
              "aria-label": `${getFindingName(finding)}: I cannot change this`,
              on: { click: () => setHiddenTags([...hiddenTags, finding.tag]) }
            },
            "I cannot change this"
          )
        )
      )
    )
  }

  function nothingFound({ nights, nightsNeeded, noDifference, unclear, inseparable }: SleepSummary) {
    const checked = noDifference.length + unclear.length + inseparable.length

    if (nights === 0) {
      return `Import your Oura export first. After ${nightsNeeded} nights with a sleep score, this page lists what most likely helps you sleep. Your data stays on this device.`
    }

    if (nights < nightsNeeded) {
      return `Phibo needs ${nightsNeeded} nights with a sleep score to tell a pattern from chance. You have ${nights}.`
    }

    return checked === 0
      ? "There is nothing to compare yet. Add tags on at least 5 nights, or import the activity and sleep files of your Oura export."
      : `Nothing stands out. None of the ${checked} things Phibo checked moved your sleep score clearly enough to tell it from chance.`
  }

  function otherList<Item extends SleepFinding | InseparableFactor>(
    title: string,
    note: string,
    findings: Item[],
    detail: (finding: Item) => string
  ): Child {
    return (
      findings.length > 0 &&
      h(
        "section",
        { class: "analysis-panel summary-others" },
        h("h2", null, title),
        " ",
        h("p", { class: "summary-note" }, note),
        " ",
        h(
          "ul",
          null,
          findings.map((finding) =>
            h(
              "li",
              { key: finding.tag },
              h("strong", null, getFindingName(finding)),
              " ",
              h("span", null, detail(finding))
            )
          )
        )
      )
    )
  }

  function render(): Child {
    schedule(props.nights, props.tagEntries)

    const findings = summary?.findings.filter((finding) => !isHidden(finding)) ?? []
    const shown = findings.slice(0, SHOWN_FINDINGS)
    const hiddenCount = (summary?.findings ?? []).filter(isHidden).length

    return h(
      "div",
      { class: "workspace summary-workspace" },
      h(
        "section",
        { class: "analysis-panel" },
        h(
          "div",
          { class: "panel-heading" },
          h(
            "div",
            null,
            h("p", { class: "section-kicker" }, "Summary"),
            " ",
            h("h2", null, "What most likely helps your sleep")
          ),
          " ",
          summary !== null && h("span", null, `${summary.nights} nights`)
        ),
        " ",
        summary === null
          ? h("p", { class: "empty-state", role: "status" }, "Comparing your nights...")
          : shown.length === 0
            ? h(
                "p",
                { class: "empty-state" },
                hiddenCount > 0
                  ? "Everything that stands out is something you cannot change."
                  : nothingFound(summary)
              )
            : h("ol", { class: "summary-findings" }, shown.map(findingCard)),
        " ",
        hiddenCount > 0 &&
          h(
            "p",
            { class: "summary-note" },
            `${hiddenCount} left out because you cannot change ${hiddenCount === 1 ? "it" : "them"}. `,
            h(
              "button",
              { type: "button", class: "summary-link", on: { click: () => setHiddenTags([]) } },
              "Show again"
            )
          ),
        " ",
        summary !== null &&
          summary.nights >= summary.nightsNeeded &&
          h(
            "details",
            { class: "summary-method" },
            h("summary", null, "How Phibo picks these"),
            " ",
            h(
              "p",
              null,
              "Phibo compares your nights with and without each tag, and with and without four things Oura records by itself: an early bedtime, a steady bedtime, many steps, and a workout. It holds the weekday, season, and trend constant.",
              " ",
              summary.habitsHoldTags
                ? "Your other tags are held constant too."
                : "Your other tags are held constant only when it compares tags. They cover too little of your history to do so for the four things Oura records."
            ),
            " ",
            h(
              "p",
              null,
              "Well supported findings come first, then those where you could still gain the most. These are patterns in your own history, not medical advice."
            )
          )
      ),
      " ",
      summary &&
        otherList(
          "Also stands out",
          "The same kind of pattern, with less left to gain or less support. The points are for such nights in a row.",
          findings.slice(SHOWN_FINDINGS),
          describeShortly
        ),
      " ",
      props.storedMetrics.length > 0 && week.render(),
      " ",
      experiments.render(),
      " ",
      summary &&
        otherList(
          "Seems to make little difference",
          "Even the largest difference that fits your nights is too small to notice.",
          summary.noDifference,
          describeNoDifference
        ),
      " ",
      summary &&
        otherList(
          "Cannot tell yet",
          "These could help, harm, or do nothing. More nights with and without each of them will show.",
          [...summary.unclear, ...summary.inseparable],
          (finding) =>
            "from" in finding
              ? describeInseparable(finding)
              : `${finding.nightsWith} of ${finding.nights} nights`
        )
    )
  }

  return {
    update(next) {
      props = next
      week.update(next)
      experiments.update(next)
      // Renaming a tag in another window also renames it in this list.
      hiddenTags = getSavedTagList(summaryHiddenSettingKey)
    },
    render,
    destroy() {
      token += 1
      experiments.destroy()
    }
  }
}
