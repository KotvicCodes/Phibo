// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import type { AuthTokenRow } from "../lib/db/types"
import { mountComponent, type Mounted } from "../ui/component"
import { createImportModal, type ImportModalProps } from "./importModal"

let mounted: Mounted<ImportModalProps> | undefined

afterEach(() => {
  mounted?.destroy()
  mounted = undefined
  document.body.innerHTML = ""
})

const oauthRow: AuthTokenRow = {
  id: "oura",
  accessToken: "synthetic-access",
  clientId: "client",
  clientSecret: "synthetic-secret",
  expiresAt: "2026-02-01T00:00:00.000Z",
  lastSyncedAt: null,
  lastValidatedAt: "2026-01-01T00:00:00.000Z",
  refreshToken: "synthetic-refresh",
  scopes: ["daily", "tag"],
  source: "oauth",
  tokenType: "bearer",
  updatedAt: "2026-01-01T00:00:00.000Z"
}

function setup(overrides: Partial<ImportModalProps> = {}) {
  const host = document.createElement("div")
  document.body.append(host)
  const props: ImportModalProps = {
    hasLocalData: false,
    isImporting: false,
    importMessage: "",
    isOuraConnected: false,
    isEditingToken: false,
    savedOuraToken: null,
    hasLegacyToken: false,
    isSyncing: false,
    syncMessage: "",
    clientId: "",
    clientSecret: "",
    redirectUri: "https://abcdef.chromiumapp.org/oura",
    startDate: "2026-01-01",
    endDate: "2026-01-31",
    setClientId: vi.fn(),
    setClientSecret: vi.fn(),
    setStartDate: vi.fn(),
    setEndDate: vi.fn(),
    onClose: vi.fn(),
    onImportFiles: vi.fn(),
    onConnect: vi.fn(),
    onSync: vi.fn(),
    onDisconnect: vi.fn(),
    onChangeConnection: vi.fn(),
    onCancelConnectionChange: vi.fn(),
    ...overrides
  }

  mounted = mountComponent(host, createImportModal, props)

  return { host, props }
}

it("shows the redirect URI and scopes to register, then connects", () => {
  const { host, props } = setup()

  expect(host.querySelector(".import-redirect-uri")?.textContent).toBe(
    "https://abcdef.chromiumapp.org/oura"
  )
  expect(host.textContent).toContain("daily tag workout spo2 heart_health")
  expect(host.textContent).not.toContain("personal access token")

  host.querySelector<HTMLFormElement>(".import-sync-form")!.requestSubmit()
  expect(props.onConnect).toHaveBeenCalledOnce()
})

it("explains that a saved personal access token no longer works", () => {
  const { host } = setup({ hasLegacyToken: true })

  expect(host.textContent).toContain(
    "Oura stopped accepting personal access tokens"
  )
})

it("never renders stored secrets or tokens for a connection", () => {
  const { host } = setup({ isOuraConnected: true, savedOuraToken: oauthRow })

  expect(host.innerHTML).not.toMatch(/synthetic-/)
  expect(host.textContent).toContain("Automatically")
  expect(
    Array.from(host.querySelectorAll("button")).map((node) => node.textContent)
  ).toEqual(expect.arrayContaining(["Sync data", "Reconnect", "Disconnect"]))
})
