import type { TagEntryRow } from "../db/types"
import { normalizeTagLabel } from "../oura/normalizer"

// One tag-identity policy for the whole app: labels that differ only in
// case are the same tag. The picker, rename, chip grouping, and duplicate
// cleanup already compare this way; analysis and filters use it too.
export function getTagIdentityKey(label: string) {
  return label.toLocaleLowerCase()
}

export function isSameTag(left: string, right: string) {
  return getTagIdentityKey(left) === getTagIdentityKey(right)
}

// Oura's tags that its app shows under another name than the export uses.
export const displayTagLabels: ReadonlyMap<string, string> = new Map([
  ["slept alone", "Sleep Solo"],
  ["sunrise exposure", "Morning Sunlight"],
  ["sunset exposure", "Evening Sunlight"]
])

const storedTagLabels = new Map(
  Array.from(displayTagLabels, ([stored, shown]) => [getTagIdentityKey(shown), stored])
)

// The label to store for a name the user typed: the existing spelling of the
// same tag, or a new one matched against Oura's own tags. A name that is only
// shown on screen leads back to the label stored under it.
export function resolveUserTagLabel(input: string, existingTags: string[]) {
  const trimmed = input.replace(/\s+/g, " ").trim()

  if (!trimmed) {
    return null
  }

  const storedLabel = storedTagLabels.get(getTagIdentityKey(trimmed))
  const existingMatch =
    existingTags.find((tag) => isSameTag(tag, trimmed)) ??
    existingTags.find((tag) => storedLabel !== undefined && isSameTag(tag, storedLabel))

  if (existingMatch ?? storedLabel) {
    return existingMatch ?? storedLabel ?? null
  }

  // Names like "_" have nothing left once Oura's prefixes are removed.
  return normalizeTagLabel(trimmed.toLowerCase()) || null
}

// The display spelling of each tag: the first spelling in entry order, the
// same choice the known-label lists make.
export function buildCanonicalTagLabels(entries: TagEntryRow[]) {
  const labels = new Map<string, string>()

  for (const entry of entries) {
    const key = getTagIdentityKey(entry.tag)

    if (!labels.has(key)) {
      labels.set(key, entry.tag)
    }
  }

  return labels
}

// Rewrites case variants ("Sauna", "sauna") to one spelling so analysis
// groups, Explore matching, and counts treat them as a single tag.
export function canonicalizeTagEntries(entries: TagEntryRow[]) {
  const labels = buildCanonicalTagLabels(entries)

  return entries.map((entry) => {
    const label = labels.get(getTagIdentityKey(entry.tag)) ?? entry.tag

    return label === entry.tag ? entry : { ...entry, tag: label }
  })
}

// Maps saved labels onto the current spelling of the same tag, dropping
// labels that no longer exist and duplicates that collapse together.
export function matchSavedTagLabels(saved: string[], available: string[]) {
  const availableByKey = new Map(
    available.map((label) => [getTagIdentityKey(label), label])
  )
  const matched: string[] = []

  for (const label of saved) {
    const current = availableByKey.get(getTagIdentityKey(label))

    if (current && !matched.includes(current)) {
      matched.push(current)
    }
  }

  return matched
}

// Applies a rename to a saved list of labels: the old tag (in any case)
// becomes the new label, and the list never holds the same tag twice.
export function renameTagInList(labels: string[], fromLabel: string, toLabel: string) {
  const renamed: string[] = []

  for (const label of labels) {
    const next = isSameTag(label, fromLabel) ? toLabel : label

    if (!renamed.some((existing) => isSameTag(existing, next))) {
      renamed.push(next)
    }
  }

  return renamed
}

// Moves saved labels onto the current display spelling of the same tag,
// keeping labels for tags not in the data (they may come back with the
// next import) and dropping case duplicates.
export function alignTagLabels(labels: string[], canonical: Map<string, string>) {
  const aligned: string[] = []

  for (const label of labels) {
    const current = canonical.get(getTagIdentityKey(label)) ?? label

    if (!aligned.some((existing) => isSameTag(existing, current))) {
      aligned.push(current)
    }
  }

  return aligned
}
