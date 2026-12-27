// Dashboard tab entry. Plasmo builds tabs/dashboard.html around this
// script; the shared styles load first so component styles can refine them.
import "../dashboard/shared.css"
import { createDashboardPage } from "../dashboard/dashboardPage"
import { mountComponent } from "../ui/component"

document.title = "Phibo Dashboard"
mountComponent(
  document.getElementById("__plasmo") ?? document.body,
  createDashboardPage,
  { supportsApiSync: true }
)
