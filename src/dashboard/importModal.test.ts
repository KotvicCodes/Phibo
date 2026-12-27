// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { mountComponent, type Mounted } from "../ui/component"
import { createImportModal, type ImportModalProps } from "./importModal"

let mounted: Mounted<ImportModalProps> | undefined

function setup(supportsApiSync: boolean) {
  const host = document.createElement("div")

  document.body.append(host)
  mounted = mountComponent(host, createImportModal, {
    supportsApiSync, hasLocalData: false, isImporting: false, importMessage: "",
    isOuraConnected: false, isEditingToken: false, savedOuraToken: null,
    isSyncing: false, syncMessage: "", accessToken: "", startDate: "", endDate: "",
    setAccessToken: vi.fn(), setStartDate: vi.fn(), setEndDate: vi.fn(),
    onClose: vi.fn(), onImportFiles: vi.fn(), onConnect: vi.fn(), onSync: vi.fn(),
    onDisconnect: vi.fn(), onChangeKey: vi.fn(), onCancelKeyChange: vi.fn()
  })

  return host
}

afterEach(() => {
  mounted?.destroy()
  document.body.replaceChildren()
})

it("offers key sync where the network is available", () => {
  const host = setup(true)

  expect(host.querySelector('input[type="password"]')).not.toBeNull()
  expect(host.querySelector('input[type="file"]')).not.toBeNull()
})

it("offers only file import where it is not", () => {
  const host = setup(false)

  expect(host.querySelector('input[type="password"]')).toBeNull()
  expect(host.textContent).not.toContain("Oura key")
  expect(host.querySelector('input[type="file"]')).not.toBeNull()
})
