import type { ExploreMetricKey } from "../lib/analysis/correlations"
import { db } from "../lib/db"
import { announceDataWiped } from "../lib/db/changeFeed"
import type {
  DailyMetricRow,
  DeletedTagIdRow,
  TagEntryRow
} from "../lib/db/types"
import {
  buildTagBackup,
  restoreTagBackupFile,
  TagBackupError
} from "../lib/tags/backup"
import { isSameTag, resolveUserTagLabel } from "../lib/tags/identity"
import { importPhoneFile } from "../lib/tags/phoneImport"
import { PhoneTransferError } from "../lib/tags/phoneTransfer"
import {
  deleteDuplicateTagEntries,
  findDuplicateTagEntryIds,
  renameTag,
  restoreTagEntriesExact
} from "../lib/tags/store"
import { listen, memo, type Component } from "../ui/component"
import { action, h, type Child } from "../ui/dom"
import { exploreMetricCategories } from "./exploreCharts"
import { trapFocus } from "./focusTrap"
import { formatInputDate } from "./format"
import { refreshFailedNotice } from "./importMessage"
import { addMissingExperiments, getSavedExperiments } from "./savedExperiments"
import {
  buildAllKnownTags,
  filterTagsByQuery,
  mergeDeletedRows,
  mergeTagEntries,
  type TagTimingMode
} from "./tagDays"
import { formatTagLabel, sortTagsForDisplay } from "./tagLabels"
import "./settingsView.css"

// The data tables are owned by the dashboard and changed through onChange,
// so backup restores, duplicate cleanups, and the local data wipe update
// the whole dashboard in place.
export interface SettingsViewState {
  dailyMetrics: DailyMetricRow[]
  tagEntries: TagEntryRow[]
  deletedTagRows: DeletedTagIdRow[]
  // Persisted by the dashboard so the duplicate cleanup undo survives
  // switching views and reloading the dashboard.
  lastDedupeIds: string[]
}

const countExperiments = (count: number) =>
  `${count} ${count === 1 ? "experiment" : "experiments"}`

export interface SettingsViewProps extends SettingsViewState {
  supportsApiSync: boolean
  // Analysis-shaping settings stay dashboard-owned: the dashboard restores
  // and persists them, and the analysis views consume them. This view only
  // renders the controls and reports interactions back.
  excludeUntaggedDays: boolean
  showTagCounts: boolean
  tagTimingMode: TagTimingMode
  exploreFavoriteMetrics: ExploreMetricKey[]
  exploreHiddenMetrics: ExploreMetricKey[]
  analysisDayCount: number
  excludedUntaggedDayCount: number
  updateExcludeUntaggedDays: (event: Event) => void
  updateShowTagCounts: (event: Event) => void
  updateTagTimingMode: (event: Event) => void
  cycleExploreMetricPreference: (key: ExploreMetricKey) => void
  // While an import or sync runs, deleting would race its pending write.
  // The data layer also cancels such writes, but blocking here keeps the
  // outcome obvious.
  isImportOrSyncRunning: boolean
  // Lets the dashboard reset its import messaging after a local data wipe.
  onDataDeleted: () => void
  // Lets the dashboard rewrite settings that store tag labels, like the
  // Optimal overrides and the Tags view filter selections.
  onTagRenamed: (fromLabel: string, toLabel: string) => void
  // Reads the stored data again after a restore or phone import.
  reloadData: () => Promise<void>
  onChange: (patch: Partial<SettingsViewState>) => void
}

