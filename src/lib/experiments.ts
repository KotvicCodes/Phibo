import { isCalendarDate } from "./calendarDate"
import type { ExperimentPlan } from "./analysis/experiment"

// A personal experiment as it is stored and backed up. Night i of the plan
// starts on the evening of startDate plus i days.
export interface Experiment {
  id: string
  // What the user changes, in their own words.
  name: string
  startDate: string
  plan: ExperimentPlan
}

export const MAX_EXPERIMENT_NAME = 80

// Keeps what is usable of a stored or restored list.
export function parseExperiments(value: unknown): Experiment[] {
  if (!Array.isArray(value)) {
    return []
  }

  return value.flatMap((item): Experiment[] => {
    const { id, name, startDate, plan } = (item ?? {}) as Record<string, unknown>

    return typeof id === "string" &&
      id !== "" &&
      typeof name === "string" &&
      name.trim() !== "" &&
      typeof startDate === "string" &&
      isCalendarDate(startDate) &&
      typeof plan === "string" &&
      /^(?:01|10){1,60}$/.test(plan)
      ? [{ id, name: name.slice(0, MAX_EXPERIMENT_NAME), startDate, plan }]
      : []
  })
}
