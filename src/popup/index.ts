// Toolbar popup entry, loaded by index.html next to it.
import { mountComponent } from "../ui/component"
import { createPopupPage } from "./popupPage"

mountComponent(
  document.getElementById("app") ?? document.body,
  createPopupPage,
  {}
)