export function createSettingsView(
  initialProps: SettingsViewProps,
  invalidate: () => void
): Component<SettingsViewProps> {
  let props = initialProps
  let tagBackupMessage = ""
  let isRestoringTagBackup = false
  let phoneCode = ""
  let phoneMessage = ""
  let isImportingPhoneTags = false
  let renameTargetTag = ""
  let renameInput = ""
  let renameMessage = ""
  // Distinguishes a rejected rename from a successful one so the two do not
  // share the same neutral styling in the popup.
  let renameError = false
  let isRenamingTag = false
  // The tag that already uses the typed name, offered for merging.
  let mergeTargetTag = ""
  let isRenameModalOpen = false
  let renameSearch = ""
  let isDedupeConfirmOpen = false
  let isDeduping = false
  let dedupeMessage = ""
  let dedupeDialog: HTMLElement | null = null
  let dedupeActions: HTMLElement | null = null
  let dedupeFocusFrame = 0
  let deleteDataArmed = false
  let isDeletingData = false
  let deleteDataMessage = ""

  // The loaded arrays leave out rows with invalid dates, but those rows are
  // still stored: they must stay deletable and exportable. So availability
  // also checks what is actually in storage, refreshed whenever the loaded
  // data changes.
  let hasStoredRows = false
  let hasStoredTags = false

  // Derived values the handlers read, refreshed on every render.
  let duplicateTagIds: string[] = []
  let allKnownTags: string[] = []

  // Works like a two-way binding: the local copy updates at once and the
  // dashboard hears about it.
  function set(patch: Partial<SettingsViewState>) {
    props = { ...props, ...patch }
    props.onChange(patch)
    invalidate()
  }

  const refreshStoredRowState = memo(
    (_metrics: DailyMetricRow[], _entries: TagEntryRow[], _deleted: DeletedTagIdRow[]) => {
      void (async () => {
        try {
          const [metricCount, tagCount, runCount, deletedCount] = await Promise.all([
            db.dailyMetrics.count(),
            db.tagEntries.count(),
            db.importRuns.count(),
            db.deletedTagIds.count()
          ])
          hasStoredRows = metricCount + tagCount + runCount + deletedCount > 0
          hasStoredTags = tagCount + deletedCount > 0
          invalidate()
        } catch {
          // Counting is only a fallback; the loaded arrays still decide.
        }
      })()
    }
  )
  const getDuplicateTagIds = memo(findDuplicateTagEntryIds)
  // Every label ever seen, including fully deleted ones, so a tag whose
  // last instance is crossed out can still be renamed.
  const getAllKnownTags = memo(
    (entries: TagEntryRow[], deletedRows: DeletedTagIdRow[]) =>
      sortTagsForDisplay(buildAllKnownTags(entries, deletedRows))
  )
  const getFilteredRenameTags = memo(filterTagsByQuery)

  // The data is already saved when this runs, so a failure is only a notice
  // next to the result, never the result itself.
  async function reloadAfterSaving() {
    try {
      await props.reloadData()
      return ""
    } catch {
      return refreshFailedNotice
    }
  }

  async function downloadTagBackup() {
    // One transaction, so a tag that another tab deletes or restores meanwhile
    // cannot be missing from both lists.
    const [allTagEntries, allDeletedTagIds] = await db.transaction(
      "r",
      ["tagEntries", "deletedTagIds"],
      (tx) => Promise.all([tx.tagEntries.getAllByIndex("date"), tx.deletedTagIds.toArray()])
    )
    const backup = buildTagBackup(
      allTagEntries,
      allDeletedTagIds,
      getSavedExperiments()
    )
    const blob = new Blob([JSON.stringify(backup, null, 2)], {
      type: "application/json"
    })
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")

    link.href = url
    link.download = `phibo-tags-${formatInputDate(new Date())}.json`
    link.click()
    // The browser reads the blob after click() returns, so revoking right
    // away can abort the download. Release it once the download has had
    // time to start.
    setTimeout(() => URL.revokeObjectURL(url), 60_000)

    return allTagEntries.length
  }

  async function exportTagBackup() {
    try {
      const count = await downloadTagBackup()
      const experiments = getSavedExperiments().length

      tagBackupMessage = `Started a download of ${count} tag entries${
        experiments > 0 ? ` and ${countExperiments(experiments)}` : ""
      }.`
    } catch {
      tagBackupMessage = "Could not export the tag backup. Try again."
    }

    invalidate()
  }

  async function handleTagBackupFile(event: Event) {
    const input = event.currentTarget

    if (!(input instanceof HTMLInputElement)) {
      return
    }

    const file = input.files?.[0]

    // Allow picking the same file again after a failed attempt.
    input.value = ""

    if (!file) {
      return
    }

    isRestoringTagBackup = true
    invalidate()

    try {
      const { invalidRows, addedExperiments, ...result } = await restoreTagBackupFile(
        file,
        addMissingExperiments
      )

      const parts = [
        `Restored ${result.added} tags`,
        `took renames and notes for ${result.updated}`,
        `skipped ${result.skipped} already present`,
        `applied ${result.deleted} deletions`
      ]

      if (addedExperiments > 0) {
        parts.push(`added ${countExperiments(addedExperiments)}`)
      }

      if (invalidRows > 0) {
        parts.push(`ignored ${invalidRows} invalid rows`)
      }

      tagBackupMessage = `${parts.join(", ")}.${await reloadAfterSaving()}`
    } catch (error) {
      tagBackupMessage =
        error instanceof TagBackupError
          ? error.message
          : "Could not restore that backup file."
    } finally {
      isRestoringTagBackup = false
      invalidate()
    }
  }

  async function handlePhoneFile(event: Event) {
    const input = event.currentTarget as HTMLInputElement
    const file = input.files?.[0]

    // Allow picking the same file again after a wrong code.
    input.value = ""

    if (!file) {
      return
    }

    isImportingPhoneTags = true
    phoneMessage = ""
    invalidate()

    try {
      const result = await importPhoneFile(file, phoneCode)

      phoneCode = ""
      phoneMessage = `Added ${result.added} tags, removed ${result.removed}, updated notes on ${result.updatedNotes} days.${
        result.keptNotes > 0
          ? ` Kept your own note from this computer on ${result.keptNotes} days.`
          : ""
      }${
        result.keptTags > 0
          ? ` Kept ${result.keptTags} tags you removed on the phone, because they hold a note you edited here.`
          : ""
      }${await reloadAfterSaving()}`
    } catch (error) {
      phoneMessage =
        error instanceof PhoneTransferError
          ? error.message
          : "Could not import that phone file."
    } finally {
      isImportingPhoneTags = false
      invalidate()
    }
  }

  function openRenameModal() {
    isRenameModalOpen = true
    renameSearch = ""
    renameTargetTag = ""
    renameInput = ""
    clearRenameMessage()
  }

  function clearRenameMessage() {
    renameMessage = ""
    renameError = false
    mergeTargetTag = ""
  }

  function closeRenameModal() {
    if (isRenamingTag) {
      return
    }

    isRenameModalOpen = false
  }

  function handleRenameBackdropClick(event: MouseEvent) {
    if (event.target === event.currentTarget) {
      closeRenameModal()
    }
  }

  // Clicking a chip toggles it off if it is already the target, otherwise
  // picks it and pre-fills the input with its current label.
  function selectRenameChip(tag: string) {
    if (isRenamingTag) return

    if (renameTargetTag === tag) {
      renameTargetTag = ""
      renameInput = ""
    } else {
      renameTargetTag = tag
      renameInput = tag
    }

    clearRenameMessage()
  }

  async function applyTagRename(event: SubmitEvent) {
    event.preventDefault()

    if (!renameTargetTag || isRenamingTag) {
      return
    }

    mergeTargetTag = ""
    const trimmed = renameInput.replace(/\s+/g, " ").trim()

    if (!trimmed) {
      renameMessage = "Type a new tag name first."
      renameError = true
      return
    }

    // A case-only change keeps the typed casing; anything else adopts an
    // existing label's casing or canonicalizes like the tag picker does.
    const label =
      trimmed.toLocaleLowerCase() === renameTargetTag.toLocaleLowerCase()
        ? trimmed
        : resolveUserTagLabel(trimmed, allKnownTags)

    if (!label) {
      renameMessage = "Type a new tag name first."
      renameError = true
      return
    }

    if (label === renameTargetTag) {
      renameMessage = "That is already the tag's name."
      renameError = true
      return
    }

    // Renaming back cannot separate two merged tags, so a name that is taken
    // needs a second, explicit click.
    const takenBy = allKnownTags.find(
      (tag) => isSameTag(tag, label) && !isSameTag(tag, renameTargetTag)
    )

    if (takenBy) {
      renameMessage = `Another tag already uses that name. You can merge the two into ${formatTagLabel(takenBy)}, but renaming cannot separate them again.`
      renameError = true
      mergeTargetTag = takenBy
      return
    }

    await saveTagRename(label)
  }

  async function saveTagRename(label: string) {
    const sourceLabel = renameTargetTag
    isRenamingTag = true

    try {
      const { entries, tombstones } = await renameTag(sourceLabel, label)

      props.onTagRenamed(sourceLabel, label)
      set({
        tagEntries: mergeTagEntries(props.tagEntries, entries),
        deletedTagRows: mergeDeletedRows(props.deletedTagRows, tombstones)
      })
      clearRenameMessage()
      renameMessage = `Renamed ${entries.length} entries to ${formatTagLabel(label)}. New imports use this name too.`
      renameTargetTag = ""
      renameInput = ""
    } catch {
      renameMessage = "Could not rename that tag. Try again."
      renameError = true
    } finally {
      isRenamingTag = false
      invalidate()
    }
  }

  function openDedupeConfirm() {
    isDedupeConfirmOpen = true
    dedupeMessage = ""
  }

  function closeDedupeConfirm() {
    isDedupeConfirmOpen = false
  }

  function handleDedupeBackdropClick(event: MouseEvent) {
    if (event.target === event.currentTarget && !isDeduping) {
      closeDedupeConfirm()
    }
  }

  const stopKeydown = listen(window, "keydown", (event) => {
    if (event.key === "Escape" && isDedupeConfirmOpen && !isDeduping) {
      closeDedupeConfirm()
      invalidate()
    }

    if (event.key === "Escape" && isRenameModalOpen && !isRenamingTag) {
      closeRenameModal()
      invalidate()
    }
  })

  async function confirmRemoveDuplicates(withBackup: boolean) {
    if (isDeduping) return
    const confirmedDuplicateIds = [...duplicateTagIds]
    // Every control in the dialog is disabled during the wait. Focus moves to
    // the dialog first, or it would fall out to the page behind.
    dedupeDialog?.focus()
    isDeduping = true

    try {
      // Start the backup download before touching anything. If building it
      // fails, stop. A started download cannot be confirmed as saved (the
      // user can cancel a Save As prompt), so the Undo journal below, kept
      // in the tombstones, is the guaranteed way back.
      if (withBackup) {
        try {
          await downloadTagBackup()
        } catch {
          dedupeMessage = "Could not save the backup, so nothing was removed."
          return
        }
      }

      const { tombstones } = await deleteDuplicateTagEntries(confirmedDuplicateIds)
      const removedIds = new Set(tombstones.map((row) => row.id))
      const backupText = withBackup ? "Started a tag backup download. " : ""

      if (removedIds.size === 0) {
        // Another tab changed the tags, so the list here is out of date.
        const notice = await reloadAfterSaving()

        dedupeMessage = `${backupText}No duplicates were left to remove.${notice}`
        return
      }

      set({
        tagEntries: props.tagEntries.filter(
          (entry) => !removedIds.has(entry.id)
        ),
        deletedTagRows: mergeDeletedRows(props.deletedTagRows, tombstones),
        lastDedupeIds: [...removedIds]
      })
      dedupeMessage = `${backupText}Removed ${removedIds.size} duplicate tag entries. ${
        withBackup ? "Check that the file saved. " : ""
      }Undo works until the next cleanup.`
    } catch {
      dedupeMessage = "Could not remove duplicates. Try again."
    } finally {
      isDeduping = false
      isDedupeConfirmOpen = false
      invalidate()
      focusAfterDedupe()
    }
  }

  // The button that opened the dialog is disabled once no duplicates are
  // left, so focus goes to what took its place: Undo, or the next control.
  function focusAfterDedupe() {
    cancelAnimationFrame(dedupeFocusFrame)
    dedupeFocusFrame = requestAnimationFrame(() => {
      if (document.activeElement === document.body || !document.activeElement) {
        const enabled = "button:not(:disabled), input:not(:disabled)"
        const target =
          dedupeActions?.querySelector<HTMLElement>(enabled) ??
          dedupeActions?.closest("section")?.querySelector<HTMLElement>(enabled)

        target?.focus()
      }
    })
  }

  async function undoRemoveDuplicates() {
    if (props.lastDedupeIds.length === 0) {
      return
    }

    isDeduping = true

    try {
      const result = await restoreTagEntriesExact(props.lastDedupeIds)
      const removedTombstoneIds = new Set(result.removedTombstoneIds)

      set({
        deletedTagRows: props.deletedTagRows.filter(
          (row) => !removedTombstoneIds.has(row.id)
        ),
        tagEntries: mergeTagEntries(props.tagEntries, result.restoredEntries),
        lastDedupeIds: []
      })
      dedupeMessage = `Restored ${result.restoredEntries.length} duplicate tag entries.`
    } catch {
      dedupeMessage = "Could not undo the removal. Try again."
    } finally {
      isDeduping = false
      invalidate()
    }
  }

  async function deleteAllLocalData() {
    if (props.isImportOrSyncRunning) {
      return
    }

    if (!deleteDataArmed) {
      deleteDataArmed = true
      deleteDataMessage =
        "This permanently deletes all imported days, tags, experiments, and import history from this device. Click Confirm delete to continue."
      return
    }

    isDeletingData = true

    try {
      await db.transaction(
        "rw",
        ["dailyMetrics", "tagEntries", "deletedTagIds", "importRuns"],
        async (tx) => {
          await tx.dailyMetrics.clear()
          await tx.tagEntries.clear()
          await tx.deletedTagIds.clear()
          await tx.importRuns.clear()
        }
      )
      announceDataWiped()

      hasStoredRows = false
      hasStoredTags = false
      set({
        dailyMetrics: [],
        tagEntries: [],
        deletedTagRows: [],
        // The wiped tombstones took the undo's restore data with them.
        lastDedupeIds: []
      })
      props.onDataDeleted()
      deleteDataMessage = "All imported Oura data was deleted from this device."
    } catch {
      deleteDataMessage = "Could not delete local data. Try again."
    } finally {
      deleteDataArmed = false
      isDeletingData = false
      invalidate()
    }
  }

  function cancelDeleteData() {
    deleteDataArmed = false
    deleteDataMessage = ""
  }

  function settingText(title: string, ...body: Child[]) {
    return h("div", null, h("strong", null, title), " ", ...body)
  }

  function metricPreferences() {
    return h(
      "div",
      { class: "settings-metric-preferences" },
      exploreMetricCategories.map((group) =>
        h(
          "div",
          { class: "settings-metric-preference-group" },
          h("h4", null, group.category),
          " ",
          h(
            "div",
            { class: "settings-metric-preference-chips" },
            group.metrics.map((metric) => {
              const isFavorite = props.exploreFavoriteMetrics.includes(
                metric.key
              )
              const isHidden = props.exploreHiddenMetrics.includes(metric.key)
              const state = isFavorite
                ? "favorite"
                : isHidden
                  ? "hidden"
                  : "normal"

              return h(
                "button",
                {
                  type: "button",
                  class: {
                    "settings-favorite": isFavorite,
                    "settings-hidden-metric": isHidden
                  },
                  "aria-label": `${metric.label}: ${state}`,
                  title: `${metric.label}: ${state}`,
                  on: {
                    click: () => props.cycleExploreMetricPreference(metric.key)
                  }
                },
                isFavorite && "★",
                " ",
                metric.label
              )
            })
          )
        )
      )
    )
  }

  function timingOption(
    value: TagTimingMode,
    title: string,
    description: string
  ) {
    return h(
      "label",
      { class: "settings-option" },
      h("input", {
        type: "radio",
        name: "tagTimingMode",
        value,
        checked: props.tagTimingMode === value,
        on: { change: props.updateTagTimingMode }
      }),
      " ",
      h(
        "span",
        null,
        h("strong", null, title),
        " ",
        h("small", null, description)
      )
    )
  }

  function dedupeModal(): Child {
    return h(
      "div",
      {
        class: "tag-picker-backdrop",
        role: "presentation",
        on: { click: handleDedupeBackdropClick }
      },
      h(
        "section",
        {
          class: "settings-confirm-modal",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": "Remove duplicate tags",
          tabindex: "-1",
          ref: (node) => (dedupeDialog = node as HTMLElement | null),
          use: [action(trapFocus)]
        },
        h(
          "h2",
          null,
          `Remove ${duplicateTagIds.length} duplicate tag entries?`
        ),
        " ",
        h(
          "p",
          null,
          "This keeps one of each tag per day, and copies that hold their own note. Undo restores the removed entries until the next cleanup, also after a reload. A backup is an extra copy in a small file you can restore later; Phibo starts the download but cannot confirm the file was saved."
        ),
        " ",
        h(
          "div",
          { class: "settings-confirm-modal-actions" },
          h(
            "button",
            {
              type: "button",
              class: "settings-confirm-button settings-primary",
              disabled: isDeduping,
              on: { click: () => confirmRemoveDuplicates(true) }
            },
            isDeduping ? "Working" : "Download backup, then remove"
          ),
          " ",
          h(
            "button",
            {
              type: "button",
              class: "settings-confirm-button settings-danger",
              disabled: isDeduping,
              on: { click: () => confirmRemoveDuplicates(false) }
            },
            "Remove without a backup"
          ),
          " ",
          h(
            "button",
            {
              type: "button",
              class: "settings-confirm-button settings-ghost",
              disabled: isDeduping,
              on: { click: closeDedupeConfirm }
            },
            "Never mind"
          )
        )
      )
    )
  }

  function renameModal(): Child {
    const filteredRenameTags = getFilteredRenameTags(allKnownTags, renameSearch)

    return h(
      "div",
      {
        class: "tag-picker-backdrop",
        role: "presentation",
        on: { click: handleRenameBackdropClick }
      },
      h(
        "section",
        {
          class: "settings-rename-modal",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": "Rename tags",
          use: [action(trapFocus)]
        },
        h(
          "div",
          { class: "settings-rename-modal-head" },
          h("h2", null, "Rename tags"),
          " ",
          h(
            "button",
            {
              type: "button",
              class: "settings-rename-modal-close",
              "aria-label": "Close",
              on: { click: closeRenameModal }
            },
            "×"
          )
        ),
        " ",
        h(
          "p",
          { class: "settings-rename-modal-hint" },
          "Pick a tag, then type its new name. Later imports use the new name too."
        ),
        " ",
        h("input", {
          class: "tag-search",
          type: "search",
          placeholder: "Search tags",
          "aria-label": "Search tags",
          value: renameSearch,
          on: {
            input: (event) =>
              (renameSearch = (event.currentTarget as HTMLInputElement).value)
          }
        }),
        " ",
        h(
          "div",
          { class: "settings-rename-modal-tags tag-picker" },
          filteredRenameTags.length > 0
            ? filteredRenameTags.map((tag) =>
                h(
                  "button",
                  {
                    key: tag,
                    type: "button",
                    class: { active: renameTargetTag === tag },
                    disabled: isRenamingTag,
                    on: { click: () => selectRenameChip(tag) }
                  },
                  formatTagLabel(tag)
                )
              )
            : h("p", { class: "empty-state" }, "No tags match your search.")
        ),
        " ",
        renameMessage &&
          h(
            "p",
            {
              class: [
                "settings-tag-backup-message",
                { "settings-is-error": renameError }
              ],
              role: "status"
            },
            renameMessage
          ),
        " ",
        renameTargetTag &&
          h(
            "form",
            {
              class: "settings-rename-modal-form",
              on: { submit: applyTagRename }
            },
            h("input", {
              type: "text",
              "aria-label": "New tag name",
              disabled: isRenamingTag,
              placeholder: "New name",
              value: renameInput,
              on: {
                input: (event) => {
                  renameInput = (event.currentTarget as HTMLInputElement).value
                  if (mergeTargetTag) clearRenameMessage()
                }
              }
            }),
            " ",
            h(
              "button",
              { type: "submit", disabled: isRenamingTag },
              isRenamingTag ? "Renaming" : "Rename"
            ),
            " ",
            mergeTargetTag &&
              h(
                "button",
                {
                  type: "button",
                  disabled: isRenamingTag,
                  on: { click: () => saveTagRename(mergeTargetTag) }
                },
                "Merge"
              )
          )
      )
    )
  }

  function render(): Child {
    refreshStoredRowState(props.dailyMetrics, props.tagEntries, props.deletedTagRows)

    const hasExperiments = getSavedExperiments().length > 0
    const hasLocalData =
      props.dailyMetrics.length > 0 || props.tagEntries.length > 0 ||
      props.deletedTagRows.length > 0 || hasStoredRows || hasExperiments
    const hasExportableTags =
      props.tagEntries.length > 0 ||
      props.deletedTagRows.length > 0 ||
      hasStoredTags

    duplicateTagIds = getDuplicateTagIds(props.tagEntries)
    allKnownTags = getAllKnownTags(props.tagEntries, props.deletedTagRows)

    return h(
      "section",
      { class: "settings-workspace" },
      h(
        "div",
        { class: "settings-panel" },
        h(
          "div",
          { class: "panel-heading" },
          h(
            "div",
            null,
            h("p", { class: "section-kicker" }, "Settings"),
            " ",
            h("h2", null, "Analysis sample")
          )
        ),
        " ",
        h(
          "label",
          { class: "settings-row" },
          settingText(
            "Ignore days without tags",
            h(
              "p",
              null,
              "Exclude days that have no Oura tags from Insights and Explore comparisons."
            )
          ),
          " ",
          h("input", {
            type: "checkbox",
            checked: props.excludeUntaggedDays,
            on: { change: props.updateExcludeUntaggedDays }
          })
        ),
        " ",
        h(
          "label",
          { class: "settings-row" },
          settingText(
            "Show tag night counts",
            h(
              "p",
              null,
              "Display how many tagged nights each tag has next to it in the Explore tag list."
            )
          ),
          " ",
          h("input", {
            type: "checkbox",
            checked: props.showTagCounts,
            on: { change: props.updateShowTagCounts }
          })
        ),
        " ",
        h(
          "div",
          { class: "settings-row settings-metric-preferences-setting" },
          settingText(
            "Explore metrics",
            h(
              "p",
              null,
              "Click a metric to cycle its place in the Explore metric pickers: normal, favorite (pinned in a Favorites group on top), or hidden (left out of the pickers entirely)."
            ),
            " ",
            metricPreferences()
          )
        ),
        " ",
        h(
          "div",
          { class: "settings-row settings-tag-timing-setting" },
          settingText(
            "Tag timing",
            h(
              "p",
              null,
              "Oura sleep dates usually refer to the morning the night ended. If you tag the next morning, keep Morning tagging. If you tag during the day before sleep, choose Same-day tagging. Either way, Phibo compares a tag with that night, and with the activity, stress, and recovery time of the day before it."
            )
          ),
          " ",
          h(
            "div",
            {
              class: "settings-options",
              role: "radiogroup",
              "aria-label": "Tag timing"
            },
            timingOption(
              "morning",
              "Morning tagging",
              "I add tags the next morning. Tags stay on the same Oura date."
            ),
            " ",
            timingOption(
              "sameDay",
              "Same-day tagging",
              "I add tags during the day. Tags apply to the following Oura sleep date."
            )
          )
        ),
        " ",
        h(
          "div",
          { class: "settings-row settings-tag-backup-setting" },
          settingText(
            "Tag backup",
            h(
              "p",
              null,
              "Save all tags, tag deletions, and experiments to a JSON file on this device, or restore a previous backup, before or after an import. Restoring keeps the changes you made here."
            ),
            " ",
            tagBackupMessage &&
              h(
                "p",
                { class: "settings-tag-backup-message", role: "status" },
                tagBackupMessage
              )
          ),
          " ",
          h(
            "div",
            { class: "settings-tag-backup-actions" },
            h(
              "button",
              {
                type: "button",
                class: "settings-tag-backup-button",
                disabled: !hasExportableTags && !hasExperiments,
                on: { click: exportTagBackup }
              },
              hasExportableTags
                ? "Export tags"
                : hasExperiments
                  ? "Export experiments"
                  : "No tags yet"
            ),
            " ",
            h(
              "label",
              {
                class: [
                  "settings-tag-backup-button",
                  { "settings-disabled": isRestoringTagBackup }
                ]
              },
              isRestoringTagBackup ? "Restoring" : "Restore tags",
              " ",
              h("input", {
                type: "file",
                accept: ".json,application/json",
                disabled: isRestoringTagBackup,
                on: { change: handleTagBackupFile }
              })
            )
          )
        ),
        " ",
        h(
          "div",
          { class: "settings-row settings-tag-backup-setting" },
          settingText(
            "Tags from your phone",
            h(
              "p",
              null,
              "In the Phibo phone app, save a file for your computer. Enter the code it shows, then choose the file. You can import again at any time without creating duplicates."
            ),
            " ",
            phoneMessage &&
              h(
                "p",
                { class: "settings-tag-backup-message", role: "status" },
                phoneMessage
              )
          ),
          " ",
          h(
            "div",
            { class: "settings-tag-backup-actions" },
            h("input", {
              type: "text",
              class: "settings-phone-code",
              "aria-label": "Code from the phone app",
              autocapitalize: "characters",
              autocomplete: "off",
              placeholder: "XXXX-XXXX-XXXX-XXXX",
              spellcheck: "false",
              value: phoneCode,
              disabled: isImportingPhoneTags,
              on: {
                input: (event) => {
                  phoneCode = (event.currentTarget as HTMLInputElement).value
                }
              }
            }),
            " ",
            h(
              "label",
              {
                class: [
                  "settings-tag-backup-button",
                  { "settings-disabled": isImportingPhoneTags || !phoneCode.trim() }
                ]
              },
              isImportingPhoneTags ? "Importing" : "Choose phone file",
              " ",
              h("input", {
                type: "file",
                "aria-label": "Phone file",
                disabled: isImportingPhoneTags || !phoneCode.trim(),
                on: { change: handlePhoneFile }
              })
            )
          )
        ),
        " ",
        h(
          "div",
          { class: "settings-row settings-rename-tag-setting" },
          settingText(
            "Rename tags",
            h(
              "p",
              null,
              "Renames a tag everywhere, including crossed-out entries and later imports. Type the name of another tag to merge the two."
            )
          ),
          " ",
          h(
            "div",
            { class: "settings-delete-data-actions" },
            h(
              "button",
              {
                type: "button",
                class: "settings-delete-data-button",
                disabled: allKnownTags.length === 0,
                on: { click: openRenameModal }
              },
              allKnownTags.length === 0 ? "No tags" : "Rename tags"
            )
          )
        ),
        " ",
        h(
          "div",
          { class: "settings-row settings-dedupe-setting" },
          settingText(
            "Remove duplicate tags",
            h(
              "p",
              null,
              "Delete extra copies when the same tag appears several times on one day, keeping one of each. Leave duplicates alone if you log the same tag repeatedly on purpose, for example to track times. Removed copies stay removed after a re-import."
            ),
            " ",
            dedupeMessage &&
              h(
                "p",
                { class: "settings-delete-data-message", role: "status" },
                dedupeMessage
              )
          ),
          " ",
          h(
            "div",
            {
              class: "settings-delete-data-actions",
              ref: (node) => (dedupeActions = node as HTMLElement | null)
            },
            h(
              "button",
              {
                type: "button",
                class: "settings-delete-data-button",
                disabled: isDeduping || duplicateTagIds.length === 0,
                on: { click: openDedupeConfirm }
              },
              isDeduping
                ? "Removing"
                : duplicateTagIds.length === 0
                  ? "No duplicates"
                  : `Remove ${duplicateTagIds.length} duplicates`
            ),
            " ",
            props.lastDedupeIds.length > 0 &&
              !isDeduping &&
              h(
                "button",
                {
                  type: "button",
                  class: "settings-delete-data-cancel",
                  on: { click: undoRemoveDuplicates }
                },
                "Undo"
              )
          )
        ),
        " ",
        h(
          "div",
          { class: "settings-summary" },
          h("span", null, "Current sample"),
          " ",
          h(
            "strong",
            null,
            `${props.analysisDayCount} of ${props.analysisDayCount + props.excludedUntaggedDayCount} days`
          ),
          " ",
          h(
            "p",
            null,
            props.excludeUntaggedDays
              ? `${props.excludedUntaggedDayCount} untagged days excluded.`
              : "All imported days included."
          )
        ),
        " ",
        h(
          "div",
          { class: "settings-row settings-delete-data-setting" },
          settingText(
            "Delete local data",
            h(
              "p",
              null,
              "Permanently remove all imported days, tags, experiments, and import history from this device, along with tag-based settings like Optimal overrides and saved tag selections. ",
              props.supportsApiSync && "A saved Oura key is not affected. ",
              "Use this to start fresh before re-importing an export."
            ),
            " ",
            deleteDataMessage &&
              h(
                "p",
                { class: "settings-delete-data-message", role: "status" },
                deleteDataMessage
              )
          ),
          " ",
          h(
            "div",
            { class: "settings-delete-data-actions" },
            h(
              "button",
              {
                type: "button",
                class: [
                  "settings-delete-data-button",
                  { "settings-armed": deleteDataArmed }
                ],
                disabled:
                  isDeletingData ||
                  !hasLocalData ||
                  props.isImportOrSyncRunning,
                on: { click: deleteAllLocalData }
              },
              isDeletingData
                ? "Deleting"
                : props.isImportOrSyncRunning
                  ? "Wait for import"
                  : deleteDataArmed
                    ? "Confirm delete"
                    : hasLocalData
                      ? "Delete local data"
                      : "No local data"
            ),
            " ",
            deleteDataArmed &&
              !isDeletingData &&
              h(
                "button",
                {
                  type: "button",
                  class: "settings-delete-data-cancel",
                  on: { click: cancelDeleteData }
                },
                "Cancel"
              )
          )
        )
      ),
      " ",
      isDedupeConfirmOpen && dedupeModal(),
      " ",
      isRenameModalOpen && renameModal()
    )
  }

  return {
    update(next) {
      props = next
    },
    render,
    destroy() {
      stopKeydown()
      cancelAnimationFrame(dedupeFocusFrame)
    }
  }
}
