import "fake-indexeddb/auto"

import { afterEach, describe, expect, it } from "vitest"
import { DB_NAME, DB_VERSION, db } from "."
import dexieSchemas from "./fixtures/dexieSchemas.json"
import { requestToPromise } from "./idb"
import type { TagEntryRow } from "./types"

// Databases written by earlier Dexie-based versions of Phibo are rebuilt
// here from the native schema Dexie created (recorded in the fixture), then
// opened through `db`, which must read them without losing anything.

interface NativeSchema {
  version: number
  stores: Record<
    string,
    {
      keyPath: string | null
      autoIncrement: boolean
      indexes: Record<
        string,
        { keyPath: string; unique: boolean; multiEntry: boolean }
      >
    }
  >
}

type Rows = Record<string, unknown[]>

afterEach(async () => {
  db.close()
  await requestToPromise(indexedDB.deleteDatabase(DB_NAME))
})

function createDexieDatabase(schema: NativeSchema, rows: Rows) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, schema.version)

    request.onupgradeneeded = () => {
      for (const [name, store] of Object.entries(schema.stores)) {
        const created = request.result.createObjectStore(name, {
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement
        })

        for (const [indexName, index] of Object.entries(store.indexes)) {
          created.createIndex(indexName, index.keyPath, {
            unique: index.unique,
            multiEntry: index.multiEntry
          })
        }

        rows[name]?.forEach((row, key) =>
          store.keyPath === null ? created.add(row, key) : created.add(row)
        )
      }
    }
    request.onsuccess = () => {
      request.result.close()
      resolve()
    }
    request.onerror = () => reject(request.error)
  })
}

function readNativeSchema() {
  return new Promise<NativeSchema>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME)

    request.onsuccess = () => {
      const database = request.result
      const names = Array.from(database.objectStoreNames)
      const tx = database.transaction(names, "readonly")
      const stores: NativeSchema["stores"] = {}

      for (const name of names) {
        const store = tx.objectStore(name)
        stores[name] = {
          keyPath: store.keyPath as string | null,
          autoIncrement: store.autoIncrement,
          indexes: Object.fromEntries(
            Array.from(store.indexNames, (indexName) => {
              const index = store.index(indexName)

              return [
                indexName,
                {
                  keyPath: index.keyPath as string,
                  unique: index.unique,
                  multiEntry: index.multiEntry
                }
              ]
            })
          )
        }
      }

      database.close()
      resolve({ version: database.version, stores })
    }
    request.onerror = () => reject(request.error)
  })
}

const tag = (id: string, date: string, extra: Partial<TagEntryRow> = {}) =>
  ({
    id,
    date,
    tag: `tag ${id}`,
    comment: null,
    sourceUpdatedAt: null,
    syncedAt: "2026-01-01T00:00:00Z",
    ...extra
  }) as TagEntryRow

const currentRows = {
  authTokens: [{ id: "oura", accessToken: "token", scopes: ["daily"] }],
  dailyMetrics: [
    { date: "2026-01-02", sleepScore: 81 },
    { date: "2026-01-01", sleepScore: 70 }
  ],
  deletedTagIds: [
    { id: "gone", deletedAt: "2026-01-03T00:00:00Z", entry: tag("gone", "2026-01-01") }
  ],
  importRuns: [
    {
      id: "run",
      startedAt: "2026-01-01T00:00:00Z",
      finishedAt: "2026-01-01T00:01:00Z",
      status: "success"
    }
  ],
  tagEntries: [
    tag("b", "2026-01-02", { source: "user", localEdits: { comment: true } }),
    tag("a", "2026-01-01", { source: "oura" })
  ]
}

describe("opening databases written with Dexie", () => {
  it("creates exactly the schema Dexie created for a new install", async () => {
    await db.tagEntries.count()

    expect(DB_VERSION).toBe(dexieSchemas.v3.version)
    expect(await readNativeSchema()).toEqual(dexieSchemas.v3)
  })

  it("reads a current database unchanged, without upgrading it", async () => {
    await createDexieDatabase(dexieSchemas.v3, currentRows)

    expect(await db.authTokens.get("oura")).toEqual(currentRows.authTokens[0])
    expect(await db.dailyMetrics.toArray()).toEqual([
      currentRows.dailyMetrics[1],
      currentRows.dailyMetrics[0]
    ])
    expect(await db.deletedTagIds.toArray()).toEqual(currentRows.deletedTagIds)
    expect(await db.importRuns.toArray()).toEqual(currentRows.importRuns)
    expect(await db.tagEntries.getAllByIndex("date")).toEqual([
      currentRows.tagEntries[1],
      currentRows.tagEntries[0]
    ])
    expect(await db.tagEntries.getAllByIndex("date", "2026-01-02")).toEqual([
      currentRows.tagEntries[0]
    ])
    db.close()
    expect(await readNativeSchema()).toEqual(dexieSchemas.v3)
  })

  it("upgrades a version 2 database the way Dexie did", async () => {
    // The same rows the fixture's Dexie upgrade ran on.
    const tagEntries = [
      { id: "a", date: "2026-01-01", tag: "x" },
      { id: "b", date: "2026-01-02", tag: "y", source: "user" }
    ]
    await createDexieDatabase(dexieSchemas.v2, {
      ...currentRows,
      deletedTagIds: [],
      tagEntries
    })

    expect(await db.tagEntries.toArray()).toEqual(
      dexieSchemas.upgradedTagEntriesFromV2
    )
    expect(await db.dailyMetrics.count()).toBe(2)
    expect(await db.importRuns.toArray()).toEqual(currentRows.importRuns)
    expect(await db.deletedTagIds.count()).toBe(0)
    db.close()
    expect(await readNativeSchema()).toEqual(dexieSchemas.v3)
  })

  it("upgrades a version 1 database, dropping its retired stores", async () => {
    await createDexieDatabase(dexieSchemas.v1, {
      metrics: [{ value: 1 }],
      sessions: [{ value: 2 }]
    })

    expect(await db.tagEntries.count()).toBe(0)
    db.close()
    expect(await readNativeSchema()).toEqual(dexieSchemas.v3)
  })
})
