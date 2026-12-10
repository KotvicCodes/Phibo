import "fake-indexeddb/auto"

import { afterEach, describe, expect, it, vi } from "vitest"
import { createDatabase, requestToPromise, type Database } from "./idb"

interface Note {
  id: string
  day: string
  text: string
}

type TestSchema = {
  notes: { row: Note; key: string }
  logs: { row: { id: string }; key: string }
}

const name = "idb-test"
const onWriteCommitted = vi.fn()
const open: Database<TestSchema>[] = []

function createTestDatabase(version = 1) {
  const database = createDatabase<TestSchema>({
    name,
    version,
    stores: {
      notes: { keyPath: "id", indexes: ["day"] },
      logs: { keyPath: "id", indexes: [] }
    },
    onWriteCommitted
  })

  open.push(database)

  return database
}

afterEach(async () => {
  open.splice(0).forEach((database) => database.close())
  onWriteCommitted.mockReset()
  await requestToPromise(indexedDB.deleteDatabase(name))
})

function note(id: string, day = "2026-01-01", text = "x"): Note {
  return { id, day, text }
}

describe("tables", () => {
  it("reads, writes, and queries by index in key order", async () => {
    const db = createTestDatabase()

    await db.notes.bulkPut([
      note("c", "2026-01-02"),
      note("b", "2026-01-01"),
      note("a", "2026-01-02")
    ])
    await db.notes.add(note("d", "2026-01-03"))

    expect(await db.notes.get("b")).toEqual(note("b", "2026-01-01"))
    expect(await db.notes.get("missing")).toBeUndefined()
    expect(await db.notes.bulkGet(["a", "missing", "d"])).toEqual([
      note("a", "2026-01-02"),
      undefined,
      note("d", "2026-01-03")
    ])
    expect(await db.notes.primaryKeys()).toEqual(["a", "b", "c", "d"])
    expect((await db.notes.getAllByIndex("day")).map((row) => row.id)).toEqual([
      "b",
      "a",
      "c",
      "d"
    ])
    expect(
      (await db.notes.getAllByIndex("day", "2026-01-02")).map((row) => row.id)
    ).toEqual(["a", "c"])
    expect(await db.notes.count()).toBe(4)

    await db.notes.bulkDelete(["a", "b"])
    await db.notes.delete("c")
    expect(await db.notes.primaryKeys()).toEqual(["d"])

    await db.notes.clear()
    expect(await db.notes.toArray()).toEqual([])
  })

  it("rejects adding a row whose key exists, keeping the stored row", async () => {
    const db = createTestDatabase()

    await db.notes.add(note("a", "2026-01-01", "first"))

    await expect(db.notes.add(note("a", "2026-01-01", "second"))).rejects.toMatchObject({
      name: "ConstraintError"
    })
    expect((await db.notes.get("a"))?.text).toBe("first")
  })

  it("updates only rows that exist", async () => {
    const db = createTestDatabase()

    await db.notes.put(note("a"))

    expect(await db.notes.update("a", { text: "changed" })).toBe(true)
    expect(await db.notes.update("missing", { text: "changed" })).toBe(false)
    expect(await db.notes.toArray()).toEqual([note("a", "2026-01-01", "changed")])
  })
})

describe("transactions", () => {
  it("commits every write together and returns the callback's result", async () => {
    const db = createTestDatabase()

    const result = await db.transaction("rw", ["notes", "logs"], async (tx) => {
      await tx.notes.put(note("a"))
      await tx.logs.put({ id: "log" })

      return (await tx.notes.get("a"))?.id
    })

    expect(result).toBe("a")
    expect(await db.notes.count()).toBe(1)
    expect(await db.logs.count()).toBe(1)
  })

  it("rolls back every write when the callback throws", async () => {
    const db = createTestDatabase()
    await db.notes.put(note("kept"))

    await expect(
      db.transaction("rw", ["notes", "logs"], async (tx) => {
        await tx.notes.clear()
        await tx.logs.put({ id: "log" })
        throw new Error("stop")
      })
    ).rejects.toThrow("stop")

    expect(await db.notes.primaryKeys()).toEqual(["kept"])
    expect(await db.logs.count()).toBe(0)
  })

  it("rolls back when a request fails, even if the callback catches it", async () => {
    const db = createTestDatabase()
    await db.notes.put(note("a"))

    await expect(
      db.transaction("rw", ["notes"], async (tx) => {
        await tx.notes.put(note("b"))
        await tx.notes.add(note("a")).catch(() => {})
      })
    ).rejects.toMatchObject({ name: "ConstraintError" })

    expect(await db.notes.primaryKeys()).toEqual(["a"])
  })

  it("refuses writes in a read-only transaction", async () => {
    const db = createTestDatabase()

    await expect(
      db.transaction("r", ["notes"], (tx) => tx.notes.put(note("a")))
    ).rejects.toMatchObject({ name: "ReadOnlyError" })
    expect(await db.notes.count()).toBe(0)
  })
})

describe("write notifications", () => {
  it("fires once per committed transaction that wrote", async () => {
    const db = createTestDatabase()

    await db.transaction("rw", ["notes", "logs"], async (tx) => {
      await tx.notes.put(note("a"))
      await tx.notes.put(note("b"))
      await tx.logs.put({ id: "log" })
    })
    expect(onWriteCommitted).toHaveBeenCalledTimes(1)

    await db.notes.delete("a")
    expect(onWriteCommitted).toHaveBeenCalledTimes(2)
  })

  it("stays silent for reads and rolled back writes", async () => {
    const db = createTestDatabase()

    await db.notes.toArray()
    await db.transaction("rw", ["notes"], (tx) => tx.notes.count())
    await db
      .transaction("rw", ["notes"], async (tx) => {
        await tx.notes.put(note("a"))
        throw new Error("stop")
      })
      .catch(() => {})

    expect(onWriteCommitted).not.toHaveBeenCalled()
  })
})

describe("connections", () => {
  it("steps aside for a newer version and reopens on next use", async () => {
    const db = createTestDatabase()
    await db.notes.put(note("a"))

    // Another tab running a newer app version upgrades the database.
    const newer = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 2)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    newer.close()

    expect(await db.notes.primaryKeys()).toEqual(["a"])
  })

  it("opens a newer stored version, adding declared stores it lacks", async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(name, 5)
      request.onupgradeneeded = () => {
        request.result
          .createObjectStore("notes", { keyPath: "id" })
          .put(note("a"))
      }
      request.onsuccess = () => {
        request.result.close()
        resolve()
      }
      request.onerror = () => reject(request.error)
    })

    const db = createTestDatabase(1)

    expect(await db.notes.getAllByIndex("day")).toEqual([note("a")])
    await db.logs.put({ id: "log" })
    expect(await db.logs.count()).toBe(1)
  })
})
