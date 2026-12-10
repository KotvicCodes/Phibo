// A small typed wrapper over IndexedDB: one lazily opened connection, a
// schema-driven upgrade, table helpers, and a transaction helper.
//
// Transactions: IndexedDB commits a transaction as soon as no request is
// pending once control returns to the event loop. Awaiting IndexedDB
// requests (directly or through these helpers) keeps it alive, because
// their promises settle in the microtask checkpoint of the request's success
// event. Awaiting anything else (fetch, timers, file reads, a table on `db`
// instead of `tx`) inside a transaction callback lets it commit early, and
// the next request then fails with TransactionInactiveError. So transaction
// callbacks only touch the `tx` tables they are given and do any other slow
// work before the transaction starts.

export type TransactionMode = "r" | "rw"

export interface StoreSchema {
  keyPath: string
  // Single-field, non-unique indexes named after their key path.
  indexes: readonly string[]
}

export type DatabaseShape = Record<string, { row: unknown; key: IDBValidKey }>

export type Tables<S extends DatabaseShape> = {
  [K in keyof S]: Table<S[K]["row"], S[K]["key"]>
}

export interface DatabaseOptions<S extends DatabaseShape> {
  name: string
  version: number
  stores: { [K in keyof S]: StoreSchema }
  // Runs inside the version change transaction after every declared store
  // and index exists. Migrations go here, with requests issued on `tx`.
  upgrade?: (database: IDBDatabase, tx: IDBTransaction, oldVersion: number) => void
  // Called after a read-write transaction that issued a write commits.
  onWriteCommitted?: () => void
}

export type Database<S extends DatabaseShape> = Tables<S> & {
  transaction<K extends keyof S & string, T>(
    mode: TransactionMode,
    storeNames: readonly K[],
    callback: (tx: Pick<Tables<S>, K>) => Promise<T>
  ): Promise<T>
  close(): void
}

type StoreAccess = <T>(
  mode: TransactionMode,
  operation: (store: IDBObjectStore) => Promise<T>
) => Promise<T>

export function requestToPromise<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export class Table<Row, Key extends IDBValidKey> {
  constructor(private readonly access: StoreAccess) {}

  get(key: Key) {
    return this.access("r", (store) =>
      requestToPromise<Row | undefined>(store.get(key))
    )
  }

  bulkGet(keys: readonly Key[]) {
    return this.access("r", (store) =>
      Promise.all(
        keys.map((key) => requestToPromise<Row | undefined>(store.get(key)))
      )
    )
  }

  toArray() {
    return this.access("r", (store) => requestToPromise<Row[]>(store.getAll()))
  }

  // Rows ordered by an index (then by primary key), optionally only those
  // whose indexed value matches `query`.
  getAllByIndex(index: string, query?: IDBValidKey | IDBKeyRange) {
    return this.access("r", (store) =>
      requestToPromise<Row[]>(store.index(index).getAll(query))
    )
  }

  primaryKeys(): Promise<Key[]> {
    return this.access("r", (store) =>
      requestToPromise(store.getAllKeys() as IDBRequest)
    )
  }

  count() {
    return this.access("r", (store) => requestToPromise(store.count()))
  }

  async add(row: Row) {
    await this.access("rw", (store) => requestToPromise(store.add(row)))
  }

  async put(row: Row) {
    await this.access("rw", (store) => requestToPromise(store.put(row)))
  }

  async bulkPut(rows: readonly Row[]) {
    await this.access("rw", (store) =>
      Promise.all(rows.map((row) => requestToPromise(store.put(row))))
    )
  }

  async delete(key: Key) {
    await this.access("rw", (store) => requestToPromise(store.delete(key)))
  }

  async bulkDelete(keys: readonly Key[]) {
    await this.access("rw", (store) =>
      Promise.all(keys.map((key) => requestToPromise(store.delete(key))))
    )
  }

  async clear() {
    await this.access("rw", (store) => requestToPromise(store.clear()))
  }

  // Merges `changes` into the stored row. Resolves to false when no row has
  // that key, leaving the table unchanged.
  update(key: Key, changes: Partial<Row>) {
    return this.access("rw", async (store) => {
      const row = await requestToPromise<Row | undefined>(store.get(key))

      if (row === undefined) {
        return false
      }

      await requestToPromise(store.put({ ...row, ...changes }))

      return true
    })
  }
}

