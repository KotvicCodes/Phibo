import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  contentSecurityPolicy,
  isAllowedExternalUrl,
  isAllowedPermission,
  isAllowedRequest,
  resolveAppFile
} from "./policy"

const root = resolve("app-root")

describe("app files", () => {
  it("serves files inside the app folder with their content type", () => {
    expect(resolveAppFile("phibo://app/index.html", root)).toEqual({
      contentType: "text/html; charset=utf-8",
      path: join(root, "index.html")
    })
    expect(resolveAppFile("phibo://app/assets/a.js?x=1#y", root)?.path).toBe(
      join(root, "assets", "a.js")
    )
  })

  it.each([
    "phibo://app/",
    "phibo://other/index.html",
    "https://app/index.html",
    "file:///etc/passwd",
    "phibo://app/%2e%2e%2fmain.js",
    "phibo://app/..%2f..%2fmain.js",
    "phibo://app/..%5cmain.js",
    "phibo://app/%2e%2e%2fapp-root-other%2findex.html",
    "phibo://app/a%00.html",
    "phibo://app/%zz.html",
    "phibo://app/data.sqlite",
    "not a url"
  ])("refuses %s", (url) => {
    expect(resolveAppFile(url, root)).toBeNull()
  })
})

describe("requests", () => {
  it.each(["phibo://app/index.html", "blob:phibo://app/1", "data:image/png,x"])(
    "allows %s",
    (url) => expect(isAllowedRequest(url, false)).toBe(true)
  )

  it.each([
    "https://api.ouraring.com/v2",
    "http://localhost/",
    "ws://localhost/",
    "file:///etc/passwd",
    "phibo://app.example.com/x",
    "blob:https://example.com/1",
    "devtools://devtools/x"
  ])("blocks %s", (url) => expect(isAllowedRequest(url, false)).toBe(false))

  it("allows developer tools only in development", () => {
    expect(isAllowedRequest("devtools://devtools/x", true)).toBe(true)
  })
})

describe("external links", () => {
  it("opens the Oura membership page", () => {
    expect(isAllowedExternalUrl("https://membership.ouraring.com")).toBe(true)
  })

  it.each([
    "http://membership.ouraring.com",
    "https://membership.ouraring.com.example.com",
    "https://membership.ouraring.com:8443",
    "https://user:pass@membership.ouraring.com",
    "https://membership.ouraring.com/tags/private",
    "https://membership.ouraring.com/?tags=private",
    "https://membership.ouraring.com/#private",
    "https://example.com",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "not a url"
  ])("refuses %s", (url) => expect(isAllowedExternalUrl(url)).toBe(false))
})

it("grants only persistent storage, and only to the app", () => {
  expect(isAllowedPermission("persistent-storage", "phibo://app")).toBe(true)
  expect(isAllowedPermission("persistent-storage", "phibo://app/index.html")).toBe(true)
  expect(isAllowedPermission("persistent-storage", "phibo://app.example.com")).toBe(false)
  expect(isAllowedPermission("persistent-storage", "https://example.com/")).toBe(false)
  expect(isAllowedPermission("geolocation", "phibo://app/index.html")).toBe(false)
})

it("forbids connections and inline scripts", () => {
  expect(contentSecurityPolicy).toContain("default-src 'none'")
  expect(contentSecurityPolicy).toContain("connect-src 'none'")
  expect(contentSecurityPolicy).toContain("script-src 'self';")
})
