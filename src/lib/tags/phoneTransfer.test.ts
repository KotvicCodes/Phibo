import { describe, expect, it } from "vitest"
import {
  createTransferCode,
  decryptPhoneTags,
  encryptPhoneTags,
  newPhoneTagId,
  parsePhoneTags,
  readTransferCode
} from "./phoneTransfer"

const at = "2026-01-02T08:00:00.000Z"
const data = {
  tags: [{ id: newPhoneTagId(), date: "2026-01-02", tag: "Сауна 👍", createdAt: at }],
  removed: [{ id: newPhoneTagId(), removedAt: at }],
  notes: [{ date: "2026-01-02", note: "private words\nsecond line", updatedAt: at }]
}

describe("transfer code", () => {
  it("is random and readable in any spacing or case", () => {
    const code = createTransferCode()

    expect(code).toMatch(/^([2-9A-HJ-NP-Z]{4}-){3}[2-9A-HJ-NP-Z]{4}$/)
    expect(createTransferCode()).not.toBe(code)
    expect(readTransferCode(` ${code.toLowerCase().replaceAll("-", " ")} `)).toBe(code)
  })

  it.each(["", "ABCD", "ABCD-EFGH-JKLM-NPQ0", "ABCD-EFGH-JKLM-NPQRS"])(
    "rejects %j",
    (input) => expect(readTransferCode(input)).toBeNull()
  )
})

describe("encrypted phone file", () => {
  it("round-trips and shows nothing readable", async () => {
    const code = createTransferCode()
    const text = await encryptPhoneTags(data, code)

    expect(Object.keys(JSON.parse(text))).toEqual(["schema", "version", "salt", "iv", "data"])
    expect(atob(JSON.parse(text).data)).not.toContain("private")
    expect(text).not.toContain(code)
    expect(await decryptPhoneTags(text, code.toLowerCase())).toEqual(data)
  })

  it("never encrypts the same tags to the same file", async () => {
    const code = createTransferCode()
    const [left, right] = await Promise.all([
      encryptPhoneTags(data, code),
      encryptPhoneTags(data, code)
    ])

    expect(JSON.parse(left).salt).not.toBe(JSON.parse(right).salt)
    expect(JSON.parse(left).iv).not.toBe(JSON.parse(right).iv)
  })

  it("rejects a wrong code and a changed file with the same message", async () => {
    const code = createTransferCode()
    const text = await encryptPhoneTags(data, code)
    const file = JSON.parse(text)
    const changed = JSON.stringify({
      ...file,
      data: (file.data[0] === "A" ? "B" : "A") + file.data.slice(1)
    })
    const message = "The code does not match, or the file is damaged."

    await expect(decryptPhoneTags(text, createTransferCode())).rejects.toThrow(message)
    await expect(decryptPhoneTags(changed, code)).rejects.toThrow(message)
    await expect(decryptPhoneTags(JSON.stringify({ ...file, iv: 1 }), code)).rejects.toThrow(message)
  })

  it("explains other files, newer files, and an incomplete code", async () => {
    const code = createTransferCode()
    const text = await encryptPhoneTags(data, code)

    for (const other of ["", "not json", "null", "[]", '{"schema":"phibo-tag-backup"}']) {
      await expect(decryptPhoneTags(other, code)).rejects.toThrow("not from the Phibo phone app")
    }
    await expect(
      decryptPhoneTags(JSON.stringify({ ...JSON.parse(text), version: 2 }), code)
    ).rejects.toThrow("newer Phibo version")
    await expect(decryptPhoneTags(text, "ABCD")).rejects.toThrow("16-character code")
  })
})

describe("phone tag validation", () => {
  it.each([
    ["an id that could name an Oura row", { tags: [{ ...data.tags[0], id: "oura-1" }] }],
    ["a removal of an Oura row", { removed: [{ id: "oura-1", removedAt: at }] }],
    ["an impossible date", { tags: [{ ...data.tags[0], date: "2026-02-30" }] }],
    ["an empty tag", { tags: [{ ...data.tags[0], tag: " " }] }],
    ["a time that does not sort", { notes: [{ ...data.notes[0], updatedAt: "tomorrow" }] }],
    ["a missing list", { notes: undefined }],
    ["a row that is not an object", { tags: [null] }]
  ])("rejects %s", (_name, patch) => {
    expect(parsePhoneTags({ ...data, ...patch })).toBeNull()
  })

  it("drops fields it does not know", () => {
    expect(parsePhoneTags({ ...data, tags: [{ ...data.tags[0], extra: 1 }] })).toEqual(data)
  })
})
