import { announceDataChanged } from "./changeFeed"
import { createDatabase, type Tables } from "./idb"
import type {
  AuthTokenRow,
  DailyMetricRow,
  DeletedTagIdRow,
  ImportRunRow,
  TagEntryRow
} from "./types"

// Earlier versions of Phibo stored data through Dexie, which opens
// IndexedDB at ten times its declared schema version and names stores and
// indexes after their tables and fields. Its last schema (version 3) is
// native version 30, so this keeps the same database name, version, stores,
// and indexes, and existing data opens unchanged.
export const DB_NAME = "phibo_db"
export const DB_VERSION = 30

// Stores of the first schema (native version 10), dropped by version 20.
const legacyStores = ["metrics", "sessions"]

type PhiboSchema = {
  authTokens: { row: AuthTokenRow; key: string }
  dailyMetrics: { row: DailyMetricRow; key: string }
  deletedTagIds: { row: DeletedTagIdRow; key: string }
  importRuns: { row: ImportRunRow; key: string }
  tagEntries: { row: TagEntryRow; key: string }
}

// The tables of `db` or of a transaction. Helpers that must run inside a
// caller's transaction take the tables they use as their first argument.
export type PhiboTables = Tables<PhiboSchema>

export const db = createDatabase<PhiboSchema>({
  name: DB_NAME,
  version: DB_VERSION,
  stores: {
    authTokens: { keyPath: "id", indexes: [] },
    dailyMetrics: { keyPath: "date", indexes: [] },
    deletedTagIds: { keyPath: "id", indexes: [] },
    importRuns: {
      keyPath: "id",
      indexes: ["startedAt", "finishedAt", "status"]
    },
    tagEntries: { keyPath: "id", indexes: ["date", "tag"] }
  },
  upgrade(database, tx, oldVersion) {
    for (const name of legacyStores) {
      if (database.objectStoreNames.contains(name)) {
        database.deleteObjectStore(name)
      }
    }

    // Version 30 marked tags stored before it as Oura tags.
    if (oldVersion < 30) {
      const cursorRequest = tx.objectStore("tagEntries").openCursor()

      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result

        if (!cursor) {
          return
        }

        const entry = cursor.value as TagEntryRow

        if (!entry.source) {
          cursor.update({ ...entry, source: "oura" })
        }

        cursor.continue()
      }
    }
  },
  onWriteCommitted: announceDataChanged
})
