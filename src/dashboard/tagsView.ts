import type {
  DailyMetricRow,
  DeletedTagIdRow,
  TagEntryRow
} from "../lib/db/types"
import { isSameTag, resolveUserTagLabel } from "../lib/tags/identity"
import {
  addUserTagEntry,
  deleteTagEntries,
  restoreTagEntries,
  updateDayComment
} from "../lib/tags/store"
import { listen, memo, type Component } from "../ui/component"
import { action, h, type Child } from "../ui/dom"
import { trapFocus } from "./focusTrap"
import { formatDate } from "./format"
import {
  buildAllKnownTags,
  buildAllLogDays,
  buildTagDays,
  buildTagStripDays,
  filterTagsByQuery,
  mergeDeletedRows,
  mergeTagEntries,
  type DeletedTagChipGroup,
  type TagChipGroup
} from "./tagDays"
import {
  formatTagLabel,
  formatTagList,
  tagSortModes,
  sortTagsForDisplay,
  type TagSortMode
} from "./tagLabels"
import { handleTypeToSearchKeydown } from "./typeToSearch"
import "./tagsView.css"

// Tag data is owned by the dashboard (the analysis views read it too);
// edits here flow back up through onChange. The selected day and filter
// state also live in the dashboard so they survive view switches.
export interface TagsViewState {
  tagEntries: TagEntryRow[]
  deletedTagRows: DeletedTagIdRow[]
  // This session's deletions. Crossed-out chips render only from these, so
  // they last until the dashboard closes; the database tombstones in
  // deletedTagRows stay invisible.
  sessionDeletedTagRows: DeletedTagIdRow[]
  tagsViewDate: string
  tagsFilterSearch: string
  tagsFilterTags: string[]
}

export interface TagsViewProps extends TagsViewState {
  today: string
  dailyMetrics: DailyMetricRow[]
  availableTags: string[]
  tagNightCounts: Map<string, number>
  showTagCounts: boolean
  tagSortMode: TagSortMode
  setTagSortMode: (mode: TagSortMode) => void
  // Tells the dashboard that a note or the tag picker is open, so the
  // selected day must not change at midnight.
  setDayInUse: (inUse: boolean) => void
  onChange: (patch: Partial<TagsViewState>) => void
}

// The strip renders only the days near the viewport. Each day occupies a
// fixed 38px slot (34px button plus 4px spacing), so the visible index
// range is plain arithmetic on scrollLeft, and spacer divs keep the total
// scroll width so the scrollbar and positions stay exact.
const stripDaySlot = 38
const stripWindowBuffer = 15

type TagDay = ReturnType<typeof buildTagDays>[number]

// Display strings for a daily log row, cached per day object. The day list
// is memoized, so a re-render that only scrolls the strip or changes the
// selection or filter reuses them; changed tag data brings new day objects
// and fresh strings.
const logRowTexts = new WeakMap<TagDay, { date: string; tags: string }>()

function logRowText(day: TagDay) {
  let text = logRowTexts.get(day)

  if (!text) {
    text = {
      date: formatDate(day.date),
      tags: formatTagList(day.activeGroups.map((group) => group.label))
    }
    logRowTexts.set(day, text)
  }

  return text
}

interface DayNote {
  // Id of the first tag that carries the note. It stays the same while the
  // note is edited, so each editor keeps what was typed into it.
  owner: string
  text: string
  tags: string[]
}

// The different notes of a day with the tags that carry each, and one empty
// note for the tags without any. Oura repeats a note written for several tags,
// so most days have one.
function getDayNotes(day: TagDay | null): DayNote[] {
  const notes = new Map<string, DayNote>()
  // A saved entry moves to the end of the day's list, so the list's own order
  // would make the editors swap places.
  const entries = [...(day?.entries ?? [])].sort(
    (left, right) => left.tag.localeCompare(right.tag) || left.id.localeCompare(right.id)
  )

  for (const { comment, id, tag } of entries) {
    const text = comment ?? ""
    const note = notes.get(text)

    if (note) {
      note.tags.push(tag)
    } else {
      notes.set(text, { owner: id, text, tags: [tag] })
    }
  }

  return [...notes.values()]
}

// Trims the note and repeated spaces but keeps its line breaks.
function normalizeNote(value: string) {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .trim()
}

