import "../theme.css"
import { mountComponent } from "../ui/component"
import { createMobileApp } from "./mobileApp"

const container = document.getElementById("app")!

// Removes the hint for a WebView too old to run this script.
container.replaceChildren()
mountComponent(container, createMobileApp, { bridge: window.phiboAndroid })
