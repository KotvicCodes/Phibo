// Electron main process of the desktop app. It serves the built dashboard
// from its own scheme and gives the page no bridge to the computer: there is
// no preload script and no IPC. The rules it enforces live in policy.ts.
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  app,
  BrowserWindow,
  Menu,
  nativeTheme,
  protocol,
  session,
  shell,
  type MenuItemConstructorOptions,
  type Session
} from "electron"
import {
  appScheme,
  appUrl,
  contentSecurityPolicy,
  isAllowedExternalUrl,
  isAllowedPermission,
  isAllowedRequest,
  resolveAppFile
} from "./policy"

const rendererRoot = join(import.meta.dirname, "renderer")
const isDevelopment = !app.isPackaged

let mainWindow: BrowserWindow | null = null

// A real origin, so IndexedDB and localStorage work and persist.
protocol.registerSchemesAsPrivileged([
  { scheme: appScheme, privileges: { standard: true, secure: true } }
])

app.enableSandbox()

// Requests the browser engine makes for itself bypass the page's policy and
// the session's request filter, and so do WebRTC connections over TCP. With
// no host resolvable, not even an IP address, they fail too.
app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND")

// Windows looks for a proxy configuration on the local network by default,
// which is a request of its own. An offline app needs no proxy.
app.commandLine.appendSwitch("no-proxy-server")

// The spell checker downloads dictionaries as soon as a session exists, so
// it has to be stopped here rather than once the app is ready.
app.on("session-created", (created) => {
  created.setSpellCheckerEnabled(false)
  created.setSpellCheckerLanguages([])
})

// Keeps a development build away from the installed app's health data.
if (isDevelopment && !app.commandLine.hasSwitch("user-data-dir")) {
  app.setPath("userData", join(app.getPath("appData"), "Phibo Development"))
}

function configureSession(target: Session) {
  target.protocol.handle(appScheme, async (request) => {
    const file = resolveAppFile(request.url, rendererRoot)

    if (!file) {
      return new Response(null, { status: 404 })
    }

    try {
      return new Response(await readFile(file.path), {
        headers: {
          "Content-Security-Policy": contentSecurityPolicy,
          "Content-Type": file.contentType,
          "X-Content-Type-Options": "nosniff"
        }
      })
    } catch {
      return new Response(null, { status: 404 })
    }
  })

  target.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isAllowedRequest(details.url, isDevelopment) })
  })

  target.setPermissionRequestHandler((_contents, permission, callback, details) =>
    callback(isAllowedPermission(permission, details.requestingUrl))
  )
  target.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    isAllowedPermission(permission, requestingOrigin)
  )
  target.setDevicePermissionHandler(() => false)
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 480,
    minHeight: 480,
    title: "Phibo",
    // The page colors of theme.css, shown until the page has loaded.
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#121613" : "#ebe7dc",
    show: false,
    webPreferences: {
      contextIsolation: true,
      devTools: isDevelopment,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  })

  mainWindow = window
  window.once("ready-to-show", () => window.show())
  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null
    }
  })
  void window.loadURL(appUrl)
}

app.on("web-contents-created", (_event, contents) => {
  // WebRTC sends UDP packets past every other rule. Without a proxy, this
  // policy leaves it no way to send any.
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp")

  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url)
    }

    return { action: "deny" }
  })

  // The dashboard is one page, so any navigation (a file dropped outside the
  // import panel, for example) would only replace it.
  contents.on("will-navigate", (event) => event.preventDefault())
  contents.on("will-attach-webview", (event) => event.preventDefault())

  // Electron has no context menu of its own.
  contents.on("context-menu", (_menuEvent, params) => {
    const template: MenuItemConstructorOptions[] = params.isEditable
      ? [{ role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }]
      : params.selectionText
        ? [{ role: "copy" }]
        : []

    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup()
    }
  })
})

function buildMenu() {
  const isMac = process.platform === "darwin"
  const view: MenuItemConstructorOptions[] = [
    { role: "reload" },
    ...(isDevelopment ? [{ role: "toggleDevTools" as const }] : []),
    { type: "separator" },
    { role: "resetZoom" },
    { role: "zoomIn" },
    { role: "zoomOut" },
    { type: "separator" },
    { role: "togglefullscreen" }
  ]

  return Menu.buildFromTemplate([
    ...(isMac ? [{ role: "appMenu" as const }] : []),
    { role: "fileMenu" },
    { role: "editMenu" },
    { label: "View", submenu: view },
    { role: "windowMenu" }
  ])
}

// Two processes cannot share one database folder, so a second launch only
// brings the open window forward.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on("second-instance", () => {
    if (!mainWindow) {
      createWindow()
      return
    }

    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }

    mainWindow.focus()
  })

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit()
    }
  })

  void app.whenReady().then(() => {
    configureSession(session.defaultSession)
    Menu.setApplicationMenu(buildMenu())
    createWindow()

    app.on("activate", () => {
      if (!mainWindow) {
        createWindow()
      }
    })
  })
}