// Reports an element's clientWidth now and whenever it resizes.
function observeClientWidth(node: HTMLElement, onWidth: (width: number) => void) {
  let report = onWidth
  const observer = new ResizeObserver(() => report(node.clientWidth))

  observer.observe(node)
  report(node.clientWidth)

  return {
    update(next: (width: number) => void) {
      report = next
    },
    destroy() {
      observer.disconnect()
    }
  }
}

export function createTagsView(
  initialProps: TagsViewProps,
  invalidate: () => void
): Component<TagsViewProps> {
  let props = initialProps
  let tagsMessage = ""
  let isTagPickerOpen = false
  let tagPickerSearch = ""
  let tagPickerSearchInput: HTMLInputElement | null = null
  let tagsFilterSearchInput: HTMLInputElement | null = null
  let tagStripElement: HTMLElement | null = null
  let tagStripWidth = 0
  let tagStripScrollLeft = 0
  let stripScrollFrame = 0
  // The strip starts positioned on the selected day without animating past
  // every prior day; only later selections glide smoothly. Mounting fresh
  // on every visit to the Tags view resets this naturally.
  let tagStripHasPositioned = false
  const pendingFrames = new Set<number>()

  // Derived values the handlers read, refreshed on every render.
  let tagStripDays: ReturnType<typeof buildTagStripDays> = []
  let selectedTagDay: ReturnType<typeof buildTagDays>[number] | null = null
  let tagPickerCreateLabel: string | null = null

  // Works like a two-way binding: the local copy updates at once and the
  // dashboard hears about it.
  function set(patch: Partial<TagsViewState>) {
    props = { ...props, ...patch }
    props.onChange(patch)
    invalidate()
  }

  function frame(run: () => void) {
    const id = requestAnimationFrame(() => {
      pendingFrames.delete(id)
      run()
    })

    pendingFrames.add(id)
    return id
  }

  const getTagDays = memo(buildTagDays)
  const getAllKnownTags = memo(buildAllKnownTags)
  const getVisibleTagPickerTags = memo(filterTagsByQuery)
  const getSortedTagFilterTags = memo(
    (
      mode: TagSortMode,
      allKnownTags: string[],
      tagNightCounts: Map<string, number>
    ) =>
      mode === "count"
        ? [...allKnownTags].sort(
            (left, right) =>
              (tagNightCounts.get(right) ?? 0) -
              (tagNightCounts.get(left) ?? 0)
          )
        : allKnownTags
  )
  const getFilterTags = memo((known: string[], selected: string[]) =>
    sortTagsForDisplay([...new Set([...known, ...selected])])
  )
  const getVisibleTagFilterTags = memo(filterTagsByQuery)
  const getFilteredTagDays = memo(
    (tagDays: ReturnType<typeof buildTagDays>, filterTags: string[]) =>
      filterTags.length === 0
        ? tagDays
        : tagDays.filter((day) =>
            filterTags.every(
              (tag) =>
                day.entries.some((entry) => isSameTag(entry.tag, tag)) ||
                day.deleted.some(
                  (row) =>
                    row.entry !== undefined && isSameTag(row.entry.tag, tag)
                )
            )
          )
  )
  const getAllLogDays = memo(buildAllLogDays)
  const getFilteredLogDates = memo(
    (days: ReturnType<typeof buildTagDays>) =>
      new Set(days.map((day) => day.date))
  )
  const getTagStripDays = memo(buildTagStripDays)
  const scrollWhenSelectionChanges = memo(
    (date: string, stripDays: ReturnType<typeof buildTagStripDays>) => {
      if (date && stripDays.length > 0) {
        scrollTagStripToDate(date)
      }
    }
  )

  function selectTagsDay(date: string) {
    set({ tagsViewDate: date })
    tagsMessage = ""
  }

  // Scroll events fire per frame while dragging; collapse them so the
  // window slice recomputes at most once per animation frame.
  function handleTagStripScroll() {
    if (stripScrollFrame) {
      return
    }

    stripScrollFrame = frame(() => {
      stripScrollFrame = 0
      tagStripScrollLeft = tagStripElement?.scrollLeft ?? 0
      invalidate()
    })
  }

  function scrollTagStripToDate(date: string) {
    frame(() => {
      const strip = tagStripElement
      // Off-screen days are not in the DOM, so the target position comes
      // from the day's index instead of scrollIntoView.
      const index = tagStripDays.findIndex((day) => day.date === date)

      if (!strip || index === -1) {
        return
      }

      strip.scrollTo({
        left: index * stripDaySlot - (strip.clientWidth - stripDaySlot) / 2,
        behavior: tagStripHasPositioned ? "smooth" : "auto"
      })
      tagStripHasPositioned = true
    })
  }

  // Map wheel movement onto the strip's horizontal axis at a reduced rate,
  // so days glide by instead of flying past.
  function handleTagStripWheel(event: WheelEvent) {
    const strip = event.currentTarget

    if (!(strip instanceof HTMLElement)) {
      return
    }

    const delta =
      Math.abs(event.deltaY) > Math.abs(event.deltaX)
        ? event.deltaY
        : event.deltaX

    event.preventDefault()
    strip.scrollLeft += delta * 0.35
  }

  function toggleTagsFilterTag(tag: string) {
    const filterTags = props.tagsFilterTags

    set({
      tagsFilterTags: filterTags.includes(tag)
        ? filterTags.filter((item) => item !== tag)
        : [...filterTags, tag]
    })
  }

  function openTagPicker() {
    isTagPickerOpen = true
    props.setDayInUse(true)
    tagPickerSearch = ""
    frame(() => tagPickerSearchInput?.focus())
  }

  function closeTagPicker() {
    isTagPickerOpen = false
    props.setDayInUse(false)
  }

  function handleTagPickerBackdropClick(event: MouseEvent) {
    if (event.target === event.currentTarget) {
      closeTagPicker()
    }
  }

  const pendingPickerWrites = new Set<string>()

  async function toggleTagInPicker(tag: string) {
    const date = props.tagsViewDate
    const key = tag.toLocaleLowerCase()
    const pendingKey = JSON.stringify([date, key])
    if (pendingPickerWrites.has(pendingKey)) return
    pendingPickerWrites.add(pendingKey)

    try {
      const activeGroup = selectedTagDay?.activeGroups.find((group) => group.key === key)
      if (activeGroup) {
        await deleteTagGroup(activeGroup)
        return
      }
      const deletedGroup = selectedTagDay?.deletedGroups.find((group) => group.key === key)
      if (deletedGroup) {
        await restoreDeletedTagGroup(deletedGroup)
        return
      }
      // The store adopts the day's current note inside the insert transaction.
      const entry = await addUserTagEntry({ date, tag, comment: null })
      tagsMessage = ""
      set({
        tagEntries: mergeTagEntries(props.tagEntries, [entry])
      })
    } catch {
      tagsMessage = "Could not save that tag. Try again."
    } finally {
      pendingPickerWrites.delete(pendingKey)
      invalidate()
    }
  }

  async function createTagFromPicker() {
    if (!tagPickerCreateLabel) {
      return
    }

    const submittedSearch = tagPickerSearch

    await toggleTagInPicker(tagPickerCreateLabel)

    // Keep what was typed for the next tag while this one was being saved.
    if (tagPickerSearch === submittedSearch) {
      tagPickerSearch = ""
    }

    invalidate()
  }

  // Chip clicks patch the in-memory state with what the store reports back
  // instead of re-reading both tables, so toggles do not re-render every
  // chip or hit IndexedDB for the full history on each click.
  async function deleteTagGroup(group: TagChipGroup) {
    try {
      const result = await deleteTagEntries(
        group.entries.map((entry) => entry.id)
      )
      const removedIds = new Set(result.deletedIds)

      tagsMessage = ""
      set({
        tagEntries: props.tagEntries.filter(
          (entry) => !removedIds.has(entry.id)
        ),
        deletedTagRows: mergeDeletedRows(props.deletedTagRows, result.tombstones),
        sessionDeletedTagRows: [
          ...props.sessionDeletedTagRows,
          ...result.sessionRows
        ]
      })
    } catch {
      tagsMessage = "Could not delete that tag. Try again."
      invalidate()
    }
  }

  async function restoreDeletedTagGroup(group: DeletedTagChipGroup) {
    try {
      const result = await restoreTagEntries(group.rows)
      const removedTombstoneIds = new Set(result.removedTombstoneIds)
      const groupRowIds = new Set(group.rows.map((row) => row.id))
      // Entries the restore collapsed away keep their tombstones, but the
      // whole crossed-out chip goes away.
      const patch: Partial<TagsViewState> = {
        deletedTagRows: props.deletedTagRows.filter(
          (row) => !removedTombstoneIds.has(row.id)
        ),
        sessionDeletedTagRows: props.sessionDeletedTagRows.filter(
          (row) => !groupRowIds.has(row.id)
        )
      }

      if (result.restoredEntries.length > 0) {
        patch.tagEntries = mergeTagEntries(props.tagEntries, result.restoredEntries)
      }

      tagsMessage = ""
      set(patch)
    } catch {
      tagsMessage = "Could not restore that tag. Try again."
      invalidate()
    }
  }

  async function saveDayComment(event: Event, date: string, previous: string) {
    const input = event.currentTarget

    if (!(input instanceof HTMLTextAreaElement)) {
      return
    }

    const comment = normalizeNote(input.value) || null
    // The change event fires on blur, often from clicking another day, so
    // the selection can move while the write is pending. Capture the day
    // the editor belonged to and use it for both the write and the update.
    try {
      const { entries, tombstones } = await updateDayComment(date, comment, previous)

      // Deleted snapshots that hold the note change too, matching the store,
      // so a later restore keeps the new text.
      const changedRows = new Map(tombstones.map((row) => [row.id, row]))
      const withChangedRows = (rows: DeletedTagIdRow[]) =>
        rows.map((row) => changedRows.get(row.id) ?? row)

      tagsMessage =
        entries.length > 0
          ? ""
          : "That note was changed in another tab, so your edit was not saved. Check it and try again."
      set({
        tagEntries: mergeTagEntries(props.tagEntries, entries),
        deletedTagRows: withChangedRows(props.deletedTagRows),
        sessionDeletedTagRows: withChangedRows(props.sessionDeletedTagRows)
      })
    } catch {
      tagsMessage = "Could not save that note. Try again."
      invalidate()
    }
  }

  // Typing anywhere starts a tag search without clicking the search box
  // first. Only attached while the Tags view is open, so it never fights
  // the Explore view's handler. Escape closes the tag picker popup, or
  // backs out of the tag search.
  const stopKeydown = listen(window, "keydown", (event) => {
    handleTypeToSearchKeydown(
      event,
      isTagPickerOpen ? tagPickerSearchInput : tagsFilterSearchInput,
      () => {
        if (isTagPickerOpen) {
          closeTagPicker()
          invalidate()
          return "consumed"
        }

        set({ tagsFilterSearch: "" })
        return "clear"
      }
    )
  })

  function chips(
    activeGroups: TagChipGroup[],
    deletedGroups: DeletedTagChipGroup[]
  ): Child[] {
    return [
      activeGroups.map((group) =>
        h(
          "button",
          {
            key: group.key,
            type: "button",
            class: "tags-chip",
            title: group.title,
            on: { click: () => deleteTagGroup(group) }
          },
          formatTagLabel(group.label),
          " ",
          group.entries.length > 1 &&
            h("span", { class: "tag-count" }, `${group.entries.length}`)
        )
      ),
      " ",
      deletedGroups.map((group) =>
        h(
          "button",
          {
            key: group.key,
            type: "button",
            class: "tags-chip tags-crossed",
            title: group.title,
            on: { click: () => restoreDeletedTagGroup(group) }
          },
          formatTagLabel(group.label),
          " ",
          group.rows.length > 1 &&
            h("span", { class: "tag-count" }, `${group.rows.length}`)
        )
      )
    ]
  }

  function addTagsChip() {
    return h(
      "button",
      { type: "button", class: "tags-chip tags-add", on: { click: openTagPicker } },
      "+ Add tags"
    )
  }

  function render(): Child {
    // The Tags manager works on the raw stored dates, like import does. The
    // tag timing shift for analysis views does not apply here.
    const tagDays = getTagDays(props.tagEntries, props.sessionDeletedTagRows)

    selectedTagDay =
      tagDays.find((day) => day.date === props.tagsViewDate) ?? null
    const selectedDayNotes = getDayNotes(selectedTagDay)

    // The picker offers every label ever seen, including fully deleted
    // ones, so a tag whose last instance was deleted stays one click away.
    const allKnownTags = getAllKnownTags(props.tagEntries, props.deletedTagRows)
    const visibleTagPickerTags = getVisibleTagPickerTags(
      allKnownTags,
      tagPickerSearch
    )
    const tagPickerActiveKeys = new Set(
      selectedTagDay?.activeGroups.map((group) => group.key) ?? []
    )
    const tagPickerDeletedKeys = new Set(
      selectedTagDay?.deletedGroups.map((group) => group.key) ?? []
    )
    const createLabel = resolveUserTagLabel(tagPickerSearch, allKnownTags)

    tagPickerCreateLabel =
      !createLabel ||
      allKnownTags.some(
        (tag) => tag.toLocaleLowerCase() === createLabel.toLocaleLowerCase()
      )
        ? null
        : createLabel

    // The filter offers every known label, including fully deleted ones,
    // since day matching already counts crossed-out tags.
    const filterTags = getFilterTags(allKnownTags, props.tagsFilterTags)
    const visibleTagFilterTags = getVisibleTagFilterTags(
      getSortedTagFilterTags(
        props.tagSortMode,
        filterTags,
        props.tagNightCounts
      ),
      props.tagsFilterSearch
    )
    const filteredTagDays = getFilteredTagDays(tagDays, props.tagsFilterTags)
    // With no filter active the log lists every day in the data range, so
    // untagged days can be opened and tagged straight from the list.
    const allLogDays = getAllLogDays(props.dailyMetrics, tagDays, props.today)
    // The log always renders every day and hides non-matching rows with
    // CSS, so toggling a filter flips classes instead of rebuilding ~1500
    // row subtrees.
    const filteredLogDates = getFilteredLogDates(filteredTagDays)
    const isFiltering = props.tagsFilterTags.length > 0

    tagStripDays = getTagStripDays(
      props.dailyMetrics,
      tagDays,
      filteredTagDays,
      isFiltering,
      props.today
    )
    scrollWhenSelectionChanges(props.tagsViewDate, tagStripDays)

    const stripWindowStart = Math.max(
      0,
      Math.floor(tagStripScrollLeft / stripDaySlot) - stripWindowBuffer
    )
    const stripWindowEnd = Math.min(
      tagStripDays.length,
      Math.ceil((tagStripScrollLeft + tagStripWidth) / stripDaySlot) +
        stripWindowBuffer
    )
    const visibleStripDays = tagStripDays.slice(stripWindowStart, stripWindowEnd)
    const selectedDay = props.tagsViewDate

    return h(
      "section",
      { class: "settings-workspace", "aria-label": "Tag manager" },
      h(
        "div",
        { class: "settings-panel" },
        h(
          "div",
          { class: "tags-daily-log", "aria-label": "Days" },
          h(
            "div",
            { class: "log-heading" },
            h(
              "div",
              null,
              h("p", { class: "section-kicker" }, "Daily log"),
              " ",
              h(
                "h3",
                null,
                isFiltering
                  ? formatTagList(props.tagsFilterTags, " + ")
                  : "All days"
              )
            ),
            " ",
            h(
              "span",
              null,
              isFiltering
                ? `${filteredTagDays.length} of ${allLogDays.length} days`
                : `${allLogDays.length} days`
            )
          ),
          " ",
          tagStripDays.length > 0 &&
            h(
              "div",
              {
                class: "tags-day-strip",
                "aria-label": "Day timeline",
                ref: (node) => (tagStripElement = node),
                use: [
                  action(observeClientWidth, (width: number) => {
                    if (width !== tagStripWidth) {
                      tagStripWidth = width
                      invalidate()
                    }
                  })
                ],
                on: { scroll: handleTagStripScroll, wheel: handleTagStripWheel }
              },
              h("div", {
                class: "tags-strip-spacer",
                style: `width: ${stripWindowStart * stripDaySlot}px`
              }),
              " ",
              visibleStripDays.map((day) =>
                h(
                  "button",
                  {
                    key: day.date,
                    type: "button",
                    class: [
                      "tags-strip-day",
                      { selected: selectedDay === day.date, dimmed: day.dimmed }
                    ],
                    title: day.title,
                    on: { click: () => selectTagsDay(day.date) }
                  },
                  h(
                    "span",
                    { class: "tags-strip-bar-area" },
                    h("span", {
                      class: [
                        `tags-strip-bar ${day.tone}`,
                        { "tags-strip-empty": day.tagCount === 0 }
                      ],
                      style:
                        day.tagCount === 0 ? "" : `height: ${day.barHeight}%`
                    })
                  ),
                  " ",
                  h(
                    "small",
                    {
                      class: [
                        "tags-strip-label",
                        {
                          "tags-year": day.labelKind === "year",
                          "tags-day-hint": day.labelKind === "day"
                        }
                      ]
                    },
                    day.label ?? ""
                  )
                )
              ),
              " ",
              h("div", {
                class: "tags-strip-spacer",
                style: `width: ${(tagStripDays.length - stripWindowEnd) * stripDaySlot}px`
              })
            ),
          " ",
          selectedDay &&
            h(
              "div",
              {
                class: "tags-strip-day-panel",
                "aria-label": "Selected day tags"
              },
              h(
                "div",
                { class: "log-date" },
                h("strong", null, formatDate(selectedDay)),
                " ",
                h("small", null, selectedDay)
              ),
              " ",
              h(
                "div",
                { class: "tags-chip-list" },
                selectedTagDay &&
                  chips(
                    selectedTagDay.activeGroups,
                    selectedTagDay.deletedGroups
                  ),
                " ",
                addTagsChip()
              ),
              " ",
              selectedTagDay &&
                selectedTagDay.activeGroups.length > 0 &&
                h(
                  "details",
                  {
                    key: selectedDay,
                    class: "tags-comment-editor",
                    open: selectedDayNotes.some((note) => note.text !== "")
                  },
                  h("summary", null, selectedDayNotes.length > 1 ? "Day notes" : "Day note"),
                  " ",
                  h(
                    "div",
                    { class: "tags-comment-rows" },
                    selectedDayNotes.map(({ owner, text, tags }) => {
                      const ownerTags =
                        selectedDayNotes.length > 1 ? formatTagList(tags) : null

                      return h(
                        "label",
                        { key: owner },
                        ownerTags && h("span", { class: "tags-comment-owner" }, ownerTags),
                        h("textarea", {
                          "aria-label": ownerTags ? `Note for ${ownerTags}` : "Day note",
                          placeholder: "Add a note for this day",
                          rows: Math.min(8, text.split("\n").length),
                          value: text,
                          on: {
                            focus: () => props.setDayInUse(true),
                            blur: () => props.setDayInUse(false),
                            change: (event) => saveDayComment(event, selectedDay, text)
                          }
                        })
                      )
                    })
                  )
                )
            ),
          " ",
          tagsMessage &&
            h("p", { class: "tags-message", role: "status" }, tagsMessage),
          " ",
          h(
            "div",
            { class: "tags-filter-control" },
            h(
              "div",
              { class: "tag-control-heading" },
              h("h3", null, "Filter"),
              " ",
              h(
                "div",
                { class: "tag-sort", role: "group", "aria-label": "Sort tags" },
                tagSortModes.map((mode) =>
                  h(
                    "button",
                    {
                      type: "button",
                      class: { active: props.tagSortMode === mode.id },
                      "aria-pressed": props.tagSortMode === mode.id,
                      on: { click: () => props.setTagSortMode(mode.id) }
                    },
                    mode.label
                  )
                )
              )
            ),
            " ",
            filterTags.length > 0 &&
              h("input", {
                class: "tag-search",
                type: "search",
                placeholder: "Search tags",
                "aria-label": "Search tags",
                value: props.tagsFilterSearch,
                ref: (node) =>
                  (tagsFilterSearchInput = node as HTMLInputElement | null),
                on: {
                  input: (event) =>
                    set({
                      tagsFilterSearch: (event.currentTarget as HTMLInputElement)
                        .value
                    })
                }
              }),
            " ",
            h(
              "div",
              { class: "tag-picker" },
              visibleTagFilterTags.length > 0
                ? visibleTagFilterTags.map((tag) =>
                    h(
                      "button",
                      {
                        type: "button",
                        class: { active: props.tagsFilterTags.includes(tag) },
                        on: { click: () => toggleTagsFilterTag(tag) }
                      },
                      formatTagLabel(tag),
                      " ",
                      props.showTagCounts &&
                        h(
                          "span",
                          { class: "tag-count" },
                          `${props.tagNightCounts.get(tag) ?? 0}`
                        )
                    )
                  )
                : h(
                    "p",
                    { class: "empty-state" },
                    filterTags.length === 0
                      ? "Import Oura data or add tags to filter days."
                      : "No tags match your search."
                  )
            )
          ),
          " ",
          allLogDays.length === 0
            ? h(
                "p",
                { class: "tags-empty" },
                "Import Oura data or add your first tag above."
              )
            : [
                isFiltering &&
                  filteredTagDays.length === 0 &&
                  h(
                    "p",
                    { class: "tags-empty" },
                    "No tagged days match these filters."
                  ),
                " ",
                h(
                  "div",
                  {
                    class: [
                      "log-table tags-log-table",
                      {
                        "tags-no-matches":
                          isFiltering && filteredTagDays.length === 0
                      }
                    ]
                  },
                  h(
                    "div",
                    { class: "log-row header" },
                    h("span", null, "Date"),
                    " ",
                    h("span", null, "Tags")
                  ),
                  " ",
                  allLogDays.map((day) => {
                    const filteredOut =
                      isFiltering && !filteredLogDates.has(day.date)

                    return selectedDay === day.date
                      ? h(
                          "div",
                          {
                            key: day.date,
                            class: [
                              "log-row tags-log-row selected",
                              { "tags-filtered-out": filteredOut }
                            ],
                            "data-date": day.date
                          },
                          h(
                            "div",
                            { class: "log-date" },
                            h("strong", null, logRowText(day).date),
                            " ",
                            h("small", null, day.date)
                          ),
                          " ",
                          h(
                            "div",
                            { class: "tags-chip-list" },
                            chips(day.activeGroups, day.deletedGroups),
                            " ",
                            addTagsChip()
                          )
                        )
                      : h(
                          "button",
                          {
                            key: day.date,
                            type: "button",
                            class: ["log-row", { "tags-filtered-out": filteredOut }],
                            "data-date": day.date,
                            on: { click: () => selectTagsDay(day.date) }
                          },
                          h(
                            "div",
                            { class: "log-date" },
                            h("strong", null, logRowText(day).date),
                            " ",
                            h("small", null, day.date)
                          ),
                          " ",
                          h(
                            "span",
                            null,
                            logRowText(day).tags
                          )
                        )
                  })
                )
              ]
        )
      ),
      " ",
      isTagPickerOpen &&
        h(
          "div",
          {
            class: "tag-picker-backdrop",
            role: "presentation",
            on: { click: handleTagPickerBackdropClick }
          },
          h(
            "section",
            {
              class: "tags-picker-modal",
              role: "dialog",
              "aria-modal": "true",
              "aria-label": "Add tags",
              use: [action(trapFocus)]
            },
            h(
              "div",
              { class: "tags-picker-modal-header" },
              h(
                "div",
                null,
                h("p", { class: "section-kicker" }, "Tags for"),
                " ",
                h("h2", null, formatDate(selectedDay))
              ),
              " ",
              h(
                "button",
                {
                  type: "button",
                  class: "tags-picker-close",
                  on: { click: closeTagPicker }
                },
                "Close"
              )
            ),
            " ",
            h("input", {
              class: "tag-search",
              type: "search",
              placeholder: "Search or type a new tag",
              "aria-label": "Search tags",
              value: tagPickerSearch,
              ref: (node) =>
                (tagPickerSearchInput = node as HTMLInputElement | null),
              on: {
                input: (event) =>
                  (tagPickerSearch = (event.currentTarget as HTMLInputElement)
                    .value)
              }
            }),
            " ",
            h(
              "div",
              { class: "tag-picker" },
              visibleTagPickerTags.map((tag) => {
                const key = tag.toLocaleLowerCase()

                return h(
                  "button",
                  {
                    key: tag,
                    type: "button",
                    class: {
                      active: tagPickerActiveKeys.has(key),
                      "tags-crossed": tagPickerDeletedKeys.has(key)
                    },
                    on: { click: () => toggleTagInPicker(tag) }
                  },
                  formatTagLabel(tag)
                )
              }),
              " ",
              tagPickerCreateLabel
                ? h(
                    "button",
                    {
                      type: "button",
                      class: "tags-create",
                      on: { click: createTagFromPicker }
                    },
                    `Add "${formatTagLabel(tagPickerCreateLabel)}"`
                  )
                : visibleTagPickerTags.length === 0 &&
                    h("p", { class: "empty-state" }, "No tags match your search.")
            )
          )
        )
    )
  }

  return {
    update(next) {
      props = next
    },
    render,
    destroy() {
      stopKeydown()
      props.setDayInUse(false)

      for (const id of pendingFrames) {
        cancelAnimationFrame(id)
      }

      pendingFrames.clear()
    }
  }
}
