// Dashboard tab entry, loaded by dashboard.html next to it. The shared styles
// load first so component styles can refine them.
import "../theme.css"
import "../dashboard/shared.css"
import { createDashboardPage } from "../dashboard/dashboardPage"
import { mountComponent } from "../ui/component"

mountComponent(
  document.getElementById("app") ?? document.body,
  createDashboardPage,
  { supportsApiSync: true }
)
