// Toolbar popup entry. Plain TypeScript without JSX: with no UI framework
// installed, Plasmo only discovers popup entries with a .tsx or .jsx
// extension, then simply imports this module.
import { mountComponent } from "../ui/component"
import { createPopupPage } from "./popupPage"

document.title = "Phibo"
mountComponent(
  document.getElementById("__plasmo") ?? document.body,
  createPopupPage,
  {}
)
