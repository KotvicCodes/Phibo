import logoUrl from "../../assets/phibo-mark.svg"
import {
  exploreMetricDefinitions,
  getAvailableTags,
  getTagNightCounts,
  withDerivedMetricFields,
  type ExploreMetricCategory,
  type ExploreMetricKey
} from "../lib/analysis/correlations"
import { db } from "../lib/db"
import { onExternalDataChange } from "../lib/db/changeFeed"
import {
  loadStoredDailyMetrics,
  loadStoredTagEntries
} from "../lib/db/loaders"
import type {
  AuthTokenRow,
  DailyMetricRow,
  DeletedTagIdRow,
  TagEntryRow
} from "../lib/db/types"
import { OuraApiError } from "../lib/oura/client"
import {
  authorizeWithOura,
  buildOAuthConnection,
  getFreshConnection,
  getOuraRedirectUri,
  isOAuthConnection
} from "../lib/oura/connection"
import {
  getSafeImportErrorMessage,
  importOuraFiles
} from "../lib/oura/import"
import { ImportRunCancelledError } from "../lib/oura/importRun"
import { OuraAuthError } from "../lib/oura/oauth"
import { syncOuraRange } from "../lib/oura/sync"
import { renameTagInList } from "../lib/tags/identity"
import { memo, type Component } from "../ui/component"
import { h, type Child, type VElement } from "../ui/dom"
import {
  getVisibleExploreMetricKeys,
  normalizeHiddenExploreMetrics
} from "./exploreCharts"
import { createExploreView } from "./exploreView"
import { daysAgo, formatInputDate } from "./format"
import { createImportModal, type ImportModalProps } from "./importModal"
import { createInsightsView } from "./insightsView"
import {
  clearOptimalOverrides,
  renameOptimalOverrideTags
} from "./optimalOverrides"
import { createOptimalView } from "./optimalView"
import { createSettingsView } from "./settingsView"
import { exploreTagsSettingKey, renameSavedTagList } from "./storedSettings"
import {
  getEffectiveTagEntries,
  getTaggedMetricDates,
  reconcileSessionDeletedRows,
  reconcileTagFilter,
  type TagTimingMode
} from "./tagDays"
import { sortTagsForDisplay, type TagSortMode } from "./tagLabels"
import { createTagsView } from "./tagsView"
import "./dashboardPage.css"

function isElement(child: Child): child is VElement {
  return typeof child === "object" && child !== null && !Array.isArray(child) && child.kind === "element"
}

type DashboardView = "explore" | "insights" | "optimal" | "tags" | "settings"

const activeViewSettingKey = "phibo.activeView"
const tagSortModeSettingKey = "phibo.tagSortMode"
const excludeUntaggedDaysSettingKey = "phibo.excludeUntaggedDays"
const tagTimingModeSettingKey = "phibo.tagTimingMode"
const showTagCountsSettingKey = "phibo.showTagCounts"
const exploreFavoriteMetricsSettingKey = "phibo.exploreFavoriteMetrics"
const exploreHiddenMetricsSettingKey = "phibo.exploreHiddenMetrics"
const lastDedupeIdsSettingKey = "phibo.lastDedupeIds"

const viewTabs: { id: DashboardView; label: string }[] = [
  { id: "insights", label: "Insights" },
  { id: "explore", label: "Explore" },
  { id: "optimal", label: "Optimal" },
  { id: "tags", label: "Tags" },
  { id: "settings", label: "Settings" }
]

// The open view: one component instance, replaced when the view changes or
// a wipe in another tab resets the data.
interface ActiveView {
  key: string
  component: Component<never>
}

