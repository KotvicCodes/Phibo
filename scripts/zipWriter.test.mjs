import { expect, it } from "vitest"
import { createZip } from "./zipWriter.mjs"

it("declares ZIP 2.0 for DEFLATE and directory entries, 1.0 for stored files (#95)", () => {
  const archive = createZip([
    { name: "a.csv", data: "day" },
    { name: "b.csv", data: "day", method: "store" },
    { name: "c/", data: "", method: "store" }
  ])
  const versionsAt = (signature, field) => {
    const versions = []

    for (let at = archive.indexOf(signature); at !== -1; at = archive.indexOf(signature, at + 4)) {
      versions.push(archive.readUInt16LE(at + field))
    }

    return versions
  }

  expect(versionsAt("PK\u0003\u0004", 4)).toEqual([20, 10, 20])
  expect(versionsAt("PK\u0001\u0002", 6)).toEqual([20, 10, 20])
})
