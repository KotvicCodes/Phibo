import type { AuthTokenRow } from "../lib/db/types"
import type { Component } from "../ui/component"
import { action, h } from "../ui/dom"
import { trapFocus } from "./focusTrap"
import { OURA_APPLICATIONS_URL, OURA_SYNC_SCOPES } from "../lib/oura/oauth"
import { formatConnectionDate } from "./format"
import "./importModal.css"

export interface ImportModalProps {
  hasLocalData: boolean
  isImporting: boolean
  importMessage: string
  isOuraConnected: boolean
  isEditingToken: boolean
  savedOuraToken: AuthTokenRow | null
  hasLegacyToken: boolean
  isSyncing: boolean
  syncMessage: string
  clientId: string
  clientSecret: string
  redirectUri: string
  startDate: string
  endDate: string
  setClientId: (value: string) => void
  setClientSecret: (value: string) => void
  setStartDate: (value: string) => void
  setEndDate: (value: string) => void
  onClose: () => void
  onImportFiles: (files: File[]) => void
  onConnect: () => void
  onSync: () => void
  onDisconnect: () => void
  onChangeConnection: () => void
  onCancelConnectionChange: () => void
}

const ouraApplicationsUrl = OURA_APPLICATIONS_URL
const requestedScopes = OURA_SYNC_SCOPES.join(" ")

function inputValue(event: Event) {
  return (event.currentTarget as HTMLInputElement).value
}

