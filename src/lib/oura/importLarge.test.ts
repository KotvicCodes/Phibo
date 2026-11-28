import "fake-indexeddb/auto"

import { afterEach, expect, it } from "vitest"
import { db } from "../db"
import { importOuraFiles } from "./import"

afterEach(async () => {
  await Promise.all([db.dailyMetrics.clear(), db.importRuns.clear()])
})

it("imports a file with more rows than fit in a spread argument list", async () => {
  const rows = Array.from({ length: 250_000 }, (_, index) => ({
    day: `2021-01-${String((index % 28) + 1).padStart(2, "0")}`,
    score: 70 + (index % 20)
  }))

  const result = await importOuraFiles([
    new File([JSON.stringify(rows)], "dailysleep.json")
  ])

  expect(result.dailyMetrics).toHaveLength(28)
  expect((await db.importRuns.toArray()).map((run) => run.status)).toEqual([
    "success"
  ])
})
