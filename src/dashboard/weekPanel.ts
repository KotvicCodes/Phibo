import {
  getStoryWeeks,
  MIN_WEEKS_BEFORE,
  tellWeek,
  type WeekStory,
  type WeekValue
} from "../lib/analysis/weekStory"
import type { DailyMetricRow, TagEntryRow } from "../lib/db/types"
import { memo, type Component } from "../ui/component"
import { h, type Child } from "../ui/dom"
import { formatDate } from "./format"
import { describeWeek, describeWeekTag, describeWeekValue } from "./weekText"
import "./weekPanel.css"

export interface WeekPanelProps {
  storedMetrics: DailyMetricRow[]
  tagEntries: TagEntryRow[]
}

export function createWeekPanel(
  initialProps: WeekPanelProps,
  _invalidate: () => void
): Component<WeekPanelProps> {
  let props = initialProps
  // Weeks back from the newest one.
  let back = 0
  const getWeeks = memo(getStoryWeeks)
  const tell = memo(tellWeek)

  // The shaded part is the usual range, the dot is this week.
  function range({ value, usual, low, high }: WeekValue): Child {
    const reach = Math.max(high - usual, Math.abs(value - usual)) * 1.1
    const place = (at: number) => `${(((at - usual) / reach + 1) / 2) * 100}%`

    return h(
      "div",
      { class: "week-range", "aria-hidden": "true" },
      h("span", {
        class: "week-range-usual",
        style: `left: ${place(low)}; width: ${((high - low) / reach / 2) * 100}%`
      }),
      h("span", { class: "week-range-dot", style: `left: ${place(value)}` })
    )
  }

  function row(item: WeekValue): Child {
    const text = describeWeekValue(item)

    return h(
      "li",
      { key: item.key, class: "week-row" },
      h("span", { class: "week-name" }, text.name),
      " ",
      h("strong", { class: "week-value" }, text.value),
      " ",
      range(item),
      " ",
      h("span", { class: "week-usual" }, text.usual),
      " ",
      h(
        "span",
        {
          class: [
            "week-verdict",
            {
              "week-ordinary": item.verdict === "usual",
              "week-good": text.tone === "good",
              "week-bad": text.tone === "bad"
            }
          ]
        },
        text.verdict
      )
    )
  }

  function details(story: WeekStory): Child {
    return [
      h("p", { class: "week-headline", role: "status" }, describeWeek(story)),
      " ",
      h("ul", { class: "week-rows" }, story.values.map(row)),
      " ",
      story.tags.length > 0 && [
        h("h3", null, "What else was different"),
        " ",
        h(
          "ul",
          { class: "week-tags" },
          story.tags.map((tag) => {
            const text = describeWeekTag(tag, story.tagWeeksBefore)

            return h(
              "li",
              { key: tag.tag },
              h("strong", null, text.name),
              " ",
              h("span", null, text.detail)
            )
          })
        )
      ],
      " ",
      h(
        "p",
        { class: "week-note" },
        "What this cannot tell: why. Two things that changed in the same week may have nothing to do with each other."
      ),
      " ",
      h(
        "details",
        { class: "week-method" },
        h("summary", null, "How Phibo tells change from chance"),
        " ",
        h(
          "p",
          null,
          `It compares the average of these 7 nights with the averages of the ${story.weeksBefore} weeks before. The shaded range holds 19 of 20 ordinary weeks.`
        ),
        " ",
        h(
          "p",
          null,
          "“Clearly” also counts that several numbers were looked at: in tests with made-up data where nothing had changed, it showed up in about 1 of 15 weeks. “Maybe” showed up in about 1 of 4, so take it as a question, not an answer. One week only reveals large changes."
        )
      )
    ]
  }

  function render(): Child {
    const weeks = getWeeks(props.storedMetrics)
    const index = Math.min(back, weeks.length - 1)
    const story =
      weeks.length === 0 ? null : tell(props.storedMetrics, props.tagEntries, weeks[index])
    const step = (label: string, to: number) =>
      h(
        "button",
        {
          type: "button",
          class: "week-step",
          "aria-label": `${label} week`,
          disabled: to < 0 || to >= weeks.length,
          on: { click: () => (back = to) }
        },
        label
      )

    return h(
      "section",
      { class: "analysis-panel week", "aria-label": "Your week" },
      h(
        "div",
        { class: "panel-heading compact" },
        h(
          "div",
          null,
          h("p", { class: "section-kicker" }, "Your week"),
          " ",
          h(
            "h2",
            null,
            story ? `${formatDate(story.start)} to ${formatDate(story.end)}` : "What changed"
          )
        ),
        " ",
        weeks.length > 1 &&
          h("div", { class: "week-steps" }, step("Earlier", index + 1), " ", step("Later", index - 1))
      ),
      " ",
      story === null || story.values.length === 0
        ? h(
            "p",
            { class: "empty-state" },
            story === null
              ? `Phibo needs ${MIN_WEEKS_BEFORE + 1} weeks of nights to know your usual ups and downs.`
              : "Too few nights with data in this week, or in the weeks before it, to compare."
          )
        : details(story)
    )
  }

  return {
    update(next) {
      props = next
    },
    render,
    destroy() {}
  }
}