export function createImportModal(
  initialProps: ImportModalProps
): Component<ImportModalProps> {
  let props = initialProps
  let importFileInput: HTMLInputElement | null = null

  function handleBackdropClick(event: MouseEvent) {
    if (event.target === event.currentTarget) {
      props.onClose()
    }
  }

  function handleFileInput(event: Event) {
    const input = event.currentTarget

    if (!(input instanceof HTMLInputElement)) {
      return
    }

    props.onImportFiles(Array.from(input.files ?? []))
    input.value = ""
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault()

    // A second import while one runs would race the first; ignore drops
    // until it finishes, matching the disabled file button.
    if (props.isImporting) {
      return
    }

    props.onImportFiles(Array.from(event.dataTransfer?.files ?? []))
  }

  function submitWith(run: () => void) {
    return (event: SubmitEvent) => {
      event.preventDefault()
      run()
    }
  }

  function dateField(label: string, value: string, set: (value: string) => void) {
    return h(
      "label",
      null,
      h("span", null, label),
      " ",
      h("input", {
        value,
        type: "date",
        on: { input: (event) => set(inputValue(event)) }
      })
    )
  }

  function applicationsLink(text: string) {
    return h(
      "a",
      { href: ouraApplicationsUrl, target: "_blank", rel: "noreferrer" },
      text
    )
  }

  function connectedPanel(token: AuthTokenRow) {
    return h(
      "div",
      { class: "import-connection-panel" },
      h(
        "div",
        { class: "import-connection-status" },
        h(
          "div",
          null,
          h("span", null, "Connected"),
          " ",
          h("strong", null, formatConnectionDate(token.lastValidatedAt))
        ),
        " ",
        h(
          "div",
          null,
          h("span", null, "Access renews"),
          " ",
          h(
            "strong",
            null,
            token.refreshToken ? "Automatically" : formatConnectionDate(token.expiresAt)
          )
        ),
        " ",
        h(
          "div",
          null,
          h("span", null, "Last synced"),
          " ",
          h("strong", null, formatConnectionDate(token.lastSyncedAt))
        )
      ),
      " ",
      h(
        "form",
        {
          class: "import-sync-form import-connected",
          on: { submit: submitWith(() => props.onSync()) }
        },
        dateField("Start", props.startDate, props.setStartDate),
        " ",
        dateField("End", props.endDate, props.setEndDate),
        " ",
        h(
          "div",
          { class: "import-connection-actions" },
          h(
            "button",
            { type: "submit", disabled: props.isSyncing },
            props.isSyncing ? "Syncing" : "Sync data"
          ),
          " ",
          h(
            "button",
            {
              type: "button",
              class: "import-secondary",
              on: { click: () => props.onChangeConnection() }
            },
            "Reconnect"
          ),
          " ",
          h(
            "button",
            {
              type: "button",
              class: "import-danger",
              on: { click: () => props.onDisconnect() }
            },
            "Disconnect"
          )
        ),
        " ",
        h("p", null, props.syncMessage)
      )
    )
  }

  function connectForm() {
    return h(
      "form",
      {
        class: "import-sync-form",
        on: { submit: submitWith(() => props.onConnect()) }
      },
      props.hasLegacyToken &&
        h(
          "p",
          { class: "import-key-help" },
          "Oura stopped accepting personal access tokens in December 2025. Connect an Oura application below to keep syncing."
        ),
      " ",
      h(
        "ol",
        { class: "import-key-help import-oauth-steps" },
        h(
          "li",
          null,
          "Create an application in ",
          applicationsLink("Oura API Applications"),
          "."
        ),
        " ",
        h(
          "li",
          null,
          "Set its redirect URI to ",
          props.redirectUri
            ? h("code", { class: "import-redirect-uri" }, props.redirectUri)
            : "the address shown in the Phibo extension",
          " and enable the scopes ",
          h("code", null, requestedScopes),
          "."
        ),
        " ",
        h("li", null, "Paste its client ID and secret, then connect.")
      ),
      " ",
      h(
        "label",
        null,
        h("span", null, "Client ID"),
        " ",
        h("input", {
          value: props.clientId,
          type: "text",
          autocomplete: "off",
          spellcheck: "false",
          on: { input: (event) => props.setClientId(inputValue(event)) }
        })
      ),
      " ",
      h(
        "label",
        null,
        h("span", null, "Client secret"),
        " ",
        h("input", {
          value: props.clientSecret,
          type: "password",
          autocomplete: "off",
          placeholder: props.savedOuraToken?.source === "oauth" ? "Keep saved secret" : "",
          on: { input: (event) => props.setClientSecret(inputValue(event)) }
        })
      ),
      " ",
      dateField("Start", props.startDate, props.setStartDate),
      " ",
      dateField("End", props.endDate, props.setEndDate),
      " ",
      h(
        "div",
        { class: "import-connection-actions" },
        h(
          "button",
          { type: "submit", disabled: props.isSyncing },
          props.isSyncing ? "Connecting" : "Connect & sync"
        ),
        " ",
        props.savedOuraToken?.source === "oauth" &&
          h(
            "button",
            {
              type: "button",
              class: "import-secondary",
              on: { click: () => props.onCancelConnectionChange() }
            },
            "Cancel"
          )
      ),
      " ",
      h("p", null, props.syncMessage)
    )
  }

  function render() {
    return h(
      "div",
      {
        class: "import-modal-backdrop",
        role: "presentation",
        on: { click: handleBackdropClick }
      },
      h(
        "section",
        {
          class: "import-modal",
          role: "dialog",
          "aria-modal": "true",
          "aria-labelledby": "import-modal-title",
          use: [action(trapFocus)]
        },
        h(
          "div",
          { class: "import-modal-header" },
          h(
            "div",
            null,
            h(
              "p",
              { class: "section-kicker" },
              props.hasLocalData ? "Local data" : "Private import"
            ),
            " ",
            h("h2", { id: "import-modal-title" }, "Import Oura data")
          ),
          " ",
          h(
            "button",
            {
              type: "button",
              class: "import-modal-close",
              on: { click: () => props.onClose() }
            },
            "Close"
          )
        ),
        " ",
        h(
          "div",
          { class: "import-modal-grid" },
          h(
            "section",
            { class: "import-modal-instructions" },
            h(
              "p",
              null,
              "Download your Oura personal data export, then import it here. Files are read locally and never uploaded."
            ),
            " ",
            h(
              "ol",
              { class: "import-steps" },
              h(
                "li",
                null,
                "Open ",
                h(
                  "a",
                  {
                    href: "https://membership.ouraring.com",
                    target: "_blank",
                    rel: "noreferrer"
                  },
                  "Oura Membership Hub"
                )
              ),
              " ",
              h(
                "li",
                null,
                "Choose Export data, request your data, then download the export."
              ),
              " ",
              h("li", null, "Import the ZIP, JSON, or CSV files into Phibo.")
            )
          ),
          " ",
          h(
            "div",
            {
              class: "import-panel",
              role: "group",
              "aria-label": "Import Oura export files",
              on: {
                dragover: (event) => event.preventDefault(),
                drop: handleDrop
              }
            },
            h("input", {
              class: "import-file-input",
              type: "file",
              accept: ".zip,.json,.csv",
              multiple: true,
              ref: (node) => (importFileInput = node as HTMLInputElement | null),
              on: { change: handleFileInput }
            }),
            " ",
            h(
              "div",
              null,
              h(
                "strong",
                null,
                props.isImporting ? "Importing Oura export" : "Drop Oura export here"
              ),
              " ",
              h(
                "span",
                null,
                "Supports the Oura ZIP or CSVs like dailysleep, dailyreadiness, dailyactivity, dailyspo2, dailystress, dailyresilience, dailycardiovascularage, sleepmodel, workout, vo2max, and enhancedtag."
              )
            ),
            " ",
            h(
              "button",
              {
                type: "button",
                disabled: props.isImporting,
                on: { click: () => importFileInput?.click() }
              },
              props.isImporting ? "Reading files" : "Choose files"
            ),
            " ",
            h("p", null, props.importMessage)
          )
        ),
        " ",
        h(
          "details",
          {
            class: "import-advanced-sync",
            open: props.isOuraConnected || props.isEditingToken
          },
          h("summary", null, "Automatic sync with the Oura API"),
          " ",
          h(
            "div",
            { class: "import-sync-strip compact" },
            h(
              "div",
              null,
              h(
                "p",
                { class: "section-kicker" },
                props.isOuraConnected ? "Connected locally" : "Optional"
              ),
              " ",
              h(
                "h2",
                null,
                props.isOuraConnected
                  ? "Oura connected on this device"
                  : "Connect your Oura application"
              ),
              " ",
              h(
                "p",
                { class: "import-privacy-note" },
                "Your application's client ID, secret, and Oura tokens are stored only on this device and sent only to Oura. Import is the recommended path if you prefer not to grant API access."
              )
            ),
            " ",
            props.isOuraConnected && props.savedOuraToken
              ? connectedPanel(props.savedOuraToken)
              : connectForm()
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
    destroy() {}
  }
}
