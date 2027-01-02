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
import { OuraApiError, validateOuraToken } from "../lib/oura/client"
import {
  getSafeImportErrorMessage,
  importOuraFiles
} from "../lib/oura/import"
import { ImportRunCancelledError } from "../lib/oura/importRun"
import { syncOuraRange } from "../lib/oura/sync"
import { renameTagInList } from "../lib/tags/identity"
import { listen, memo, type Component } from "../ui/component"
import { h, type Child, type VElement } from "../ui/dom"
import {
  getVisibleExploreMetricKeys,
  normalizeHiddenExploreMetrics
} from "./exploreCharts"
import { createExploreView } from "./exploreView"
import { daysAgo, formatInputDate, getEveningDate } from "./format"
import { describeImportResult, refreshFailedNotice } from "./importMessage"
import { createImportModal, type ImportModalProps } from "./importModal"
import { createInsightsView } from "./insightsView"
import {
  clearOptimalOverrides,
  renameOptimalOverrideTags
} from "./optimalOverrides"
import { createOptimalView } from "./optimalView"
import { experimentsSettingKey } from "./savedExperiments"
import { createSettingsView } from "./settingsView"
import {
  exploreTagsSettingKey,
  renameSavedTagList,
  summaryHiddenSettingKey
} from "./storedSettings"
import { createSummaryView } from "./summaryView"
import {
  getEffectiveTagEntries,
  getTaggedMetricDates,
  pairNightsWithPreviousDay,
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

type DashboardView = "summary" | "explore" | "insights" | "optimal" | "tags" | "settings"

const activeViewSettingKey = "phibo.activeView"
const tagSortModeSettingKey = "phibo.tagSortMode"
const excludeUntaggedDaysSettingKey = "phibo.excludeUntaggedDays"
const tagTimingModeSettingKey = "phibo.tagTimingMode"
const showTagCountsSettingKey = "phibo.showTagCounts"
const exploreFavoriteMetricsSettingKey = "phibo.exploreFavoriteMetrics"
const exploreHiddenMetricsSettingKey = "phibo.exploreHiddenMetrics"
const lastDedupeIdsSettingKey = "phibo.lastDedupeIds"

const viewTabs: { id: DashboardView; label: string }[] = [
  { id: "summary", label: "Summary" },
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

// How often to check whether the date changed while the page stays open.
const todayCheckMs = 60_000

export interface DashboardPageProps {
  // False where Phibo has no network access and only imports files.
  supportsApiSync: boolean
}

export function createDashboardPage(
  { supportsApiSync }: DashboardPageProps,
  invalidate: () => void
): Component<DashboardPageProps> {
  let accessToken = ""
  let activeView: DashboardView = "summary"
  let tagSortMode: TagSortMode = "alpha"
  let excludeUntaggedDays = true
  let showTagCounts = false
  let dailyMetrics: DailyMetricRow[] = []
  let today = formatInputDate(new Date())
  let evening = getEveningDate(new Date())
  let endDate = today
  let importMessage = "Import your Oura personal data export to begin."
  let isImportModalOpen = false
  let isSyncing = false
  let isImporting = false
  let isEditingToken = false
  let savedOuraToken: AuthTokenRow | null = null
  let exploreFavoriteMetrics: ExploreMetricKey[] = []
  let exploreHiddenMetrics: ExploreMetricKey[] = []
  let startDate = formatInputDate(daysAgo(30))
  let syncMessage = "Connect an Oura key or import an export to begin."
  let tagTimingMode: TagTimingMode = "morning"
  let tagEntries: TagEntryRow[] = []
  let tagsViewDate = today
  // Whether the Tags view moves on with the calendar or stays on a day the
  // user picked, and whether a note or the tag picker is open for that day.
  let tagsViewFollowsToday = true
  let isTagsDayInUse = false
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
  let shownTab: DashboardView | null = null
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
  // Counts changes made on this page, so a reload that was already reading
  // can tell that its rows are outdated.
  let localEditCount = 0
  // Loads can overlap. A load that finishes after a newer one is dropped.
  let startedLoads = 0
  let newestFinishedLoad = 0
  // True after the stored data could not be read, until a load succeeds.
  let loadFailed = false
  let isRetryingLoad = false

  let importModal: Component<ImportModalProps> | null = null
  let currentView: ActiveView | null = null

  const getEffectiveEntries = memo(getEffectiveTagEntries)
  const getTaggedDates = memo(getTaggedMetricDates)
  const getPairedMetrics = memo(pairNightsWithPreviousDay)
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
    // Only an announced wipe resets. Deleting the last tag also empties the
    // tables, but this tab's restorable deletions must survive that. The
    // reset comes first, so deleted data leaves the screen even when the
    // reload below fails.
    if (wiped) {
      localEditCount += 1
      dailyMetrics = []
      tagEntries = []
      deletedTagRows = []
      lastDedupeIds = []
      tagsLoaded = true
      handleDataDeleted()
      // The open view may hold tag choices in memory; remount it. A wipe
      // in this tab happens on Settings, which holds none, and keeps its
      // confirmation message.
      dataResetCount += 1
      invalidate()
    }

    await refreshFromStorage()
  }

  // Loads the stored data at startup, after a change in another tab, and on
  // Retry. A failure keeps what is on screen; render() reports it.
  async function refreshFromStorage() {
    try {
      await loadLocalOuraData()
    } catch {
      return
    }

    lastDedupeIds = getSavedDedupeIds(deletedTagRows)
    dedupeUndoRestored = true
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
    invalidate()
  }

  async function retryLoading() {
    isRetryingLoad = true
    await loadInitialData()
    isRetryingLoad = false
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

    await loadInitialData()
  }

  async function loadInitialData() {
    const isFirstLoad = !tagsLoaded

    await refreshFromStorage()

    if (!isFirstLoad || !tagsLoaded) {
      return
    }

    if (dailyMetrics.length > 0) {
      importMessage = `Loaded ${dailyMetrics.length} saved Oura days from local storage.`
      syncMessage = `Loaded ${dailyMetrics.length} saved Oura days.`
    } else if (savedOuraToken) {
      syncMessage = "Oura key is connected. Your data stays on this device."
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
    invalidate()
  }

  // Follows the calendar while the page stays open. The day selected in Tags
  // moves only if the user did not pick another one, and not while they are
  // still writing its note or choosing its tags.
  function refreshToday() {
    const now = formatInputDate(new Date())
    const nextEvening = getEveningDate(new Date())

    if (nextEvening !== evening) {
      evening = nextEvening
      invalidate()
    }

    if (now !== today) {
      if (endDate === today) endDate = now
      today = now
      invalidate()
    }

    if (tagsViewFollowsToday && !isTagsDayInUse && tagsViewDate !== today) {
      tagsViewDate = today
      invalidate()
    }
  }

  // Shows data that was just saved. Returns what to add to the success
  // message when only this step failed.
  async function reloadAfterSaving() {
    try {
      await loadLocalOuraData()
      return ""
    } catch {
      return refreshFailedNotice
    }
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

      importMessage = `${describeImportResult(result)}${await reloadAfterSaving()}`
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
    const token = accessToken.trim()

    if (!token) {
      syncMessage = "Paste an Oura access token before connecting."
      return
    }

    if (!validateDateRange()) {
      return
    }

    isSyncing = true
    syncMessage = "Checking Oura key..."
    invalidate()

    try {
      // The key check runs inside the sync's import run, so deleting local
      // data while it is pending cancels the whole connect-and-sync.
      await syncWithToken(token, async () => {
        await validateOuraToken(token)

        const now = new Date().toISOString()
        const authToken: AuthTokenRow = {
          id: "oura",
          accessToken: token,
          expiresAt: null,
          lastSyncedAt: null,
          lastValidatedAt: now,
          scopes: ["daily", "tag"],
          source: "user_token",
          tokenType: "bearer",
          updatedAt: now
        }

        await db.authTokens.put(authToken)
        localEditCount += 1
        savedOuraToken = authToken
        isEditingToken = false
        accessToken = ""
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
    const token = savedOuraToken?.accessToken

    if (!token) {
      syncMessage = "Connect an Oura key before syncing."
      isEditingToken = true
      return
    }

    if (!validateDateRange()) {
      return
    }

    isSyncing = true
    syncMessage = "Syncing Oura data..."

    try {
      await syncWithToken(token)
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

    syncMessage = `Synced ${result.dailyMetrics.length} days and ${result.tagEntries.length} tags.${await reloadAfterSaving()}`

    if (savedOuraToken) {
      const syncedToken = {
        ...savedOuraToken,
        lastSyncedAt,
        updatedAt: lastSyncedAt
      }

      try {
        await db.authTokens.put(syncedToken)
        localEditCount += 1
        savedOuraToken = syncedToken
      } catch {
        // Only the "Last synced" date is missing. The synced data is saved,
        // so this must not read as a failed sync.
      }
    }
  }

  async function disconnectOura() {
    await db.authTokens.delete("oura")
    localEditCount += 1
    accessToken = ""
    savedOuraToken = null
    isEditingToken = true
    syncMessage = "Oura key disconnected. Imported data remains on this device."
    invalidate()
  }

  function changeOuraToken() {
    accessToken = ""
    isEditingToken = true
    syncMessage = "Paste a new Oura key to replace the saved connection."
  }

  function cancelTokenChange() {
    accessToken = ""
    isEditingToken = false
    syncMessage = savedOuraToken
      ? "Oura key is connected. Your data stays on this device."
      : "Connect an Oura key or import an export to begin."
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

  // The tab bar scrolls sideways in narrow windows. Only the bar moves, and
  // only for a new view, because this runs on every render.
  function showActiveTab(bar: HTMLElement | null) {
    const tab = bar?.querySelector(".active")

    if (!bar || !tab || shownTab === activeView) {
      return
    }

    const barBox = bar.getBoundingClientRect()
    const tabBox = tab.getBoundingClientRect()

    shownTab = activeView
    bar.scrollLeft +=
      tabBox.left + tabBox.width / 2 - (barBox.left + barBox.width / 2)
  }

  function getSavedActiveView(): DashboardView {
    const savedView = localStorage.getItem(activeViewSettingKey)

    return isDashboardView(savedView) ? savedView : "summary"
  }

  function isDashboardView(value: string | null): value is DashboardView {
    return (
      value === "summary" ||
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

    if (endDate > formatInputDate(new Date())) {
      syncMessage = "End date cannot be in the future."
      return false
    }

    return true
  }

  function formatOuraConnectionError(error: unknown) {
    if (error instanceof ImportRunCancelledError) {
      return "Sync stopped because local data was deleted. Nothing was saved."
    }

    if (error instanceof OuraApiError) {
      if (error.status === 401) {
        return "Oura rejected this key. Check that it is active and pasted correctly."
      }

      if (error.status === 403) {
        return "Oura blocked this request. Check that your key has daily and tag scopes and that API access is available for your account."
      }

      if (error.status === 429) {
        return "Oura rate limit reached. Wait a few minutes before syncing again."
      }

      if (error.status >= 500) {
        return "Oura is having trouble right now. Try syncing again later."
      }

      return error.detail ?? error.title ?? "Oura could not complete the request."
    }

    return error instanceof Error
      ? "Could not reach Oura. Check your connection and try again."
      : "Sync failed."
  }

  function handleDataDeleted() {
    importMessage = "Import your Oura personal data export to begin."
    // Settings and selections that reference the wiped data go with it, so
    // nothing silently re-applies to re-imported data. Pure UI preferences
    // like the active view, sort modes, and metric choices stay.
    clearOptimalOverrides()
    localStorage.removeItem(exploreTagsSettingKey)
    localStorage.removeItem(summaryHiddenSettingKey)
    localStorage.removeItem(experimentsSettingKey)
    tagsFilterSearch = ""
    tagsFilterTags = []
    sessionDeletedTagRows = []
    tagsViewDate = today
    tagsViewFollowsToday = true
    selectedExploreDate = ""
    hoveredExploreDate = ""
    openExploreImpactCategories = []
    selectedInsightKey = ""
  }

  // Settings that store tag labels must follow a rename: the Optimal
  // include/exclude overrides, Explore's saved selection, the tags hidden on the
  // Summary page, and the Tags view filter selections.
  function handleTagRenamed(fromLabel: string, toLabel: string) {
    renameOptimalOverrideTags(fromLabel, toLabel)
    for (const key of [exploreTagsSettingKey, summaryHiddenSettingKey]) {
      renameSavedTagList(key, (labels) => renameTagInList(labels, fromLabel, toLabel))
    }
    tagsFilterTags = renameTagInList(tagsFilterTags, fromLabel, toLabel)
    // Session crossed-out chips carry entry snapshots too, so they follow
    // the rename like the database tombstones do.
    sessionDeletedTagRows = sessionDeletedTagRows.map((row) =>
      row.entry && row.entry.tag.toLocaleLowerCase() === fromLabel.toLocaleLowerCase()
        ? { ...row, entry: { ...row.entry, tag: toLabel } }
        : row
    )
  }

  // Reads everything again if the user changed something meanwhile, because
  // the rows read before the change would undo it on screen.
  async function loadLocalOuraData() {
    const load = ++startedLoads
    let editsBeforeReading: number
    let rows: Awaited<ReturnType<typeof readLocalData>>

    try {
      do {
        editsBeforeReading = localEditCount
        rows = await readLocalData()
      } while (localEditCount !== editsBeforeReading)
    } catch (error) {
      // An older load that still succeeds must not hide this failure.
      if (load > newestFinishedLoad) {
        newestFinishedLoad = load
        loadFailed = true
        invalidate()
      }

      throw error
    }

    if (load < newestFinishedLoad) {
      return
    }

    const [savedToken, savedMetrics, savedTags, savedDeletedRows] = rows

    newestFinishedLoad = load
    loadFailed = false
    savedOuraToken = savedToken ?? null
    tagEntries = savedTags
    tagsLoaded = true
    deletedTagRows = savedDeletedRows
    // Always replace the metrics, even with an empty list: after a wipe in
    // another tab, keeping the old rows would show deleted data.
    dailyMetrics =
      savedMetrics.length > 0 ? withDerivedMetricFields(savedMetrics) : []
    invalidate()
  }

  function readLocalData() {
    return Promise.all([
      db.authTokens.get("oura"),
      loadStoredDailyMetrics(),
      loadStoredTagEntries(),
      db.deletedTagIds.toArray()
    ])
  }

  // Another dashboard tab (the popup opens a new one each time) can import,
  // edit tags, or delete everything. Reload when it commits so this tab
  // never keeps showing or analyzing stale or wiped data.
  const stopListening = onExternalDataChange(({ wiped }) => {
    void refreshFromOtherTab(wiped)
  })

  const todayTimer = setInterval(refreshToday, todayCheckMs)
  // Timers pause while the computer sleeps, so also check on return.
  const stopFocus = listen(window, "focus", refreshToday)
  const stopVisibility = listen(document, "visibilitychange", refreshToday)

  void restoreDashboard()

  function createView(
    viewId: DashboardView,
    analysisDailyMetrics: DailyMetricRow[],
    pairedMetrics: DailyMetricRow[],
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

    if (viewId === "summary") {
      return use(createSummaryView, {
        nights: pairedMetrics,
        storedMetrics: dailyMetrics,
        evening,
        tagEntries: effectiveTagEntries
      })
    }

    if (viewId === "insights") {
      return use(createInsightsView, {
        analysisMetrics: analysisDailyMetrics,
        analysisEntries: effectiveTagEntries,
        dailyMetrics: pairedMetrics,
        storedMetrics: dailyMetrics,
        today,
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
        dailyMetrics: pairedMetrics,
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
        dailyMetrics: pairedMetrics
      })
    }

    if (viewId === "tags") {
      return use(createTagsView, {
        tagEntries,
        deletedTagRows,
        sessionDeletedTagRows,
        today,
        tagsViewDate,
        tagsFilterSearch,
        tagsFilterTags,
        dailyMetrics,
        availableTags,
        tagNightCounts,
        showTagCounts,
        tagSortMode,
        setTagSortMode,
        setDayInUse: (inUse) => (isTagsDayInUse = inUse),
        onChange: (patch) => {
          if (patch.tagsViewDate) {
            tagsViewFollowsToday = patch.tagsViewDate === today
          }

          if (patch.tagEntries || patch.deletedTagRows) localEditCount += 1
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
      supportsApiSync,
      dailyMetrics,
      tagEntries,
      deletedTagRows,
      lastDedupeIds,
      excludeUntaggedDays,
      showTagCounts,
      tagTimingMode,
      exploreFavoriteMetrics,
      exploreHiddenMetrics,
      // Counted from the rows the analysis reads, not from the stored days.
      analysisDayCount: analysisDailyMetrics.length,
      excludedUntaggedDayCount: pairedMetrics.length - analysisDailyMetrics.length,
      updateExcludeUntaggedDays,
      updateShowTagCounts,
      updateTagTimingMode,
      cycleExploreMetricPreference,
      isImportOrSyncRunning: isImporting || isSyncing,
      onDataDeleted: handleDataDeleted,
      onTagRenamed: handleTagRenamed,
      reloadData: loadLocalOuraData,
      onChange: (patch) => {
        localEditCount += 1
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
    pairedMetrics: DailyMetricRow[],
    effectiveTagEntries: TagEntryRow[],
    availableTags: string[],
    tagNightCounts: Map<string, number>
  ): Child {
    const key = `${activeView}:${dataResetCount}`
    const { component, props } = createView(
      activeView,
      analysisDailyMetrics,
      pairedMetrics,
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
      supportsApiSync,
      hasLocalData,
      isImporting,
      importMessage,
      isOuraConnected: Boolean(savedOuraToken?.accessToken) && !isEditingToken,
      isEditingToken,
      savedOuraToken,
      isSyncing,
      syncMessage,
      accessToken,
      startDate,
      endDate,
      setAccessToken: (value) => (accessToken = value),
      setStartDate: (value) => (startDate = value),
      setEndDate: (value) => (endDate = value),
      onClose: closeImportModal,
      onImportFiles: (files) => void importFiles(files),
      onConnect: () => void connectAndSyncData(),
      onSync: () => void syncData(),
      onDisconnect: () => void disconnectOura(),
      onChangeKey: changeOuraToken,
      onCancelKeyChange: cancelTokenChange
    }
  }

  function loadFailedNotice(isDataUnreadable: boolean) {
    return h(
      "section",
      { class: "dashboard-load-failed", role: "alert" },
      h(
        "p",
        null,
        isDataUnreadable
          ? "Phibo could not read your saved data. It has not been deleted."
          : "Phibo could not refresh this page, so it may be out of date."
      ),
      " ",
      h(
        "button",
        {
          type: "button",
          disabled: isRetryingLoad,
          on: { click: () => void retryLoading() }
        },
        isRetryingLoad ? "Retrying" : "Retry"
      )
    )
  }

  function render(): Child {
    const hasLocalData = dailyMetrics.length > 0
    const effectiveTagEntries = getEffectiveEntries(tagEntries, tagTimingMode)
    const pairedMetrics = getPairedMetrics(dailyMetrics)
    const analysisDailyMetrics = getAnalysisDailyMetrics(
      pairedMetrics,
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
    // Nothing was ever loaded, so the views would look like there is no data.
    const isDataUnreadable = loadFailed && !tagsLoaded

    if (isImportModalOpen && !isDataUnreadable) {
      const props = importModalProps(hasLocalData)

      importModal ??= createImportModal(props)
      importModal.update(props)
      modal = importModal.render()
    } else {
      importModal?.destroy()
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
            disabled: isDataUnreadable,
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
          "aria-label": "Dashboard views",
          // A new function each time, because a ref that stays the same runs once.
          ref: (bar) => showActiveTab(bar)
        },
        viewTabs.map((tab) =>
          h(
            "button",
            {
              type: "button",
              class: { active: activeView === tab.id },
              "aria-current": activeView === tab.id ? "page" : undefined,
              on: { click: () => setActiveView(tab.id) }
            },
            tab.label
          )
        )
      ),
      " ",
      modal,
      " ",
      loadFailed && loadFailedNotice(isDataUnreadable),
      " ",
      !isDataUnreadable &&
        renderView(
          analysisDailyMetrics,
          pairedMetrics,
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
      clearInterval(todayTimer)
      stopFocus()
      stopVisibility()
      importModal?.destroy()
      importModal = null
      currentView?.component.destroy()
      currentView = null
    }
  }
}
