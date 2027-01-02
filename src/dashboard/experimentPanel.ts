import { drawPlan, getDetectableDifference } from "../lib/analysis/experiment"
import type { DailyMetricRow } from "../lib/db/types"
import { MAX_EXPERIMENT_NAME, type Experiment } from "../lib/experiments"
import { listen, memo, type Component } from "../ui/component"
import { h, type Child } from "../ui/dom"
import {
  getLastEvening,
  getNightDate,
  getNightIndex,
  reportExperiment,
  type ExperimentReport
} from "./experimentText"
import { formatDate } from "./format"
import { addExperiment, deleteExperiment, getSavedExperiments } from "./savedExperiments"
import "./experimentPanel.css"

export interface ExperimentPanelProps {
  storedMetrics: DailyMetricRow[]
  // The evening tonight belongs to, see getEveningDate.
  evening: string
}

export interface ExperimentPanel extends Component<ExperimentPanelProps> {
  // Fills in what to try and moves there, or to the experiment that runs.
  suggest(name: string): void
}

const lengths = [14, 28, 42]
const SHOWN_NIGHTS_AHEAD = 4

function tossCoin() {
  return crypto.getRandomValues(new Uint8Array(1))[0] < 128
}

export function createExperimentPanel(
  initialProps: ExperimentPanelProps,
  invalidate: () => void
): ExperimentPanel {
  let props = initialProps
  let name = ""
  let nights = 28
  let deletingId = ""
  let nameInput: HTMLInputElement | null = null
  let section: HTMLElement | null = null
  // A result takes thousands of tosses, and the page renders on every key.
  let reports = new Map<string, ExperimentReport>()

  // Another tab can start or delete an experiment.
  const stopStorage = listen(window, "storage", invalidate)
  const getDetectable = memo(getDetectableDifference)

  function start() {
    const trimmed = name.trim()

    if (trimmed === "") {
      nameInput?.focus()
      return
    }

    addExperiment({
      id: crypto.randomUUID(),
      name: trimmed,
      startDate: props.evening,
      plan: drawPlan(nights, tossCoin)
    })
    name = ""
  }

  function deleteButton(experiment: Experiment): Child {
    const armed = deletingId === experiment.id

    return h(
      "button",
      {
        type: "button",
        class: "experiment-delete",
        "aria-label": `${armed ? "Confirm deleting" : "Delete"} the experiment ${experiment.name}`,
        on: {
          click: () => {
            if (armed) deleteExperiment(experiment.id)
            deletingId = armed ? "" : experiment.id
          }
        }
      },
      armed ? "Confirm delete" : "Delete"
    )
  }

  function planStrip(experiment: Experiment, tonight: number): Child {
    return h(
      "div",
      { class: "experiment-plan", "aria-hidden": "true" },
      [...experiment.plan].map((night, index) =>
        h("span", {
          class: [
            "experiment-night",
            {
              "experiment-changed": night === "1",
              "experiment-past": index < tonight,
              "experiment-tonight": index === tonight
            }
          ],
          title: `${formatDate(getNightDate(experiment, index))}: ${night === "1" ? experiment.name : "as usual"}`
        })
      )
    )
  }

  function running(experiment: Experiment): Child {
    // Negative before the first evening: an experiment restored from a device
    // that is a day ahead has not started here yet.
    const tonight = getNightIndex(experiment, props.evening)
    const hasStarted = tonight >= 0
    const describe = (night: number) =>
      experiment.plan[night] === "1" ? experiment.name : "As usual"
    const ahead = Array.from(
      { length: Math.min(SHOWN_NIGHTS_AHEAD, experiment.plan.length - Math.max(tonight, -1) - 1) },
      (_, index) => Math.max(tonight, -1) + 1 + index
    )

    return h(
      "article",
      { class: "experiment-item", key: experiment.id },
      h(
        "p",
        { class: "section-kicker" },
        hasStarted ? `Tonight, night ${tonight + 1} of ${experiment.plan.length}` : experiment.name
      ),
      " ",
      h(
        "h3",
        { class: "experiment-tonight-task" },
        hasStarted ? describe(tonight) : `Starts ${formatDate(experiment.startDate)}`
      ),
      " ",
      planStrip(experiment, tonight),
      " ",
      ahead.length > 0 &&
        h(
          "ul",
          { class: "experiment-ahead", "aria-label": "Next nights" },
          ahead.map((night) =>
            h(
              "li",
              { key: night },
              h("span", null, formatDate(getNightDate(experiment, night))),
              " ",
              describe(night)
            )
          )
        ),
      " ",
      h(
        "p",
        { class: "experiment-note" },
        `The result comes after the night of ${formatDate(getLastEvening(experiment))}, once you import those nights. Until then Phibo shows no scores here, because stopping at a good moment would make chance look like a result. If you miss a night, just carry on.`
      ),
      " ",
      deleteButton(experiment)
    )
  }

  function finished(experiment: Experiment): Child {
    const report = reports.get(experiment.id) ?? reportExperiment(experiment, props.storedMetrics)

    reports.set(experiment.id, report)

    return h(
      "article",
      { class: "experiment-item", key: experiment.id },
      h(
        "p",
        { class: "section-kicker" },
        `${formatDate(experiment.startDate)} to ${formatDate(getLastEvening(experiment))}`
      ),
      " ",
      h("h3", null, experiment.name),
      " ",
      h(
        "p",
        {
          class: [
            "experiment-result",
            {
              "experiment-better": report.result?.verdict === "better",
              "experiment-worse": report.result?.verdict === "worse"
            }
          ]
        },
        report.title
      ),
      " ",
      report.details.map((text) => h("p", { class: "experiment-note" }, text)),
      " ",
      report.result &&
        h(
          "p",
          { class: "experiment-note" },
          "What it cannot tell: you knew which nights were which, so your expectation can play a part. Nights you did not keep to the plan make a real difference look smaller."
        ),
      " ",
      deleteButton(experiment)
    )
  }

  function form(): Child {
    const detectable = getDetectable(props.storedMetrics, nights)

    return h(
      "form",
      {
        class: "experiment-form",
        on: {
          submit: (event) => {
            event.preventDefault()
            start()
          }
        }
      },
      h(
        "label",
        { class: "experiment-field" },
        h("span", null, "What do you want to change?"),
        " ",
        h("input", {
          type: "text",
          class: "experiment-name",
          maxlength: MAX_EXPERIMENT_NAME,
          placeholder: "No caffeine after 14:00",
          value: name,
          ref: (node) => (nameInput = node as HTMLInputElement | null),
          on: {
            input: (event) => {
              name = (event.currentTarget as HTMLInputElement).value
            }
          }
        })
      ),
      " ",
      h(
        "div",
        { class: "segmented-control", role: "group", "aria-label": "Length of the experiment" },
        lengths.map((length) =>
          h(
            "button",
            {
              type: "button",
              class: { active: nights === length },
              "aria-pressed": nights === length,
              on: { click: () => (nights = length) }
            },
            `${length / 7} weeks`
          )
        )
      ),
      " ",
      h(
        "p",
        { class: "experiment-note", role: "status" },
        detectable === null
          ? "After you import some weeks of Oura data, Phibo also tells how small a difference this can find."
          : `With your usual ups and downs, ${nights / 7} weeks can find a difference of about ${Math.ceil(detectable)} points or more. A smaller one will most likely stay unclear.`
      ),
      " ",
      h("button", { type: "submit", class: "experiment-start" }, "Start tonight")
    )
  }

  function render(): Child {
    const experiments = getSavedExperiments()
    const isRunning = (experiment: Experiment) =>
      getNightIndex(experiment, props.evening) < experiment.plan.length
    const active = experiments.filter(isRunning)
    const done = experiments.filter((experiment) => !isRunning(experiment)).reverse()

    return h(
      "section",
      {
        class: "analysis-panel experiment",
        "aria-label": "Experiments",
        tabindex: "-1",
        ref: (node) => (section = node as HTMLElement | null)
      },
      h(
        "div",
        { class: "panel-heading compact" },
        h(
          "div",
          null,
          h("p", { class: "section-kicker" }, "Experiment"),
          " ",
          h("h2", null, active.length > 0 ? "Your experiment" : "Try it and find out")
        )
      ),
      " ",
      active.map(running),
      " ",
      active.length === 0 && [
        h(
          "p",
          { class: "experiment-note" },
          "Patterns cannot prove a cause, but an experiment can. Phibo draws by chance on which nights you make the change and on which you do as usual, then compares them. This works for things that act the same night, such as caffeine, late meals, or screens. Ask a doctor before you change medicine."
        ),
        " ",
        form()
      ],
      " ",
      done.map(finished)
    )
  }

  return {
    suggest(suggestion) {
      if (nameInput) name = suggestion.slice(0, MAX_EXPERIMENT_NAME)
      invalidate()
      const target = nameInput ?? section

      target?.scrollIntoView({ block: nameInput ? "center" : "start" })
      target?.focus({ preventScroll: true })
    },
    update(next) {
      if (next.storedMetrics !== props.storedMetrics) reports = new Map()
      props = next
    },
    render,
    destroy: stopStorage
  }
}
