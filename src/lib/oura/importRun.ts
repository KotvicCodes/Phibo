import type { PhiboTables } from "../db"

// Thrown when local data was deleted while an import or sync was still
// reading files or waiting on the network. The pending write is dropped so
// the wipe stays a wipe.
export class ImportRunCancelledError extends Error {
  constructor() {
    super("The import was cancelled because local data was deleted.")
    this.name = "ImportRunCancelledError"
  }
}

// Every import and sync registers an importRuns row before its slow work
// and writes its data only inside a transaction that first checks the row
// still exists. Deleting local data clears importRuns in the same
// transaction as the data, so any run that started before the wipe, in this
// tab or another one, finds its row gone and aborts instead of
// repopulating the database.
export async function assertImportRunActive(
  tx: Pick<PhiboTables, "importRuns">,
  importRunId: string
) {
  if (!(await tx.importRuns.get(importRunId))) {
    throw new ImportRunCancelledError()
  }
}
