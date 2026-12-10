import logoUrl from "../../assets/phibo-mark.svg"
import { openDashboardButton } from "../components/openDashboardButton"
import type { Component } from "../ui/component"
import { h } from "../ui/dom"
import "./popup.css"

// The extension's toolbar popup: a short intro and a button that opens the
// dashboard in a tab.
export function createPopupPage(): Component<Record<string, never>> {
  const dashboardUrl = chrome.runtime.getURL("tabs/dashboard.html")

  return {
    update() {},
    render: () =>
      h(
        "main",
        { class: "popup" },
        h(
          "div",
          { class: "popup-brand" },
          h("img", { class: "popup-logo", src: logoUrl, alt: "" }),
          h("p", { class: "popup-eyebrow" }, "Phibo")
        ),
        h("h1", null, "Phibo"),
        h(
          "p",
          { class: "popup-description" },
          "Explore how your daily tags relate to sleep, readiness, and activity. Everything stays on this device."
        ),
        openDashboardButton(dashboardUrl)
      ),
    destroy() {}
  }
}
