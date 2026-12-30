import { crc32, deflateRawSync } from "node:zlib"

// Minimal ZIP writer for build scripts and tests. It writes the classic
// (non-ZIP64) layout with UNIX file attributes, DEFLATE or stored entries,
// and a fixed DOS timestamp so archives are reproducible byte for byte.
// The app itself only reads archives; see src/lib/zip/readZip.ts.

const unixFileAttributes = 0o100664 << 16
const versionMadeByUnix = (3 << 8) | 30
// The ZIP specification asks for 2.0 to extract DEFLATE data or a directory,
// and 1.0 for a stored file.
const versionNeededStored = 10
const versionNeededDeflate = 20
const utf8NameFlag = 0x0800

/**
 * @param {Array<{ name: string, data: string | Uint8Array, method?: "deflate" | "store" }>} entries
 * @param {{ comment?: string, date?: Date, level?: number }} [options]
 * @returns {Buffer<ArrayBuffer>}
 */
export function createZip(entries, options = {}) {
  const date = options.date ?? new Date("1980-01-01T00:00:00.000Z")
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1)
  const dosDate =
    ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate()
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8")
    const data = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : Buffer.from(entry.data)
    const deflate = (entry.method ?? "deflate") === "deflate"
    const body = deflate ? deflateRawSync(data, { level: options.level ?? 9 }) : data
    const flags = /^[\x20-\x7e]*$/.test(entry.name) ? 0 : utf8NameFlag
    const shared = Buffer.alloc(26)

    shared.writeUInt16LE(
      deflate || entry.name.endsWith("/") ? versionNeededDeflate : versionNeededStored,
      0
    )
    shared.writeUInt16LE(flags, 2)
    shared.writeUInt16LE(deflate ? 8 : 0, 4)
    shared.writeUInt16LE(dosTime, 6)
    shared.writeUInt16LE(dosDate, 8)
    shared.writeUInt32LE(crc32(data), 10)
    shared.writeUInt32LE(body.length, 14)
    shared.writeUInt32LE(data.length, 18)
    shared.writeUInt16LE(name.length, 22)
    shared.writeUInt16LE(0, 24)

    const local = Buffer.concat([u32(0x04034b50), shared, name, body])
    const central = Buffer.alloc(46)

    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(versionMadeByUnix, 4)
    shared.copy(central, 6)
    // Bytes 32-41: comment length, disk number, internal attributes stay 0.
    central.writeUInt32LE(unixFileAttributes >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    localParts.push(local)
    centralParts.push(central, name)
    offset += local.length
  }

  const centralDirectory = Buffer.concat(centralParts)
  const comment = Buffer.from(options.comment ?? "", "utf8")
  const end = Buffer.alloc(22)

  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(comment.length, 20)

  return Buffer.concat([...localParts, centralDirectory, end, comment])
}

function u32(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value)
  return buffer
}
