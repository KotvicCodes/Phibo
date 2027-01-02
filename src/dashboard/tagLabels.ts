import { displayTagLabels } from "../lib/tags/identity"

export type TagSortMode = "alpha" | "count"

export const tagSortModes: { id: TagSortMode; label: string }[] = [
  { id: "alpha", label: "A–Z" },
  { id: "count", label: "Most tagged" }
]

export function formatTagLabel(tag: string) {
  const trimmedTag = tag.trim()

  if (trimmedTag.length === 0) {
    return tag
  }

  const displayLabel = displayTagLabels.get(trimmedTag.toLocaleLowerCase())

  if (displayLabel) {
    return displayLabel
  }

  return `${trimmedTag[0].toLocaleUpperCase()}${trimmedTag.slice(1)}`
}

export function sortTagsForDisplay(tags: string[]) {
  return [...tags].sort((left, right) => {
    const displayComparison = formatTagLabel(left).localeCompare(
      formatTagLabel(right),
      undefined,
      { sensitivity: "base" }
    )

    return displayComparison || left.localeCompare(right)
  })
}

export function formatTagList(tags: string[], separator = ", ") {
  return sortTagsForDisplay(tags).map(formatTagLabel).join(separator)
}

// Names what an effect cannot be separated from. Besides tags the analysis
// gives phrases of its own, such as "Mondays".
export function formatConfounders(labels: string[], formatLabel = formatTagLabel) {
  const names = labels.map((label) =>
    label.startsWith("a combination") || label.startsWith("the ") || /days$/.test(label)
      ? label
      : formatLabel(label)
  )

  return names.length <= 1
    ? (names[0] ?? "another tag")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
}
