// Dashboard entry of the desktop app, the counterpart of tabs/dashboard.ts
// in the extension.
import "../theme.css"
import "../dashboard/shared.css"
import { createDashboardPage } from "../dashboard/dashboardPage"
import { mountComponent } from "../ui/component"

void navigator.storage.persist()

mountComponent(document.getElementById("app")!, createDashboardPage, {
  // The desktop app blocks all network access, so it only imports files.
  supportsApiSync: false
})
