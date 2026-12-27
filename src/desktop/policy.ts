// The security rules of the desktop app, kept free of Electron imports so
// they can be tested directly. main.ts applies them.
import { isAbsolute, join, relative, resolve } from "node:path"

export const appScheme = "phibo"
export const appOrigin = `${appScheme}://app`
export const appUrl = `${appOrigin}/index.html`

// The desktop app never talks to the network, so scripts may load only from
// the app itself and nothing may connect anywhere. Charts position elements
// through style attributes, which is all the inline styling allows.
export const contentSecurityPolicy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join("; ")

const contentTypes: Record<string, string> = {
  css: "text/css; charset=utf-8",
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  png: "image/png",
  svg: "image/svg+xml"
}

export interface AppFile {
  contentType: string
  path: string
}

// Maps an app URL to a file inside `root`. Null for anything else: another
// host, a path leading out of the folder, or an unexpected file type.
export function resolveAppFile(requestUrl: string, root: string): AppFile | null {
  let pathname: string

  try {
    const url = new URL(requestUrl)

    if (url.protocol !== `${appScheme}:` || url.host !== "app") {
      return null
    }

    pathname = decodeURIComponent(url.pathname)
  } catch {
    return null
  }

  if (pathname.includes("\0") || pathname.includes("\\")) {
    return null
  }

  const path = resolve(join(root, pathname))
  const inside = relative(resolve(root), path)

  if (!inside || inside.startsWith("..") || isAbsolute(inside)) {
    return null
  }

  const contentType = contentTypes[path.split(".").pop() ?? ""]

  return contentType ? { contentType, path } : null
}

// Requests the window may make: its own files, and the in-memory data behind
// a tag backup download. Developer tools load from their own scheme.
export function isAllowedRequest(requestUrl: string, allowDevTools: boolean) {
  return (
    requestUrl.startsWith(`${appOrigin}/`) ||
    requestUrl.startsWith(`blob:${appOrigin}/`) ||
    requestUrl.startsWith("data:") ||
    (allowDevTools && requestUrl.startsWith("devtools://"))
  )
}

// Without this one permission Chromium may delete the local database when the
// disk runs low, and it holds the only copy of the user's tags.
export function isAllowedPermission(permission: string, requestingUrl: string) {
  return (
    permission === "persistent-storage" &&
    (requestingUrl === appOrigin || requestingUrl.startsWith(`${appOrigin}/`))
  )
}

const externalHosts = new Set(["membership.ouraring.com"])

// Links that may open in the user's browser. Everything else is dropped, so
// the page cannot launch other programs or leak data through a URL.
export function isAllowedExternalUrl(target: string) {
  try {
    const url = new URL(target)

    return (
      url.protocol === "https:" &&
      externalHosts.has(url.host) &&
      url.pathname === "/" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
  } catch {
    return false
  }
}