export function createDatabase<S extends DatabaseShape>(
  options: DatabaseOptions<S>
): Database<S> {
  const storeNames = Object.keys(options.stores) as (keyof S & string)[]
  let connection: Promise<IDBDatabase> | null = null

  function getConnection() {
    if (!connection) {
      const opening: Promise<IDBDatabase> = openDatabase(options).then(
        (database) => {
          const forget = () => {
            if (connection === opening) {
              connection = null
            }
          }

          // Let a newer version of the app upgrade the schema, and reopen on
          // next use if the browser closes the connection.
          database.onversionchange = () => {
            database.close()
            forget()
          }
          database.onclose = forget

          return database
        },
        (error) => {
          if (connection === opening) {
            connection = null
          }

          throw error
        }
      )

      connection = opening
    }

    return connection
  }

  // Runs `callback` in one transaction. `access` hands out store access
  // bound to that transaction; any error aborts it so nothing is written.
  async function run<T>(
    mode: TransactionMode,
    names: readonly string[],
    callback: (access: (name: string) => StoreAccess) => Promise<T>
  ): Promise<T> {
    const opened = await getConnection()
    const tx = opened.transaction(
      [...names],
      mode === "rw" ? "readwrite" : "readonly"
    )
    let wrote = false
    const finished = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => {
        if (wrote) {
          options.onWriteCommitted?.()
        }

        resolve()
      }
      tx.onabort = () =>
        reject(tx.error ?? new DOMException("Transaction aborted.", "AbortError"))
    })
    const access =
      (name: string): StoreAccess =>
      (accessMode, operation) => {
        if (accessMode === "rw") {
          wrote = true
        }

        try {
          return operation(tx.objectStore(name))
        } catch (error) {
          // IndexedDB throws synchronously for, say, a write in a read-only
          // transaction or a value without a valid key.
          return Promise.reject(error)
        }
      }
    let result: T

    try {
      result = await callback(access)
    } catch (error) {
      finished.catch(() => {})

      try {
        tx.abort()
      } catch {
        // Already finished, for example aborted by a failed request.
      }

      throw error
    }

    await finished

    return result
  }

  const database = {
    transaction(mode, names, callback) {
      return run(mode, names, (access) => {
        const tables = {} as Record<string, unknown>

        for (const name of names) {
          tables[name] = new Table(access(name))
        }

        return callback(tables as Pick<Tables<S>, (typeof names)[number]>)
      })
    },
    close() {
      const current = connection
      connection = null
      void current?.then(
        (opened) => opened.close(),
        () => {}
      )
    }
  } as Database<S>
  const tables = database as Record<string, unknown>

  for (const name of storeNames) {
    // A call outside a transaction runs in its own one-store transaction
    // and settles once that transaction commits.
    tables[name] = new Table((mode, operation) =>
      run(mode, [name], (access) => access(name)(mode, operation))
    )
  }

  return database
}

async function openDatabase<S extends DatabaseShape>(options: DatabaseOptions<S>) {
  try {
    return await openAt(options, options.version)
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "VersionError")) {
      throw error
    }
  }

  // The stored database has a newer version than this app declares (a
  // downgrade, for example). Use it as is when it has every declared store
  // and index; otherwise upgrade it one version further to add them.
  const existing = await openAt(options)

  if (hasSchema(existing, options.stores)) {
    return existing
  }

  const nextVersion = existing.version + 1
  existing.close()

  return openAt(options, nextVersion)
}

function openAt<S extends DatabaseShape>(
  options: DatabaseOptions<S>,
  version?: number
) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request =
      version === undefined
        ? indexedDB.open(options.name)
        : indexedDB.open(options.name, version)

    // A throw here aborts the version change transaction, so a failed
    // upgrade leaves the stored database exactly as it was.
    request.onupgradeneeded = (event) => {
      const database = request.result
      const tx = request.transaction as IDBTransaction

      createMissingSchema(database, tx, options.stores)
      options.upgrade?.(database, tx, event.oldVersion)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function createMissingSchema(
  database: IDBDatabase,
  tx: IDBTransaction,
  stores: Record<string, StoreSchema>
) {
  for (const [name, schema] of Object.entries(stores)) {
    const store = database.objectStoreNames.contains(name)
      ? tx.objectStore(name)
      : database.createObjectStore(name, { keyPath: schema.keyPath })

    for (const index of schema.indexes) {
      if (!store.indexNames.contains(index)) {
        store.createIndex(index, index)
      }
    }
  }
}

function hasSchema(database: IDBDatabase, stores: Record<string, StoreSchema>) {
  const names = Object.keys(stores)

  if (!names.every((name) => database.objectStoreNames.contains(name))) {
    return false
  }

  const tx = database.transaction(names, "readonly")

  return names.every((name) => {
    const indexNames = tx.objectStore(name).indexNames

    return stores[name].indexes.every((index) => indexNames.contains(index))
  })
}
