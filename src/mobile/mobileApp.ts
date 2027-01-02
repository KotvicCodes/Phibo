// The phone app: tag a day, write its note, and move both to the computer.
// It never shows or stores Oura scores.
import { formatInputDate, shiftDate } from "../dashboard/format"
import { formatTagLabel } from "../dashboard/tagLabels"
import { isSameTag, resolveUserTagLabel } from "../lib/tags/identity"
import { ouraTagLabels } from "../lib/oura/normalizer"
import {
  decryptPhoneTags,
  encryptPhoneTags,
  parsePhoneTags,
  PhoneTransferError
} from "../lib/tags/phoneTransfer"
import { listen, type Component } from "../ui/component"
import { h } from "../ui/dom"
import { fileEvent, reminderEvent, type PhiboBridge } from "./bridge"
import {
  addTag,
  countNotesWithoutTags,
  createPhoneState,
  getDayNote,
  getDayTags,
  rankTagNames,
  readPhoneState,
  removeTag,
  restoreTags,
  setNote,
  type PhoneState
} from "./phoneState"
import "./mobileApp.css"

export interface MobileAppProps {
  bridge: PhiboBridge
}

const settingsHash = "#settings"
const defaultReminder = 21 * 60
const maxNoteLength = 2000
const maxTagLength = 60
// Keeps the note within reach for people with hundreds of tags.
const shortListLength = 24
const eraseWindowMs = 10_000
const draftRetryMs = 5_000

const fileMessages: Record<string, string> = {
  saved: "Saved. Open it on your computer in Phibo's Settings.",
  failed: "The file was not saved. Try another place.",
  damaged:
    "The file was not saved, and the older file there may be damaged. Save again in another place.",
  "too large": "The file was not saved, because it is too large to restore.",
  unreadable: "Could not read that file. Try copying it to your phone first."
}

const formatDay = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(undefined, options).format(new Date(`${date}T12:00:00`))

const toTime = (minutes: number) =>
  [Math.floor(minutes / 60), minutes % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":")

