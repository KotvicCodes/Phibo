import { h } from "../ui/dom"
import { formatDate } from "./format"
import {
  tagCalendarCellLabel,
  type ExploreTagCalendar,
  type ExploreTagCalendarOption
} from "./tagCalendar"
import { formatTagList } from "./tagLabels"
import "./tagCalendarView.css"

export interface TagCalendarViewProps {
  selectedTags: string[]
  // Oura date of the day selected in the Explore view; its cell shows in
  // yellow so chart, calendar, and log all point at the same night.
  selectedDate: string
  calendar: ExploreTagCalendar
  options: ExploreTagCalendarOption[]
  selectedRange: string
  onHover: (date: string) => void
  onSelectDay: (date: string) => void
  onSelectRange: (range: string) => void
}

const tagCalendarSquareSize = "0.78rem"

// Tag activity by day for the Explore selection, like a contribution graph.
export function tagCalendarView(props: TagCalendarViewProps) {
  const { selectedTags, selectedDate, calendar, options, selectedRange } =
    props

  // Calendar cells display the previous evening, while selections use the
  // following Oura metric date. Keep the mapping explicit for the picker.
  const selectable = calendar.rows.flatMap((row) => row.cells)
    .flatMap((cell) => cell.day && cell.date
      ? [{ date: cell.date, metricDate: cell.day.date }] : [])
    .sort((a, b) => a.date.localeCompare(b.date))
  const selected = selectable.some((cell) => cell.metricDate === selectedDate)
    ? selectedDate : ""

  return h(
    "div",
    { class: "tag-calendar-section" },
    h(
      "div",
      { class: "tag-calendar-heading" },
      h(
        "div",
        null,
        h("p", { class: "section-kicker" }, "Tag activity"),
        " ",
        h(
          "h3",
          null,
          selectedTags.length > 0
            ? formatTagList(selectedTags, " + ")
            : "Choose tags"
        )
      ),
      " ",
      h(
        "div",
        { class: "tag-calendar-range" },
        h(
          "div",
          { class: "tag-calendar-range-meta" },
          h("strong", null, calendar.rangeLabel),
          " ",
          h("span", null, `${calendar.taggedDayCount} tagged nights`)
        )
      )
    ),
    " ",
    selectedTags.length > 0 && h(
      "label",
      { class: "tag-calendar-date-control" },
      h("span", null, "Select night"),
      h("select", {
        value: selected,
        disabled: selectable.length === 0,
        on: { change: (event) => {
          const date = (event.currentTarget as HTMLSelectElement).value
          if (selectable.some((cell) => cell.metricDate === date)) {
            props.onSelectDay(date)
          }
        } }
      },
      h("option", { value: "" }, selectable.length > 0 ? "Choose a night" : "No nights with data"),
      selectable.map((cell) => h("option", { value: cell.metricDate, key: cell.metricDate },
        `Night of ${formatDate(cell.date)}, ${cell.date.slice(0, 4)}`)))
    ),
    " ",
    selectedTags.length === 0
      ? h(
          "p",
          { class: "empty-state" },
          "Select tags to see their daily activity."
        )
      : h(
          "div",
          { class: "tag-calendar-layout" },
          h(
            "div",
            {
              class: "tag-calendar",
              "aria-label": "Selected tag activity by day"
            },
            h("span", { "aria-hidden": "true" }),
            " ",
            h(
              "div",
              {
                class: "tag-calendar-months",
                style: `grid-template-columns: repeat(${calendar.monthLabels.length}, minmax(0, ${tagCalendarSquareSize}));`
              },
              calendar.monthLabels.map((month) => h("span", null, month))
            ),
            " ",
            calendar.rows.map((row) => [
              h("span", { class: "tag-calendar-weekday" }, row.label),
              " ",
              h(
                "div",
                {
                  class: "tag-calendar-days",
                  style: `grid-template-columns: repeat(${row.cells.length}, minmax(0, ${tagCalendarSquareSize}));`
                },
                row.cells.map((cell) => {
                  const day = cell.day

                  if (day) {
                    return h("button", {
                      type: "button",
                      class: [
                        "tag-calendar-day",
                        {
                          tagged: cell.taggedTags.length > 0,
                          selected: day.date === selectedDate
                        }
                      ],
                      "aria-label": tagCalendarCellLabel(cell),
                      title: tagCalendarCellLabel(cell),
                      on: {
                        mouseenter: () => props.onHover(day.date),
                        mouseleave: () => props.onHover(""),
                        click: () => props.onSelectDay(day.date)
                      }
                    })
                  }

                  return cell.date
                    ? h("span", {
                        class: "tag-calendar-day no-data",
                        "aria-label": tagCalendarCellLabel(cell),
                        title: tagCalendarCellLabel(cell)
                      })
                    : h("span", {
                        class: "tag-calendar-day tag-calendar-empty",
                        "aria-hidden": "true"
                      })
                })
              ),
              " "
            ])
          ),
          " ",
          h(
            "div",
            {
              class: "tag-calendar-range-actions",
              "aria-label": "Tag activity date range"
            },
            options.map((option) =>
              h(
                "button",
                {
                  type: "button",
                  class: { active: selectedRange === option.id },
                  "aria-pressed": selectedRange === option.id,
                  on: { click: () => props.onSelectRange(option.id) }
                },
                option.label
              )
            )
          )
        )
  )
}