export function createDashboardPage(
  _props: Record<string, never>,
  invalidate: () => void
): Component<Record<string, never>> {
  let ouraClientId = ""
  let ouraClientSecret = ""
  let activeView: DashboardView = "insights"
  let tagSortMode: TagSortMode = "alpha"
  let excludeUntaggedDays = true
  let showTagCounts = false
  let dailyMetrics: DailyMetricRow[] = []
  let endDate = formatInputDate(new Date())
  let importMessage = "Import your Oura personal data export to begin."
  let isImportModalOpen = false
  let isSyncing = false
  let isImporting = false
  let isEditingToken = false
  let savedOuraToken: AuthTokenRow | null = null
  let exploreFavoriteMetrics: ExploreMetricKey[] = []
  let exploreHiddenMetrics: ExploreMetricKey[] = []
  let startDate = formatInputDate(daysAgo(30))
  let syncMessage = "Connect Oura or import an export to begin."
  let tagTimingMode: TagTimingMode = "morning"
  let tagEntries: TagEntryRow[] = []
  let tagsViewDate = formatInputDate(new Date())
  let tagsFilterSearch = ""
  let tagsFilterTags: string[] = []
  let deletedTagRows: DeletedTagIdRow[] = []
  // Deletions made during this session, for every tag source. Crossed-out
  // chips render from this list only, so they disappear on the next load
  // while Oura tombstones keep guarding re-imports invisibly. Lives here so
  // the chips survive switching views. Not persisted.
  let sessionDeletedTagRows: DeletedTagIdRow[] = []
  // Ids of the tombstones written by the last cleanup run; persisted so the
  // undo offer survives closing or reloading the dashboard.
  let lastDedupeIds: string[] = []
  // In-view selections that live here only so they survive switching views,
  // like the Tags view selection does. Not persisted.
  let selectedExploreDate = ""
  let hoveredExploreDate = ""
  let openExploreImpactCategories: ExploreMetricCategory[] = []
  let selectedInsightKey = ""
  // Bumped by a wipe in another tab to remount the open view.
  let dataResetCount = 0
  // Explore selections and the undo ids are saved on every change, so
  // restoring must finish first or the initial defaults would overwrite the
  // stored values.
  let exploreSettingsRestored = false
  let dedupeUndoRestored = false
  // Set once the stored tags have been read, so a view can tell an empty
  // tag list from one that has not loaded yet.
  let tagsLoaded = false

  let importModal: Component<ImportModalProps> | null = null
  let currentView: ActiveView | null = null

  const getEffectiveEntries = memo(getEffectiveTagEntries)
  const getTaggedDates = memo(getTaggedMetricDates)
  const getAnalysisDailyMetrics = memo(
    (metrics: DailyMetricRow[], exclude: boolean, tagged: Set<string>) =>
      exclude ? metrics.filter((day) => tagged.has(day.date)) : metrics
  )
  const getAvailableTagList = memo((entries: TagEntryRow[]) =>
    sortTagsForDisplay(getAvailableTags(entries))
  )
  const getNightCounts = memo(getTagNightCounts)
  const saveExploreMetricSettings = memo(
    (favorites: ExploreMetricKey[], hidden: ExploreMetricKey[]) => {
      localStorage.setItem(
        exploreFavoriteMetricsSettingKey,
        JSON.stringify(favorites)
      )
      localStorage.setItem(
        exploreHiddenMetricsSettingKey,
        JSON.stringify(hidden)
      )
    }
  )
  const saveDedupeIds = memo((ids: string[]) => {
    if (ids.length > 0) {
      localStorage.setItem(lastDedupeIdsSettingKey, JSON.stringify(ids))
    } else {
      localStorage.removeItem(lastDedupeIdsSettingKey)
    }
  })

  function getSavedMetricList(settingKey: string): ExploreMetricKey[] {
    try {
      const parsed = JSON.parse(localStorage.getItem(settingKey) ?? "[]")

      return Array.isArray(parsed)
        ? parsed.filter((key): key is ExploreMetricKey =>
            exploreMetricDefinitions.some(
              (definition) => definition.key === key
            )
          )
        : []
    } catch {
      return []
    }
  }

  // Each click cycles a metric through normal, favorite, and hidden.
  function cycleExploreMetricPreference(key: ExploreMetricKey) {
    if (exploreFavoriteMetrics.includes(key)) {
      // Explore needs at least one metric for its axes, so the last
      // visible metric goes back to normal instead of hidden.
      if (
        getVisibleExploreMetricKeys(exploreHiddenMetrics, []).length <= 1
      ) {
        exploreFavoriteMetrics = exploreFavoriteMetrics.filter(
          (metricKey) => metricKey !== key
        )
        return
      }

      exploreFavoriteMetrics = exploreFavoriteMetrics.filter(
        (metricKey) => metricKey !== key
      )
      // ExploreView deselects a hidden metric from its axes on mount.
      exploreHiddenMetrics = [...exploreHiddenMetrics, key]
    } else if (exploreHiddenMetrics.includes(key)) {
      exploreHiddenMetrics = exploreHiddenMetrics.filter(
        (metricKey) => metricKey !== key
      )
    } else {
      exploreFavoriteMetrics = [...exploreFavoriteMetrics, key]
    }
  }

  // Saved undo ids are only kept while their tombstones still exist, so a
  // data wipe or backup restore in a past session cannot leave a dead Undo
  // button behind.
  function getSavedDedupeIds(tombstoneRows: DeletedTagIdRow[]): string[] {
    try {
      const parsed = JSON.parse(
        localStorage.getItem(lastDedupeIdsSettingKey) ?? "[]"
      )

      if (!Array.isArray(parsed)) {
        return []
      }

      const tombstoneIds = new Set(tombstoneRows.map((row) => row.id))

      return parsed.filter(
        (id): id is string => typeof id === "string" && tombstoneIds.has(id)
      )
    } catch {
      return []
    }
  }

  async function refreshFromOtherTab(wiped: boolean) {
    const [savedToken] = await Promise.all([
      db.authTokens.get("oura"),
      loadLocalOuraData()
    ])

    savedOuraToken = savedToken ?? null
    lastDedupeIds = getSavedDedupeIds(deletedTagRows)

    sessionDeletedTagRows = reconcileSessionDeletedRows(
      sessionDeletedTagRows,
      tagEntries,
      deletedTagRows
    )
    tagsFilterTags = reconcileTagFilter(
      tagsFilterTags,
      tagEntries,
      deletedTagRows
    )

    // Only an announced wipe resets. Deleting the last tag also empties the
    // tables, but this tab's restorable deletions must survive that.
    if (wiped) {
      handleDataDeleted()
      // The open view may hold tag choices in memory; remount it. A wipe
      // in this tab happens on Settings, which holds none, and keeps its
      // confirmation message.
      dataResetCount += 1
    }

    invalidate()
  }

  async function restoreDashboard() {
    activeView = getSavedActiveView()
    exploreFavoriteMetrics = getSavedMetricList(
      exploreFavoriteMetricsSettingKey
    )
    exploreHiddenMetrics = normalizeHiddenExploreMetrics(
      getSavedMetricList(exploreHiddenMetricsSettingKey)
    )
    exploreSettingsRestored = true
    excludeUntaggedDays =
      localStorage.getItem(excludeUntaggedDaysSettingKey) !== "false"
    showTagCounts = localStorage.getItem(showTagCountsSettingKey) === "true"
    tagTimingMode = getSavedTagTimingMode()
    tagSortMode = getSavedTagSortMode()

    const [savedToken, savedMetrics, savedTags, savedDeletedRows] =
      await Promise.all([
        db.authTokens.get("oura"),
        loadStoredDailyMetrics(),
        loadStoredTagEntries(),
        db.deletedTagIds.toArray()
      ])

    savedOuraToken = savedToken ?? null
    tagEntries = savedTags
    tagsLoaded = true
    deletedTagRows = savedDeletedRows
    lastDedupeIds = getSavedDedupeIds(savedDeletedRows)
    dedupeUndoRestored = true

    if (savedMetrics.length > 0) {
      dailyMetrics = withDerivedMetricFields(savedMetrics)
      importMessage = `Loaded ${savedMetrics.length} saved Oura days from local storage.`
      syncMessage = `Loaded ${savedMetrics.length} saved Oura days.`
    } else if (isOAuthConnection(savedToken)) {
      syncMessage = "Oura is connected. Your data stays on this device."
    }

    invalidate()
  }

  function setTagSortMode(mode: TagSortMode) {
    tagSortMode = mode
    localStorage.setItem(tagSortModeSettingKey, mode)
  }

  function getSavedTagSortMode(): TagSortMode {
    const savedMode = localStorage.getItem(tagSortModeSettingKey)

    return savedMode === "alpha" || savedMode === "count" ? savedMode : "alpha"
  }

  function openImportModal() {
    isImportModalOpen = true
  }

  function closeImportModal() {
    isImportModalOpen = false
  }

  async function importFiles(files: File[]) {
    // Every entry point (button, drop zone) goes through here, so one guard
    // keeps imports from overlapping.
    if (isImporting) {
      return
    }

    if (files.length === 0) {
      importMessage = "Choose an Oura export ZIP, JSON, or CSV file."
      return
    }

    isImporting = true
    importMessage = "Reading Oura export locally..."

    try {
      const result = await importOuraFiles(files)

      await loadLocalOuraData()
      const skippedParts = [
        result.skippedFiles > 0
          ? `${result.skippedFiles} unreadable ${pluralize(result.skippedFiles, "file")}`
          : null,
        result.unsupportedFiles > 0
          ? `${result.unsupportedFiles} unrecognized ${pluralize(result.unsupportedFiles, "file")}`
          : null,
        result.invalidDateRows > 0
          ? `${result.invalidDateRows} ${pluralize(result.invalidDateRows, "row")} with an invalid date`
          : null
      ].filter((part): part is string => part !== null)
      const skippedText =
        skippedParts.length > 0 ? ` Skipped ${skippedParts.join(" and ")}.` : ""
      const ignoredText =
        result.ignoredFiles > 0
          ? ` ${result.ignoredFiles} other export files hold data Phibo does not use (raw time series, device info, or empty files).`
          : ""
      importMessage =
        result.tagEntries.length > 0
          ? `Imported ${result.dailyMetrics.length} days and ${result.tagEntries.length} tags from ${result.filesImported} Oura files.${skippedText}${ignoredText}`
          : `Imported ${result.dailyMetrics.length} days. No tags were found in this export; existing local tags remain available.${skippedText}${ignoredText}`
    } catch (error) {
      // Only fixed text and counts are shown; anything else could quote
      // file names or file content.
      importMessage =
        error instanceof ImportRunCancelledError
          ? "Import stopped because local data was deleted. Nothing was imported."
          : getSafeImportErrorMessage(error)
    } finally {
      isImporting = false
      invalidate()
    }
  }

  async function connectAndSyncData() {
    const clientId = ouraClientId.trim()
    // Re-entering the same application may leave the secret blank to keep
    // the saved one.
    const clientSecret =
      ouraClientSecret.trim() ||
      (isOAuthConnection(savedOuraToken) &&
      savedOuraToken.clientId === clientId
        ? savedOuraToken.clientSecret
        : "")

    if (!clientId || !clientSecret) {
      syncMessage = "Enter your Oura application's client ID and secret."
      return
    }

    if (!validateDateRange()) {
      return
    }

    isSyncing = true
    syncMessage = "Waiting for Oura sign-in..."
    invalidate()

    try {
      const client = { clientId, clientSecret }
      const tokens = await authorizeWithOura(client)

      // The connection is saved inside the sync's import run, so deleting
      // local data while sign-in finishes cancels the whole connect-and-sync.
      await syncWithToken(tokens.accessToken, async () => {
        const connection = buildOAuthConnection(client, tokens, savedOuraToken)

        await db.authTokens.put(connection)
        savedOuraToken = connection
        isEditingToken = false
        ouraClientSecret = ""
        syncMessage = "Syncing Oura data..."
        invalidate()
      })
    } catch (error) {
      syncMessage = formatOuraConnectionError(error)
    } finally {
      isSyncing = false
      invalidate()
    }
  }

  async function syncData() {
    if (!isOAuthConnection(savedOuraToken)) {
      syncMessage = "Connect your Oura application before syncing."
      isEditingToken = true
      return
    }

    if (!validateDateRange()) {
      return
    }

    isSyncing = true
    syncMessage = "Syncing Oura data..."
    invalidate()

    try {
      // Renews an access token close to expiry and stores the rotated pair.
      const connection = await getFreshConnection()

      savedOuraToken = connection
      await syncWithToken(connection.accessToken)
    } catch (error) {
      syncMessage = formatOuraConnectionError(error)
    } finally {
      isSyncing = false
      invalidate()
    }
  }

  async function syncWithToken(
    token: string,
    beforeFetch?: () => Promise<void>
  ) {
    const result = await syncOuraRange(token, startDate, endDate, {
      beforeFetch
    })
    const lastSyncedAt = new Date().toISOString()
    const skipped =
      result.skippedCollections.length > 0
        ? ` Oura did not share: ${result.skippedCollections.map(formatCollectionName).join(", ")}.`
        : ""

    await loadLocalOuraData()
    syncMessage = `Synced ${result.dailyMetrics.length} days and ${result.tagEntries.length} tags.${skipped}`

    // Re-read the row: a refresh in another tab may have rotated the tokens
    // since this tab loaded them.
    const stored = await db.authTokens.get("oura")

    if (isOAuthConnection(stored)) {
      savedOuraToken = { ...stored, lastSyncedAt, updatedAt: lastSyncedAt }
      await db.authTokens.put(savedOuraToken)
    }
  }

  async function disconnectOura() {
    // Removes the tokens and the application credentials together.
    await db.authTokens.delete("oura")
    ouraClientId = ""
    ouraClientSecret = ""
    savedOuraToken = null
    isEditingToken = true
    syncMessage = "Oura disconnected. Imported data remains on this device."
    invalidate()
  }

  function changeOuraConnection() {
    ouraClientId = isOAuthConnection(savedOuraToken)
      ? savedOuraToken.clientId
      : ""
    ouraClientSecret = ""
    isEditingToken = true
    syncMessage =
      "Sign in again to renew access or grant more data types. Leave the secret blank to keep the saved one."
  }

  function cancelConnectionChange() {
    ouraClientSecret = ""
    isEditingToken = false
    syncMessage = isOAuthConnection(savedOuraToken)
      ? "Oura is connected. Your data stays on this device."
      : "Connect Oura or import an export to begin."
  }

  function updateExcludeUntaggedDays(event: Event) {
    const input = event.currentTarget

    if (!(input instanceof HTMLInputElement)) {
      return
    }

    excludeUntaggedDays = input.checked
    localStorage.setItem(excludeUntaggedDaysSettingKey, `${excludeUntaggedDays}`)
  }

  function updateShowTagCounts(event: Event) {
    const input = event.currentTarget

    if (!(input instanceof HTMLInputElement)) {
      return
    }

    showTagCounts = input.checked
    localStorage.setItem(showTagCountsSettingKey, `${showTagCounts}`)
  }

  function updateTagTimingMode(event: Event) {
    const input = event.currentTarget

    if (!(input instanceof HTMLInputElement) || !isTagTimingMode(input.value)) {
      return
    }

    tagTimingMode = input.value
    localStorage.setItem(tagTimingModeSettingKey, tagTimingMode)
  }

  function getSavedTagTimingMode(): TagTimingMode {
    const savedMode = localStorage.getItem(tagTimingModeSettingKey)

    return isTagTimingMode(savedMode) ? savedMode : "morning"
  }

  function setActiveView(view: DashboardView) {
    activeView = view
    localStorage.setItem(activeViewSettingKey, view)
  }

  function getSavedActiveView(): DashboardView {
    const savedView = localStorage.getItem(activeViewSettingKey)

    return isDashboardView(savedView) ? savedView : "insights"
  }

  function isDashboardView(value: string | null): value is DashboardView {
    return (
      value === "explore" ||
      value === "insights" ||
      value === "optimal" ||
      value === "tags" ||
      value === "settings"
    )
  }

  function isTagTimingMode(value: string | null): value is TagTimingMode {
    return value === "morning" || value === "sameDay"
  }

  function validateDateRange() {
    if (!startDate || !endDate) {
      syncMessage = "Choose both a start and end date."
      return false
    }

    if (startDate > endDate) {
      syncMessage = "Start date must be before the end date."
      return false
    }

    const today = formatInputDate(new Date())

    if (endDate > today) {
      syncMessage = "End date cannot be in the future."
      return false
    }

    return true
  }

  function formatOuraConnectionError(error: unknown) {
    if (error instanceof ImportRunCancelledError) {
      return "Sync stopped because local data was deleted. Nothing was saved."
    }

    if (error instanceof OuraAuthError) {
      return formatOuraAuthError(error)
    }

    if (error instanceof OuraApiError) {
      if (error.status === 401) {
        return "Oura no longer accepts this connection. Use Reconnect to sign in again."
      }

      if (error.status === 403) {
        return "Oura blocked this request. Reconnect and allow daily and tag data, and check that your membership includes API access."
      }

      if (error.status === 429) {
        return "Oura rate limit reached. Wait a few minutes before syncing again."
      }

      if (error.status >= 500) {
        return "Oura is having trouble right now. Try syncing again later."
      }

      return `Oura could not complete the request (HTTP ${error.status}).`
    }

    return error instanceof Error
      ? "Could not reach Oura. Check your connection and try again."
      : "Sync failed."
  }

  function formatOuraAuthError(error: OuraAuthError) {
    switch (error.code) {
      case "access_denied":
        return "Oura sign-in was declined. Nothing was saved."
      case "cancelled":
        return "Oura sign-in did not finish. If Oura showed an error, check that the redirect URI below is registered on your application exactly."
      case "invalid_scope":
        return "Your Oura application does not allow every scope Phibo asks for. Enable the scopes listed below on it, then connect again."
      case "state_mismatch":
      case "invalid_response":
      case "authorization_failed":
        return "Oura sign-in returned an unexpected response. Try connecting again."
      case "invalid_client":
        return "Oura rejected the client ID or secret. Check them on your Oura application."
      case "invalid_grant":
      case "expired":
        return "Oura access expired. Use Reconnect to sign in again."
      case "not_connected":
        return "Oura is not connected. Connect your Oura application to sync."
      case "network":
        return "Could not reach Oura. Check your connection and try again."
      case "token_request_failed":
        return `Oura sign-in failed (HTTP ${error.status ?? "error"}). Try again later.`
    }
  }

  function formatCollectionName(path: string) {
    return path.replace(/^daily_/, "").replace(/_/g, " ").toLowerCase()
  }

  // Outside an extension page (tests, a plain web build) there is no
  // chrome.identity; the form then shows no redirect URI.
  function getOuraRedirectUriSafely() {
    try {
      return getOuraRedirectUri()
    } catch {
      return ""
    }
  }

  function pluralize(count: number, noun: string) {
    return count === 1 ? noun : `${noun}s`
  }

  function handleDataDeleted() {
    importMessage = "Import your Oura personal data export to begin."
    // Settings and selections that reference the wiped data go with it, so
    // nothing silently re-applies to re-imported data. Pure UI preferences
    // like the active view, sort modes, and metric choices stay.
    clearOptimalOverrides()
    localStorage.removeItem(exploreTagsSettingKey)
    tagsFilterSearch = ""
    tagsFilterTags = []
    sessionDeletedTagRows = []
    tagsViewDate = formatInputDate(new Date())
    selectedExploreDate = ""
    hoveredExploreDate = ""
    openExploreImpactCategories = []
    selectedInsightKey = ""
  }

  // Settings that store tag labels must follow a rename: the Optimal
  // include/exclude overrides, Explore's saved selection, and the Tags view
  // filter selections.
  function handleTagRenamed(fromLabel: string, toLabel: string) {
    renameOptimalOverrideTags(fromLabel, toLabel)
    renameSavedTagList(exploreTagsSettingKey, (labels) =>
      renameTagInList(labels, fromLabel, toLabel)
    )
    tagsFilterTags = renameTagInList(tagsFilterTags, fromLabel, toLabel)
    // Session crossed-out chips carry entry snapshots too, so they follow
    // the rename like the database tombstones do.
    sessionDeletedTagRows = sessionDeletedTagRows.map((row) =>
      row.entry && row.entry.tag.toLocaleLowerCase() === fromLabel.toLocaleLowerCase()
        ? { ...row, entry: { ...row.entry, tag: toLabel } }
        : row
    )
  }

  async function loadLocalOuraData() {
    const [savedMetrics, savedTags, savedDeletedRows] = await Promise.all([
      loadStoredDailyMetrics(),
      loadStoredTagEntries(),
      db.deletedTagIds.toArray()
    ])

    tagEntries = savedTags
    tagsLoaded = true
    deletedTagRows = savedDeletedRows
    // Always replace the metrics, even with an empty list: after a wipe in
    // another tab, keeping the old rows would show deleted data.
    dailyMetrics =
      savedMetrics.length > 0 ? withDerivedMetricFields(savedMetrics) : []
    invalidate()
  }

  // Another dashboard tab (the popup opens a new one each time) can import,
  // edit tags, or delete everything. Reload when it commits so this tab
  // never keeps showing or analyzing stale or wiped data.
  const stopListening = onExternalDataChange(({ wiped }) => {
    void refreshFromOtherTab(wiped)
  })

  void restoreDashboard()

  function createView(
    viewId: DashboardView,
    analysisDailyMetrics: DailyMetricRow[],
    effectiveTagEntries: TagEntryRow[],
    availableTags: string[],
    tagNightCounts: Map<string, number>
  ): { component: Component<never>; props: unknown } {
    const existing = currentView?.key === `${viewId}:${dataResetCount}`
      ? currentView.component
      : null

    // Each view gets its props fresh on every render; the factories below
    // only run when the view is first opened.
    function use<P>(
      factory: (props: P, invalidate: () => void) => Component<P>,
      props: P
    ) {
      const component =
        (existing as Component<P> | null) ?? factory(props, invalidate)

      return { component: component as Component<never>, props }
    }

    if (viewId === "insights") {
      return use(createInsightsView, {
        analysisMetrics: analysisDailyMetrics,
        analysisEntries: effectiveTagEntries,
        dailyMetrics,
        selectedInsightKey,
        setSelectedInsightKey: (key: string) => {
          selectedInsightKey = key
          invalidate()
        }
      })
    }

    if (viewId === "explore") {
      return use(createExploreView, {
        analysisMetrics: analysisDailyMetrics,
        analysisEntries: effectiveTagEntries,
        dailyMetrics,
        availableTags,
        tagsLoaded,
        tagNightCounts,
        showTagCounts,
        tagSortMode,
        setTagSortMode,
        exploreFavoriteMetrics,
        exploreHiddenMetrics,
        selectedExploreDate,
        hoveredExploreDate,
        openExploreImpactCategories,
        onChange: (patch) => {
          selectedExploreDate = patch.selectedExploreDate ?? selectedExploreDate
          hoveredExploreDate = patch.hoveredExploreDate ?? hoveredExploreDate
          openExploreImpactCategories =
            patch.openExploreImpactCategories ?? openExploreImpactCategories
          invalidate()
        }
      })
    }

    if (viewId === "optimal") {
      return use(createOptimalView, {
        analysisMetrics: analysisDailyMetrics,
        analysisEntries: effectiveTagEntries,
        dailyMetrics
      })
    }

    if (viewId === "tags") {
      return use(createTagsView, {
        tagEntries,
        deletedTagRows,
        sessionDeletedTagRows,
        tagsViewDate,
        tagsFilterSearch,
        tagsFilterTags,
        dailyMetrics,
        availableTags,
        tagNightCounts,
        showTagCounts,
        tagSortMode,
        setTagSortMode,
        onChange: (patch) => {
          tagEntries = patch.tagEntries ?? tagEntries
          deletedTagRows = patch.deletedTagRows ?? deletedTagRows
          sessionDeletedTagRows =
            patch.sessionDeletedTagRows ?? sessionDeletedTagRows
          tagsViewDate = patch.tagsViewDate ?? tagsViewDate
          tagsFilterSearch = patch.tagsFilterSearch ?? tagsFilterSearch
          tagsFilterTags = patch.tagsFilterTags ?? tagsFilterTags
          invalidate()
        }
      })
    }

    return use(createSettingsView, {
      dailyMetrics,
      tagEntries,
      deletedTagRows,
      lastDedupeIds,
      excludeUntaggedDays,
      showTagCounts,
      tagTimingMode,
      exploreFavoriteMetrics,
      exploreHiddenMetrics,
      analysisDayCount: analysisDailyMetrics.length,
      excludedUntaggedDayCount:
        dailyMetrics.length - analysisDailyMetrics.length,
      updateExcludeUntaggedDays,
      updateShowTagCounts,
      updateTagTimingMode,
      cycleExploreMetricPreference,
      isImportOrSyncRunning: isImporting || isSyncing,
      onDataDeleted: handleDataDeleted,
      onTagRenamed: handleTagRenamed,
      onChange: (patch) => {
        dailyMetrics = patch.dailyMetrics ?? dailyMetrics
        tagEntries = patch.tagEntries ?? tagEntries
        deletedTagRows = patch.deletedTagRows ?? deletedTagRows
        lastDedupeIds = patch.lastDedupeIds ?? lastDedupeIds
        invalidate()
      }
    })
  }

  // A wipe in another tab remounts the open view so tag choices it holds
  // in memory (Explore selection, Optimal overrides) cannot outlive the
  // data. Each element of a view gets a key from the view and the reset
  // count, so nothing of the old view's DOM is reused.
  function renderView(
    analysisDailyMetrics: DailyMetricRow[],
    effectiveTagEntries: TagEntryRow[],
    availableTags: string[],
    tagNightCounts: Map<string, number>
  ): Child {
    const key = `${activeView}:${dataResetCount}`
    const { component, props } = createView(
      activeView,
      analysisDailyMetrics,
      effectiveTagEntries,
      availableTags,
      tagNightCounts
    )

    if (currentView?.component !== component) {
      currentView?.component.destroy()
      currentView = { key, component }
    }

    component.update(props as never)

    const nodes: Child[] = []
    const collect = (child: Child) => {
      if (Array.isArray(child)) {
        child.forEach(collect)
      } else {
        nodes.push(child)
      }
    }

    collect(component.render())
    nodes.forEach((node, index) => {
      if (isElement(node)) {
        node.key = `${key}:${index}`
      }
    })

    return nodes
  }

  function importModalProps(hasLocalData: boolean): ImportModalProps {
    return {
      hasLocalData,
      isImporting,
      importMessage,
      isOuraConnected: isOAuthConnection(savedOuraToken) && !isEditingToken,
      isEditingToken,
      savedOuraToken,
      hasLegacyToken: savedOuraToken?.source === "user_token",
      isSyncing,
      syncMessage,
      clientId: ouraClientId,
      clientSecret: ouraClientSecret,
      redirectUri: getOuraRedirectUriSafely(),
      startDate,
      endDate,
      setClientId: (value) => (ouraClientId = value),
      setClientSecret: (value) => (ouraClientSecret = value),
      setStartDate: (value) => (startDate = value),
      setEndDate: (value) => (endDate = value),
      onClose: closeImportModal,
      onImportFiles: (files) => void importFiles(files),
      onConnect: () => void connectAndSyncData(),
      onSync: () => void syncData(),
      onDisconnect: () => void disconnectOura(),
      onChangeConnection: changeOuraConnection,
      onCancelConnectionChange: cancelConnectionChange
    }
  }

  function render(): Child {
    const hasLocalData = dailyMetrics.length > 0
    const effectiveTagEntries = getEffectiveEntries(tagEntries, tagTimingMode)
    const analysisDailyMetrics = getAnalysisDailyMetrics(
      dailyMetrics,
      excludeUntaggedDays,
      getTaggedDates(effectiveTagEntries)
    )
    const availableTags = getAvailableTagList(effectiveTagEntries)
    const tagNightCounts = getNightCounts(effectiveTagEntries)

    if (exploreSettingsRestored) {
      saveExploreMetricSettings(exploreFavoriteMetrics, exploreHiddenMetrics)
    }

    if (dedupeUndoRestored) {
      saveDedupeIds(lastDedupeIds)
    }

    let modal: Child = null

    if (isImportModalOpen) {
      const props = importModalProps(hasLocalData)

      importModal ??= createImportModal(props)
      importModal.update(props)
      modal = importModal.render()
    } else {
      importModal = null
    }

    return h(
      "main",
      { class: "dashboard" },
      h(
        "header",
        { class: "header dashboard-header" },
        h(
          "div",
          null,
          h(
            "div",
            { class: "dashboard-brand" },
            h("img", { class: "dashboard-logo", src: logoUrl, alt: "" }),
            " ",
            h("p", { class: "dashboard-eyebrow" }, "Phibo")
          ),
          " ",
          h(
            "h1",
            null,
            h("span", { class: "dashboard-oura-o" }, "O"),
            "ura Patterns"
          )
        ),
        " ",
        h(
          "button",
          {
            type: "button",
            class: "dashboard-sync-button",
            on: { click: openImportModal }
          },
          isImporting ? "Importing" : "Import data"
        )
      ),
      " ",
      h(
        "nav",
        {
          class: "view-tabs dashboard-view-tabs",
          "aria-label": "Dashboard views"
        },
        viewTabs.map((tab) =>
          h(
            "button",
            {
              type: "button",
              class: { active: activeView === tab.id },
              on: { click: () => setActiveView(tab.id) }
            },
            tab.label
          )
        )
      ),
      " ",
      modal,
      " ",
      renderView(
        analysisDailyMetrics,
        effectiveTagEntries,
        availableTags,
        tagNightCounts
      )
    )
  }

  return {
    update() {},
    render,
    destroy() {
      stopListening()
      currentView?.component.destroy()
      currentView = null
    }
  }
}