export function createMobileApp(
  { bridge }: MobileAppProps,
  invalidate: () => void
): Component<MobileAppProps> {
  // Null when the stored tags exist but cannot be read. Nothing is saved
  // then, so they are not overwritten.
  let state: PhoneState | null = null
  let today = formatInputDate(new Date())
  let selectedDate = today
  let weekEnd = today
  // Whether to move on with the calendar, or stay on a day that was picked.
  let followsToday = true
  let search = ""
  let showAllTags = false
  // The note being typed, until it is saved. It keeps its own date, so
  // switching days cannot move it.
  let draft: { date: string; text: string } | null = null
  let draftTimer: ReturnType<typeof setTimeout> | undefined
  let error = ""
  let fileMessage = ""
  let isFileBusy = false
  let restoreCode = ""
  let reminder = bridge.getReminder()
  let reminderMessage = ""
  let eraseArmed = false
  let eraseTimer: ReturnType<typeof setTimeout> | undefined

  function load() {
    try {
      const stored = bridge.load()

      // A new code is stored at once, so the one on screen never changes.
      if (!stored) {
        state = createPhoneState()
        commit({ ...state })
        return
      }

      state = readPhoneState(stored)
    } catch {
      state = null
    }
  }

  // Shows a change only once it is stored.
  function commit(next: PhoneState) {
    if (next === state) {
      return true
    }

    // Never store what the next start would refuse to read.
    if (!parsePhoneTags(next) || !bridge.save(JSON.stringify(next))) {
      error = "Could not save that change. Check that your phone has free space."
      return false
    }

    state = next
    error = ""
    return true
  }

  // Stores the note but keeps the typed text on screen: the stored one is
  // trimmed, which would remove the space before the next word. False while it
  // could not be stored. It is then tried again.
  function storeDraft() {
    clearTimeout(draftTimer)

    if (!state || !draft || commit(setNote(state, draft.date, draft.text))) {
      return true
    }

    scheduleDraft(draftRetryMs)
    return false
  }

  function scheduleDraft(delay: number) {
    clearTimeout(draftTimer)
    draftTimer = setTimeout(() => {
      storeDraft()
      invalidate()
    }, delay)
  }

  // For when typing has ended.
  function saveDraft() {
    if (!storeDraft()) {
      return false
    }

    draft = null
    return true
  }

  // Stays on the day while its note is not stored, so it is not lost.
  function selectDate(date: string) {
    if (!saveDraft()) {
      return false
    }

    selectedDate = date
    followsToday = date === today
    search = ""
    showAllTags = false
    return true
  }

  function showWeek(end: string) {
    const nextEnd = end > today ? today : end

    if (selectDate(nextEnd)) {
      weekEnd = nextEnd
    }
  }

  // The app can stay open for days, so "today" is checked regularly. The open
  // day only changes on a return to the app: at midnight someone may be typing.
  function refreshToday(isReturn: boolean) {
    const now = formatInputDate(new Date())

    if (now !== today) {
      if (weekEnd === today) weekEnd = now
      today = now
      invalidate()
    }

    if (isReturn && followsToday && selectedDate !== today && selectDate(today)) {
      weekEnd = today
      invalidate()
    }
  }

  function add(tag: string) {
    if (state && commit(addTag(state, selectedDate, tag))) {
      search = ""
    }
  }

  async function saveTransferFile() {
    // An unsaved note would be missing from the file without a word.
    if (!saveDraft() || !state || isFileBusy) {
      return
    }

    isFileBusy = true
    fileMessage = ""

    try {
      bridge.saveFile(
        `phibo-phone-${today}.phibo`,
        await encryptPhoneTags(
          { tags: state.tags, removed: state.removed, notes: state.notes },
          state.code
        )
      )
    } catch {
      isFileBusy = false
      fileMessage = "Could not create the file."
      invalidate()
    }
  }

  function openFile() {
    isFileBusy = true
    fileMessage = ""
    bridge.openFile()
  }

  async function restoreFile(text: string) {
    // The field stays open for typing while this waits.
    const code = restoreCode
    isFileBusy = true

    try {
      const restored = await decryptPhoneTags(text, code)

      if (state && commit(restoreTags(state, restored, code))) {
        fileMessage = "Restored the tags from that file."
        restoreCode = ""
      }
    } catch (reason) {
      fileMessage =
        reason instanceof PhoneTransferError
          ? reason.message
          : "Could not restore that file."
    } finally {
      isFileBusy = false
      invalidate()
    }
  }

  function disarmErase() {
    clearTimeout(eraseTimer)
    eraseArmed = false
  }

  function armErase() {
    eraseArmed = true
    eraseTimer = setTimeout(() => {
      disarmErase()
      invalidate()
    }, eraseWindowMs)
  }

  function erase() {
    // A restore that is still running would bring the tags back.
    if (isFileBusy) {
      return
    }

    disarmErase()

    if (!bridge.erase()) {
      error = "Could not delete the tags. Try again."
      return
    }

    clearTimeout(draftTimer)
    draft = null
    error = ""
    fileMessage = "All tags and notes were deleted from this phone."
    load()
  }

  // Reads the result once, whether the page saw the dialog close or was
  // restarted while it was open.
  function takeFileResult() {
    const result = bridge.takeFileResult()

    if (!result) {
      return
    }

    isFileBusy = false
    fileMessage = fileMessages[result] ?? ""

    if (result === "opened") {
      const text = bridge.takeOpenedFile()

      if (restoreCode) {
        void restoreFile(text)
      } else {
        // The restart also cleared the code that was typed.
        fileMessage =
          "Android closed Phibo while you chose the file. Enter the code and choose it again."
      }
    }
  }

  load()
  takeFileResult()

  if (fileMessage) {
    location.replace(settingsHash)
  }

  const release = [
    listen(document, "visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        saveDraft()
        disarmErase()
      } else {
        refreshToday(true)
      }
      invalidate()
    }),
    listen(window, "hashchange", () => {
      saveDraft()
      disarmErase()
      invalidate()
    }),
    listen(window, fileEvent, () => {
      takeFileResult()
      invalidate()
    }),
    listen(window, reminderEvent, (event: Event) => {
      reminder = bridge.getReminder()
      reminderMessage =
        (event as CustomEvent<string>).detail === "denied"
          ? "Notifications are blocked. Allow them for Phibo in Android's settings."
          : ""
      invalidate()
    })
  ]
  const clock = setInterval(() => refreshToday(false), 30_000)

  function weekStrip(current: PhoneState) {
    const days = Array.from({ length: 7 }, (_, index) => shiftDate(weekEnd, index - 6))
    const isCurrentWeek = weekEnd === today

    return h(
      "nav",
      { class: "mobile-week", "aria-label": "Days" },
      h(
        "button",
        {
          type: "button",
          class: "mobile-week-move",
          "aria-label": "Earlier week",
          on: { click: () => showWeek(shiftDate(weekEnd, -7)) }
        },
        "‹"
      ),
      days.map((date) => {
        const count = getDayTags(current, date).length

        return h(
          "button",
          {
            key: date,
            type: "button",
            class: ["mobile-day", { "mobile-selected": date === selectedDate }],
            "aria-pressed": date === selectedDate,
            "aria-label": `${formatDay(date, { weekday: "long", day: "numeric", month: "long" })}, ${count} ${count === 1 ? "tag" : "tags"}`,
            on: { click: () => selectDate(date) }
          },
          h("span", null, formatDay(date, { weekday: "narrow" })),
          h("strong", null, String(Number(date.slice(8)))),
          h("span", { class: "mobile-day-count" }, count > 0 ? String(count) : "")
        )
      }),
      h(
        "button",
        {
          type: "button",
          class: "mobile-week-move",
          "aria-label": "Later week",
          disabled: isCurrentWeek,
          on: { click: () => showWeek(shiftDate(weekEnd, 7)) }
        },
        "›"
      )
    )
  }

  function dayView(current: PhoneState) {
    const dayTags = getDayTags(current, selectedDate)
    const names = rankTagNames(current, ouraTagLabels)
    const query = search.trim().toLocaleLowerCase()
    const available = names.filter(
      (name) => !dayTags.some((tag) => isSameTag(tag.tag, name))
    )
    const matches = available.filter(
      (name) =>
        name.toLocaleLowerCase().includes(query) ||
        formatTagLabel(name).toLocaleLowerCase().includes(query)
    )
    const listed =
      showAllTags || query !== "" ? matches : matches.slice(0, shortListLength)
    const typed = resolveUserTagLabel(search, names)
    const isNew = typed !== null && !names.some((name) => isSameTag(name, typed))
    const note =
      draft?.date === selectedDate ? draft.text : getDayNote(current, selectedDate)

    return [
      weekStrip(current),
      h(
        "section",
        { class: "mobile-section" },
        h(
          "h1",
          null,
          selectedDate === today ? "Today, " : "",
          formatDay(selectedDate, { weekday: "long", day: "numeric", month: "long" })
        ),
        dayTags.length === 0
          ? h("p", { class: "mobile-hint" }, "No tags yet.")
          : h(
              "div",
              { class: "mobile-chips", role: "group", "aria-label": "Tags on this day" },
              dayTags.map((tag) =>
                h(
                  "button",
                  {
                    key: tag.id,
                    type: "button",
                    class: "mobile-chip mobile-selected",
                    "aria-label": `Remove ${formatTagLabel(tag.tag)}`,
                    on: { click: () => state && commit(removeTag(state, tag.id)) }
                  },
                  h("span", { class: "mobile-chip-name" }, formatTagLabel(tag.tag)),
                  h("span", { "aria-hidden": "true" }, "×")
                )
              )
            )
      ),
      h(
        "section",
        { class: "mobile-section" },
        h(
          "form",
          {
            on: {
              submit: (event) => {
                event.preventDefault()
                if (typed) add(typed)
              }
            }
          },
          h("input", {
            type: "text",
            class: "mobile-input",
            "aria-label": "Find or add a tag",
            placeholder: "Find or add a tag",
            autocomplete: "off",
            // The keyboard would turn the name of a tag into a word it knows.
            autocorrect: "off",
            enterkeyhint: "done",
            maxlength: maxTagLength,
            value: search,
            on: {
              input: (event) => {
                search = (event.currentTarget as HTMLInputElement).value
              }
            }
          })
        ),
        h(
          "div",
          { class: "mobile-chips", role: "group", "aria-label": "Tags to add" },
          isNew &&
            h(
              "button",
              {
                key: "new",
                type: "button",
                class: "mobile-chip mobile-chip-new",
                on: { click: () => add(typed) }
              },
              h("span", { class: "mobile-chip-name" }, `Add "${formatTagLabel(typed)}"`)
            ),
          listed.map((name) =>
            h(
              "button",
              {
                key: `tag-${name}`,
                type: "button",
                class: "mobile-chip",
                "aria-label": `Add ${formatTagLabel(name)}`,
                on: { click: () => add(name) }
              },
              h("span", { class: "mobile-chip-name" }, formatTagLabel(name))
            )
          ),
          listed.length < matches.length &&
            h(
              "button",
              {
                key: "all",
                type: "button",
                class: "mobile-link",
                on: { click: () => { showAllTags = true } }
              },
              `Show all ${matches.length} tags`
            )
        )
      ),
      h(
        "section",
        { class: "mobile-section" },
        h(
          "label",
          null,
          h("strong", null, "Note"),
          h("textarea", {
            key: selectedDate,
            class: "mobile-input",
            rows: 3,
            maxlength: maxNoteLength,
            placeholder: "Anything worth remembering about this day",
            value: note,
            on: {
              input: (event) => {
                draft = {
                  date: selectedDate,
                  text: (event.currentTarget as HTMLTextAreaElement).value
                }
                scheduleDraft(800)
              },
              blur: saveDraft
            }
          })
        ),
        note.trim() !== "" &&
          dayTags.length === 0 &&
          h(
            "p",
            { class: "mobile-hint" },
            "Add a tag too. Notes move to your computer together with a tag."
          )
      )
    ]
  }

  function settingsView(current: PhoneState) {
    const strandedNotes = countNotesWithoutTags(current)

    return [
      h(
        "section",
        { class: "mobile-section" },
        h("h1", null, "Send to your computer"),
        h(
          "p",
          null,
          "Save a file and copy it to your computer, by cable, Quick Share or cloud drive. In Phibo there, open Settings, enter this code and choose the file."
        ),
        h("output", { class: "mobile-code", "aria-label": "Your code" }, current.code),
        h(
          "p",
          { class: "mobile-hint" },
          "The file is encrypted and only opens with this code. Send the code separately, and keep a copy: you also need it to restore."
        ),
        h(
          "button",
          {
            type: "button",
            class: "mobile-button",
            disabled:
              isFileBusy ||
              current.tags.length + current.removed.length + current.notes.length === 0,
            on: { click: () => void saveTransferFile() }
          },
          isFileBusy ? "Working" : "Save file"
        ),
        strandedNotes > 0 &&
          h(
            "p",
            { class: "mobile-hint" },
            `${strandedNotes} ${strandedNotes === 1 ? "note has" : "notes have"} no tag on the same day, so your computer will not show ${strandedNotes === 1 ? "it" : "them"} yet.`
          ),
        fileMessage && h("p", { role: "status", class: "mobile-status" }, fileMessage)
      ),
      h(
        "section",
        { class: "mobile-section" },
        h("h2", null, "Daily reminder"),
        h(
          "div",
          { class: "mobile-row" },
          h(
            "label",
            { class: "mobile-row" },
            h("input", {
              type: "checkbox",
              checked: reminder >= 0,
              on: {
                change: (event) => {
                  const input = event.currentTarget as HTMLInputElement
                  const minutes = input.checked ? defaultReminder : -1

                  // Shows the stored setting until Android has answered.
                  input.checked = reminder >= 0
                  bridge.setReminder(minutes)
                }
              }
            }),
            "Remind me to tag"
          ),
          reminder >= 0 &&
            h("input", {
              type: "time",
              class: "mobile-input mobile-time",
              "aria-label": "Reminder time",
              value: toTime(reminder),
              on: {
                change: (event) => {
                  const input = event.currentTarget as HTMLInputElement
                  const [hours, minutes] = input.value.split(":").map(Number)

                  input.value = toTime(reminder)

                  if (Number.isInteger(hours) && Number.isInteger(minutes)) {
                    bridge.setReminder(hours * 60 + minutes)
                  }
                }
              }
            })
        ),
        reminderMessage &&
          h("p", { role: "status", class: "mobile-status" }, reminderMessage)
      ),
      h(
        "section",
        { class: "mobile-section" },
        h("h2", null, "Restore from a file"),
        h(
          "p",
          null,
          "For a new phone or after reinstalling. Tags already here stay, and this phone continues with the code you enter."
        ),
        h("input", {
          type: "text",
          class: "mobile-input mobile-code-input",
          "aria-label": "Code of the file",
          placeholder: "XXXX-XXXX-XXXX-XXXX",
          autocapitalize: "characters",
          autocomplete: "off",
          spellcheck: "false",
          value: restoreCode,
          on: {
            input: (event) => {
              restoreCode = (event.currentTarget as HTMLInputElement).value
            }
          }
        }),
        h(
          "button",
          {
            type: "button",
            class: "mobile-button",
            disabled: isFileBusy || !restoreCode.trim(),
            on: { click: openFile }
          },
          "Choose file"
        )
      ),
      eraseSection(
        "Delete everything",
        "Deletes all tags and notes from this phone. Your computer keeps what you already sent."
      ),
      h("p", { class: "mobile-hint" }, `Phibo ${bridge.getVersion()}. Works offline and cannot use the internet.`)
    ]
  }

  function eraseSection(title: string, text: string) {
    return h(
      "section",
      { class: "mobile-section" },
      h("h2", null, title),
      h("p", null, text),
      // "Keep my tags" takes the place of the first button, so a double tap
      // cannot delete anything.
      eraseArmed
        ? [
            h(
              "button",
              { key: "keep", type: "button", class: "mobile-button", on: { click: disarmErase } },
              "Keep my tags"
            ),
            h(
              "button",
              {
                key: "erase",
                type: "button",
                class: "mobile-button mobile-danger",
                disabled: isFileBusy,
                on: { click: erase }
              },
              "Delete everything now"
            )
          ]
        : h(
            "button",
            {
              key: "arm",
              type: "button",
              class: "mobile-button mobile-danger",
              disabled: isFileBusy,
              on: { click: armErase }
            },
            "Delete all tags"
          )
    )
  }

  return {
    update() {},
    render() {
      const isSettings = location.hash === settingsHash

      return h(
        "main",
        { class: "mobile" },
        h(
          "header",
          { class: "mobile-header" },
          h("strong", null, "Phibo"),
          h(
            "button",
            {
              type: "button",
              class: "mobile-link",
              on: {
                // Not through the history: it has no step back when a restart
                // opened Settings. MainActivity's back button does the same.
                click: () => location.replace(isSettings ? "#" : settingsHash)
              }
            },
            isSettings ? "Back to tags" : "Send and settings"
          )
        ),
        error && h("p", { role: "alert", class: "mobile-alert" }, error),
        state === null
          ? eraseSection(
              "Your tags could not be opened",
              "Close Phibo and open it again. If that does not help, start over and restore your last saved file."
            )
          : isSettings
            ? settingsView(state)
            : dayView(state)
      )
    },
    destroy() {
      clearInterval(clock)
      clearTimeout(draftTimer)
      clearTimeout(eraseTimer)
      release.forEach((stop) => stop())
    }
  }
}
