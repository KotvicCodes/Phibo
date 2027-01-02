// Explore's saved tag selections reference imported data, so the key lives
// here where both ExploreView and the local data wipe can reach it.
export const exploreTagsSettingKey = "phibo.exploreTags"
// Tags and habits the user took off the Summary page. Tag names are personal,
// so a wipe removes this list too.
export const summaryHiddenSettingKey = "phibo.summaryHidden"

// Reads a JSON string-list setting from localStorage, tolerating missing
// or malformed values. Used for saved tag selections and override lists.
export function getSavedTagList(settingKey: string): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(settingKey) ?? "[]")

    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : []
  } catch {
    return []
  }
}

// Rewrites a saved tag list in place after a rename. Used for Explore's
// selection, which is stored while ExploreView is not mounted.
export function renameSavedTagList(
  settingKey: string,
  rename: (labels: string[]) => string[]
) {
  const saved = getSavedTagList(settingKey)

  if (saved.length > 0) {
    localStorage.setItem(settingKey, JSON.stringify(rename(saved)))
  }
}
