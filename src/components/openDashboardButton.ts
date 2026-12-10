import { h, type VElement } from "../ui/dom"
import "./openDashboardButton.css"

// Opens the dashboard in a new tab. Rendered by the popup.
export function openDashboardButton(href: string): VElement {
  function openDashboard(event: MouseEvent) {
    if (!href) {
      return
    }

    event.preventDefault()

    if (globalThis.chrome?.tabs?.create) {
      globalThis.chrome.tabs.create({ url: href })
      return
    }

    window.open(href, "_blank", "noopener")
  }

  return h(
    "a",
    {
      class: "open-dashboard-button",
      href,
      target: "_blank",
      rel: "noreferrer",
      on: { click: openDashboard }
    },
    "Open Dashboard"
  )
}
