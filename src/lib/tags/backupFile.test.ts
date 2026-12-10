import "fake-indexeddb/auto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { db } from "../db"
import { buildTagBackup, restoreTagBackupFile } from "./backup"

const row = {
  id: "synthetic-tag", source: "oura" as const, date: "2025-01-01", tag: "Synthetic tag", comment: null,
  sourceUpdatedAt: null, syncedAt: "2025-01-01"
}
const text = JSON.stringify(buildTagBackup([row], []))

afterEach(async () => {
  await Promise.all([db.dailyMetrics.clear(), db.tagEntries.clear(), db.deletedTagIds.clear(), db.importRuns.clear()])
})

describe("backup file restore", () => {
  it("does not repopulate data when a wipe happens during file reading", async () => {
    let finish!: (value: string) => void
    const pending = new Promise<string>((done) => { finish = done })
    const file = { text: vi.fn(() => pending) }
    const restore = restoreTagBackupFile(file)
    const rejected = expect(restore).rejects.toThrow("Restore stopped because local data was deleted.")
    await vi.waitFor(() => expect(file.text).toHaveBeenCalled())
    await db.transaction("rw", ["dailyMetrics", "tagEntries", "deletedTagIds", "importRuns"], async (tx) => {
      await tx.dailyMetrics.clear(); await tx.tagEntries.clear()
      await tx.deletedTagIds.clear(); await tx.importRuns.clear()
    })
    finish(text)
    await rejected
    expect(await db.tagEntries.count()).toBe(0)
    expect(await db.deletedTagIds.count()).toBe(0)
    expect(await db.importRuns.count()).toBe(0)
  })

  it("restores normally and leaves no temporary history entry", async () => {
    await expect(restoreTagBackupFile({ text: async () => text })).resolves.toMatchObject({ added: 1, invalidRows: 0 })
    expect(await db.tagEntries.get(row.id)).toEqual(row)
    expect(await db.importRuns.count()).toBe(0)
  })

  it("releases its guard when file reading or parsing fails", async () => {
    await expect(restoreTagBackupFile({ text: async () => "invalid" })).rejects.toThrow("Could not read that file as JSON.")
    await expect(restoreTagBackupFile({ text: async () => { throw new Error("read failed") } })).rejects.toThrow("read failed")
    expect(await db.importRuns.count()).toBe(0)
    expect(await db.tagEntries.count()).toBe(0)
  })
})
