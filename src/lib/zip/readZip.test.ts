import { readFile } from "node:fs/promises"
import { describe, expect, it, vi } from "vitest"
import { createZip } from "../../../scripts/zipWriter.mjs"
import { readZip, ZipFormatError } from "./readZip"

const sample = "day;score\n2026-01-01;80\n".repeat(50)

async function textOf(bytes: Uint8Array, name: string) {
  const entry = readZip(bytes).find((candidate) => candidate.name === name)

  if (!entry) {
    throw new Error(`missing ${name}`)
  }

  return entry.text()
}

describe("readZip", () => {
  it("reads deflated and stored entries, directories, and UTF-8 names", async () => {
    const bytes = createZip(
      [
        { name: "export/", data: "", method: "store" },
        { name: "export/dailysleep.csv", data: sample },
        { name: "export/stored.json", data: "[1,2,3]", method: "store" },
        { name: "export/spánek.csv", data: "příliš" },
        { name: "export/empty.csv", data: "" }
      ],
      { comment: "an archive comment" }
    )
    const entries = readZip(bytes)

    expect(entries.map((entry) => [entry.name, entry.isDirectory])).toEqual([
      ["export/", true],
      ["export/dailysleep.csv", false],
      ["export/stored.json", false],
      ["export/spánek.csv", false],
      ["export/empty.csv", false]
    ])
    expect(await textOf(bytes, "export/dailysleep.csv")).toBe(sample)
    expect(await textOf(bytes, "export/stored.json")).toBe("[1,2,3]")
    expect(await textOf(bytes, "export/spánek.csv")).toBe("příliš")
    expect(await textOf(bytes, "export/empty.csv")).toBe("")
  })

  it("accepts an ArrayBuffer view with a non-zero byte offset", async () => {
    const archive = createZip([{ name: "a.csv", data: sample }])
    const padded = new Uint8Array(archive.length + 7)
    padded.set(archive, 7)

    expect(await textOf(padded.subarray(7), "a.csv")).toBe(sample)
  })

  it("treats an entry with the DOS directory attribute as a directory", () => {
    const bytes = createZip([{ name: "reports", data: "", method: "store" }])
    bytes.writeUInt32LE(0x10, centralOffset(bytes) + 38)

    expect(readZip(bytes)[0].isDirectory).toBe(true)
  })

  it("returns stored bytes that do not alias a Buffer input", async () => {
    const bytes = createZip([{ name: "a.json", data: "stored", method: "store" }])
    const before = Buffer.from(bytes)
    const output = await readZip(bytes)[0].bytes()
    output[0] = 0x58

    expect(bytes.equals(before)).toBe(true)
  })

  it("rejects an entry whose data runs into the central directory", async () => {
    const bytes = createZip([{ name: "a.json", data: "stored", method: "store" }])
    const central = centralOffset(bytes)
    const size = bytes.readUInt32LE(central + 20) + 20
    bytes.writeUInt32LE(size, central + 20)
    bytes.writeUInt32LE(size, central + 24)

    await expect(readZip(bytes)[0].text()).rejects.toThrow("Entry data overlaps the central directory")
  })

  it("joins decompressed output spanning multiple stream chunks", async () => {
    const content = sample.repeat(100)
    const bytes = createZip([{ name: "a.csv", data: content }])

    expect(await textOf(bytes, "a.csv")).toBe(content)
  })

  it("reads the committed demo archive", async () => {
    const bytes = new Uint8Array(
      await readFile(new URL("../../../docs/demo/phibo-synthetic-oura.zip", import.meta.url))
    )
    const entries = readZip(bytes)

    expect(entries.map((entry) => entry.name)).toEqual([
      "dailysleep.csv",
      "dailyreadiness.csv",
      "dailyactivity.csv",
      "sleepmodel.csv",
      "dailystress.csv",
      "enhancedtag.csv"
    ])
    const tags = await entries[5].text()
    expect(tags.split("\n")[0]).toContain("custom_tag_name")
    expect(tags.length).toBe(41097)
  })

  it("reads ZIP64 sizes, offsets, and end records", async () => {
    expect(await textOf(toZip64(createZip([{ name: "big.csv", data: sample }])), "big.csv")).toBe(
      sample
    )
  })

  it("keeps the last entry when a name repeats", async () => {
    const bytes = createZip([
      { name: "dailysleep.csv", data: "day;score\n2026-01-01;80\n" },
      { name: "other/dailysleep.csv", data: "kept" },
      { name: "dailysleep.csv", data: "day;score\n2026-01-02;81\n" }
    ])
    const entries = readZip(bytes)

    expect(entries.map((entry) => entry.name)).toEqual(["dailysleep.csv", "other/dailysleep.csv"])
    expect(await entries[0].text()).toBe("day;score\n2026-01-02;81\n")
  })

  it("reads an archive with data prepended to it", async () => {
    const archive = createZip([
      { name: "a.csv", data: sample },
      { name: "b.csv", data: "b", method: "store" }
    ])
    const prefixed = Buffer.concat([Buffer.from("#!/bin/sh\nexit 0\n"), archive])

    expect(await textOf(prefixed, "a.csv")).toBe(sample)
    expect(await textOf(prefixed, "b.csv")).toBe("b")
  })

  it("ignores an end record signature inside the archive comment", async () => {
    const fakeEndRecord = "PK\u0005\u0006" + "\u0000".repeat(18)
    const bytes = createZip([{ name: "a.csv", data: sample }], { comment: fakeEndRecord })

    expect(readZip(bytes).map((entry) => entry.name)).toEqual(["a.csv"])
    expect(await textOf(bytes, "a.csv")).toBe(sample)
  })

  it("skips a directory and end record copied into the archive comment", async () => {
    const archive = createZip([{ name: "a.csv", data: "x", method: "store" }])
    const directoryStart = centralOffset(archive)
    const directory = archive.subarray(directoryStart, archive.length - 22)
    // A fake end record that points at the copied directory as if the
    // real archive were a prefix of it.
    const fakeEnd = Buffer.alloc(22)
    fakeEnd.writeUInt32LE(0x06054b50, 0)
    fakeEnd.writeUInt16LE(1, 8)
    fakeEnd.writeUInt16LE(1, 10)
    fakeEnd.writeUInt32LE(directory.length, 12)
    fakeEnd.writeUInt32LE(directoryStart, 16)
    const comment = Buffer.concat([directory, fakeEnd])
    const bytes = Buffer.concat([archive, comment])
    bytes.writeUInt16LE(comment.length, archive.length - 2)

    expect(readZip(bytes).map((entry) => entry.name)).toEqual(["a.csv"])
    expect(await textOf(bytes, "a.csv")).toBe("x")
  })

  it("reads a ZIP64 archive whose classic end record is not saturated", async () => {
    const bytes = toZip64(createZip([{ name: "big.csv", data: sample }]), { saturate: false })

    expect(await textOf(bytes, "big.csv")).toBe(sample)
  })

  it.each([false, true])(
    "reads a classic entry comment resembling a ZIP64 locator (prefix: %s)", async (prefixed) => {
      const archive = createZip([{ name: "a.csv", data: sample }])
      const endOffset = archive.length - 22
      const comment = Buffer.alloc(20)
      comment.writeUInt32LE(0x07064b50, 0)
      archive.writeUInt16LE(comment.length, centralOffset(archive) + 32)
      archive.writeUInt32LE(archive.readUInt32LE(endOffset + 12) + comment.length, endOffset + 12)
      const bytes = Buffer.concat([
        prefixed ? Buffer.from("#!/bin/sh\nexit 0\n") : Buffer.alloc(0),
        archive.subarray(0, endOffset),
        comment,
        archive.subarray(endOffset)
      ])

      expect(await textOf(bytes, "a.csv")).toBe(sample)
    }
  )

  it.each([true, false])(
    "skips a fake ZIP64 end record inside extension payload (saturated: %s)", async (saturate) => {
      const archive = toZip64(createZip([{ name: "big.csv", data: sample }]), {
        saturate,
        extensionLength: 80
      })
      const locatorOffset = archive.length - 22 - 20
      // One extensible data sector: a 2-byte tag and 4-byte payload length,
      // followed by opaque bytes that happen to end with a ZIP64-like record.
      const extensionOffset = locatorOffset - 80
      archive.writeUInt16LE(0x1234, extensionOffset)
      archive.writeUInt32LE(74, extensionOffset + 2)
      archive.writeUInt32LE(0x06064b50, locatorOffset - 56)
      archive.writeBigUInt64LE(44n, locatorOffset - 52)
      const bytes = Buffer.concat([Buffer.from("#!/bin/sh\nexit 0\n"), archive])

      expect(readZip(bytes).map((entry) => entry.name)).toEqual(["big.csv"])
      expect(await textOf(bytes, "big.csv")).toBe(sample)
    }
  )

  it.each([
    { saturate: true, extensionLength: 0 },
    { saturate: false, extensionLength: 0 },
    { saturate: true, extensionLength: 80 },
    { saturate: false, extensionLength: 80 }
  ])("reads prefixed ZIP64 archives with %j", async (options) => {
    const archive = toZip64(createZip([{ name: "big.csv", data: sample }]), options)
    const prefixed = Buffer.concat([Buffer.from("#!/bin/sh\nexit 0\n"), archive])

    expect(await textOf(prefixed, "big.csv")).toBe(sample)
  })

  it.each([true, false])(
    "prefers the enclosing ZIP64 record over a consistent extension record (saturated: %s)",
    async (saturate) => {
      const archive = toZip64(createZip([{ name: "big.csv", data: sample }]), {
        saturate,
        extensionLength: 80
      })
      const locatorOffset = archive.length - 22 - 20
      const declaredOffset = archive.readBigUInt64LE(locatorOffset + 8)
      const extensionOffset = locatorOffset - 80
      archive.writeUInt16LE(0x1234, extensionOffset)
      archive.writeUInt32LE(74, extensionOffset + 2)
      archive.writeUInt32LE(0x06064b50, locatorOffset - 56)
      archive.writeBigUInt64LE(44n, locatorOffset - 52)
      // This fake empty directory agrees with the locator's relative
      // offset, so the physical-placement check alone cannot reject it.
      archive.writeBigUInt64LE(declaredOffset, locatorOffset - 8)
      const bytes = Buffer.concat([Buffer.from("#!/bin/sh\nexit 0\n"), archive])

      expect(readZip(bytes).map((entry) => entry.name)).toEqual(["big.csv"])
      expect(await textOf(bytes, "big.csv")).toBe(sample)
    }
  )

  it("reads an empty archive", () => {
    expect(readZip(createZip([]))).toEqual([])
  })

  it.each([0, 1])("skips a ZIP64 decoy before the real record (count: %s)", async (count) => {
    const archive = toZip64(createZip([{ name: "big.csv", data: sample }]), { commentLength: 80 })
    const locatorOffset = archive.length - 22 - 20
    const declaredOffset = archive.readBigUInt64LE(locatorOffset + 8)
    const decoyOffset = locatorOffset - 56 - 56
    archive.writeUInt32LE(0x06064b50, decoyOffset)
    archive.writeBigUInt64LE(100n, decoyOffset + 4)
    archive.writeBigUInt64LE(BigInt(count), decoyOffset + 32)
    archive.writeBigUInt64LE(declaredOffset, decoyOffset + 48)
    // A long prefix places this entry-comment decoy above the locator's
    // relative offset. Its directory is empty or invalid, then the real
    // record describes the non-empty archive.
    const bytes = Buffer.concat([Buffer.alloc(100), archive])

    expect(await textOf(bytes, "big.csv")).toBe(sample)
  })

  it.each([false, true])("reads an empty ZIP64 archive (prefix: %s)", (prefixed) => {
    const record = Buffer.alloc(56)
    record.writeUInt32LE(0x06064b50, 0)
    record.writeBigUInt64LE(44n, 4)
    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(0x07064b50, 0)
    locator.writeUInt32LE(1, 16)
    const end = createZip([])
    end.writeUInt16LE(0xffff, 8)
    end.writeUInt16LE(0xffff, 10)
    end.writeUInt32LE(0xffffffff, 12)
    end.writeUInt32LE(0xffffffff, 16)
    const bytes = Buffer.concat([
      prefixed ? Buffer.alloc(17) : Buffer.alloc(0), record, locator, end
    ])

    expect(readZip(bytes)).toEqual([])
  })

  it("scans for ZIP64 end records once, whatever the number of end record candidates (#82)", () => {
    // Each candidate is a saturated end record behind a locator that points
    // nowhere, so none of them can be resolved without scanning.
    const candidate = Buffer.alloc(42)
    candidate.writeUInt32LE(0x07064b50, 0)
    candidate.writeUInt32LE(0x06054b50, 20)
    candidate.fill(0xff, 28, 40)
    const bytes = Buffer.concat([Buffer.alloc(100_000), ...Array(1000).fill(candidate)])
    const read = DataView.prototype.getUint32
    let reads = 0
    const spy = vi.spyOn(DataView.prototype, "getUint32")
    spy.mockImplementation(function (this: DataView, offset, littleEndian) {
      reads += 1

      if (reads > 1_000_000) {
        throw new Error("Scanned the archive more than once")
      }

      return read.call(this, offset, littleEndian)
    })

    try {
      expect(() => readZip(bytes)).toThrow(ZipFormatError)
    } finally {
      spy.mockRestore()
    }
  })

  it.each([0, 1])("rejects a directory whose entry count is understated as %s", (count) => {
    const bytes = createZip([
      { name: "a.csv", data: sample },
      { name: "b.csv", data: "b" }
    ])
    bytes.writeUInt16LE(count, bytes.length - 22 + 8)
    bytes.writeUInt16LE(count, bytes.length - 22 + 10)

    expect(() => readZip(bytes)).toThrow(ZipFormatError)
  })

  it("rejects a ZIP64 directory whose entry count is understated", () => {
    const bytes = toZip64(createZip([{ name: "a.csv", data: sample }]))
    const endOffset = bytes.length - 22 - 20 - 56
    bytes.writeBigUInt64LE(0n, endOffset + 24)
    bytes.writeBigUInt64LE(0n, endOffset + 32)

    expect(() => readZip(bytes)).toThrow(ZipFormatError)
  })

  it("keeps directory entries within the declared directory bounds", () => {
    const bytes = createZip([{ name: "a.csv", data: sample }])
    const central = centralOffset(bytes)
    // Extend the entry comment into the end record, outside the directory.
    bytes.writeUInt16LE(22, central + 32)

    expect(() => readZip(bytes)).toThrow(ZipFormatError)
  })

  it("reads a directory followed by its digital signature record", async () => {
    const archive = createZip([{ name: "a.csv", data: sample }])
    const endOffset = archive.length - 22
    const signature = Buffer.alloc(10)
    signature.writeUInt32LE(0x05054b50, 0)
    signature.writeUInt16LE(4, 4)
    archive.writeUInt32LE(archive.readUInt32LE(endOffset + 12) + signature.length, endOffset + 12)
    const bytes = Buffer.concat([
      archive.subarray(0, endOffset), signature, archive.subarray(endOffset)
    ])

    expect(await textOf(bytes, "a.csv")).toBe(sample)
  })

  it("rejects data that is not a ZIP archive", () => {
    expect(() => readZip(new TextEncoder().encode("day,score\n2026-01-01,80\n"))).toThrow(
      ZipFormatError
    )
    expect(() => readZip(new Uint8Array())).toThrow(ZipFormatError)
  })

  it("rejects a truncated archive", () => {
    const bytes = createZip([{ name: "a.csv", data: sample }])
    const endRecord = bytes.length - 22
    const truncated = new Uint8Array(bytes.length - 40)
    // Keep the end record but drop the tail of the central directory.
    truncated.set(bytes.subarray(0, truncated.length - 22))
    truncated.set(bytes.subarray(endRecord), truncated.length - 22)

    expect(() => readZip(truncated)).toThrow(ZipFormatError)
  })

  it("rejects corrupt compressed data", async () => {
    const bytes = createZip([{ name: "a.csv", data: sample }])
    bytes.fill(0xff, 30 + 5, 30 + 9)

    await expect(readZip(bytes)[0].text()).rejects.toBeInstanceOf(ZipFormatError)
  })

  it("stops inflating once an entry exceeds its declared size", async () => {
    const bytes = createZip([{ name: "a.csv", data: sample }])
    const central = centralOffset(bytes)
    bytes.writeUInt32LE(10, central + 24)

    await expect(readZip(bytes)[0].text()).rejects.toThrow("Entry is larger than declared")
  })

  it("rejects an entry that ends before its declared size", async () => {
    const bytes = createZip([{ name: "a.csv", data: sample }])
    const central = centralOffset(bytes)
    bytes.writeUInt32LE(sample.length + 1, central + 24)

    await expect(readZip(bytes)[0].text()).rejects.toThrow("Entry is smaller than declared")
  })

  it.each([false, true])("rejects an overstated size without allocating it (ZIP64: %s)", async (zip64) => {
    const archive = createZip([{ name: "a.csv", data: sample }])
    const bytes = zip64 ? toZip64(archive) : archive

    if (zip64) {
      // The ZIP64 extra field starts after the central header and name.
      bytes.writeBigUInt64LE(BigInt(Number.MAX_SAFE_INTEGER), centralOffset(archive) + 46 + 5 + 4)
    } else {
      bytes.writeUInt32LE(0xfffffffe, centralOffset(bytes) + 24)
    }

    const entry = readZip(bytes)[0]
    const NativeUint8Array = Uint8Array
    // Fail safely if extraction attempts a large allocation. No large
    // buffer is created, even when this regression runs against old code.
    vi.stubGlobal("Uint8Array", new Proxy(NativeUint8Array, {
      construct(target, args) {
        if (typeof args[0] === "number" && args[0] > 1024 * 1024) {
          throw new Error("Oversized allocation attempted")
        }

        return Reflect.construct(target, args)
      }
    }))

    try {
      await expect(entry.bytes()).rejects.toThrow("Entry is smaller than declared")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("refuses encrypted entries and unknown compression methods", async () => {
    const encrypted = createZip([{ name: "a.csv", data: sample }])
    encrypted.writeUInt16LE(1, centralOffset(encrypted) + 8)
    await expect(readZip(encrypted)[0].text()).rejects.toThrow("Encrypted entries")

    const bzip2 = createZip([{ name: "a.csv", data: sample }])
    bzip2.writeUInt16LE(12, centralOffset(bzip2) + 10)
    await expect(readZip(bzip2)[0].text()).rejects.toThrow("Unsupported compression method")
  })
})

function centralOffset(bytes: Buffer) {
  return bytes.readUInt32LE(bytes.length - 22 + 16)
}

// Rewrites a single-entry classic archive into ZIP64 form: saturated sizes
// and offset in the central entry with a ZIP64 extra field, then a ZIP64
// end record and locator ahead of a saturated classic end record.
function toZip64(archive: Buffer, { saturate = true, extensionLength = 0, commentLength = 0 } = {}) {
  const centralStart = centralOffset(archive)
  const local = archive.subarray(0, centralStart)
  const central = Buffer.from(archive.subarray(centralStart, archive.length - 22))
  const nameLength = central.readUInt16LE(28)
  const compressedSize = central.readUInt32LE(20)
  const uncompressedSize = central.readUInt32LE(24)
  const extra = Buffer.alloc(4 + 24)

  extra.writeUInt16LE(0x0001, 0)
  extra.writeUInt16LE(24, 2)
  extra.writeBigUInt64LE(BigInt(uncompressedSize), 4)
  extra.writeBigUInt64LE(BigInt(compressedSize), 12)
  extra.writeBigUInt64LE(0n, 20)
  central.writeUInt32LE(0xffffffff, 20)
  central.writeUInt32LE(0xffffffff, 24)
  central.writeUInt32LE(0xffffffff, 42)
  central.writeUInt16LE(extra.length, 30)
  central.writeUInt16LE(commentLength, 32)

  const directory = Buffer.concat([central.subarray(0, 46 + nameLength), extra, Buffer.alloc(commentLength)])
  const zip64End = Buffer.alloc(56 + extensionLength)
  zip64End.writeUInt32LE(0x06064b50, 0)
  zip64End.writeBigUInt64LE(BigInt(44 + extensionLength), 4)
  zip64End.writeBigUInt64LE(1n, 24)
  zip64End.writeBigUInt64LE(1n, 32)
  zip64End.writeBigUInt64LE(BigInt(directory.length), 40)
  zip64End.writeBigUInt64LE(BigInt(local.length), 48)

  const locator = Buffer.alloc(20)
  locator.writeUInt32LE(0x07064b50, 0)
  locator.writeBigUInt64LE(BigInt(local.length + directory.length), 8)
  locator.writeUInt32LE(1, 16)

  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  // Writers may keep small values in the classic record instead of
  // saturating them, relying on the ZIP64 records being present.
  end.writeUInt16LE(saturate ? 0xffff : 1, 8)
  end.writeUInt16LE(saturate ? 0xffff : 1, 10)
  end.writeUInt32LE(saturate ? 0xffffffff : directory.length, 12)
  end.writeUInt32LE(saturate ? 0xffffffff : local.length, 16)

  return Buffer.concat([local, directory, zip64End, locator, end])
}
