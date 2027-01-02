import { parseExperiments, type Experiment } from "../lib/experiments"

// Experiments describe a person's habits, so a wipe of the local data removes
// them, and the tag backup carries them to another computer.
export const experimentsSettingKey = "phibo.experiments"

export function getSavedExperiments(): Experiment[] {
  try {
    return parseExperiments(JSON.parse(localStorage.getItem(experimentsSettingKey) ?? "[]"))
  } catch {
    return []
  }
}

function save(experiments: Experiment[]) {
  localStorage.setItem(experimentsSettingKey, JSON.stringify(experiments))
}

export function addExperiment(experiment: Experiment) {
  save([...getSavedExperiments(), experiment])
}

export function deleteExperiment(id: string) {
  save(getSavedExperiments().filter((experiment) => experiment.id !== id))
}

// Adds the experiments of a backup that are not here yet and says how many.
export function addMissingExperiments(restored: Experiment[]) {
  const saved = getSavedExperiments()
  const savedIds = new Set(saved.map((experiment) => experiment.id))
  const missing = restored.filter((experiment) => !savedIds.has(experiment.id))

  if (missing.length > 0) save([...saved, ...missing])

  return missing.length
}
