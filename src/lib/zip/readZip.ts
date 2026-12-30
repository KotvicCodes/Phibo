// Minimal ZIP reader built on the platform's DecompressionStream. It reads
// the central directory, supports stored and DEFLATE entries and ZIP64
// sizes and offsets, and refuses encrypted entries. Entries are inflated
// lazily, one at a time, so only the files the caller asks for are
// decompressed.

const endOfCentralDirectorySignature = 0x06054b50
const zip64EndLocatorSignature = 0x07064b50
const zip64EndSignature = 0x06064b50
const centralFileHeaderSignature = 0x02014b50
const digitalSignature = 0x05054b50
const localFileHeaderSignature = 0x04034b50
const zip64ExtraFieldId = 0x0001
const encryptedFlag = 0x0001
const methodStored = 0
const methodDeflate = 8
// EOCD record (22 bytes) plus the longest possible archive comment.
const maxEndRecordSearch = 22 + 0xffff

export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ZipFormatError"
  }
}

export interface ZipEntry {
  name: string
  isDirectory: boolean
  bytes(): Promise<Uint8Array>
  text(): Promise<string>
}

interface CentralRecord {
  name: string
  flags: number
  method: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
  // Entry data must end before the central directory starts.
  dataLimit: number
  // DOS directory attribute bit, for directories named without a slash.
  directoryAttribute: boolean
}

interface DirectoryRecord {
  entryCount: number
  directorySize: number
  directoryOffset: number
  prefix: number
}

export function readZip(data: ArrayBuffer | Uint8Array): ZipEntry[] {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // When a name repeats, the last entry wins, as in other ZIP tools.
  const byName = new Map<string, CentralRecord>()

  for (const record of readCentralDirectory(bytes, view)) {
    byName.set(record.name, record)
  }

  return [...byName.values()].map((record) => ({
    name: record.name,
    isDirectory: record.name.endsWith("/") || record.directoryAttribute,
    bytes: () => extractEntry(bytes, view, record),
    text: async () => new TextDecoder().decode(await extractEntry(bytes, view, record))
  }))
}

// The end record is found by scanning backwards for its signature, but the
// archive comment can contain the same bytes. Try each candidate from the
// end and take the first that yields a valid, non-empty directory, falling
// back to a valid empty one.
function readCentralDirectory(bytes: Uint8Array, view: DataView) {
  let empty: CentralRecord[] | null = null
  let lastError: unknown = new ZipFormatError("Not a ZIP archive")
  let zip64Index: Map<number, number[]> | null = null
  const getZip64Index = () => (zip64Index ??= indexZip64EndRecords(view))

  for (const endOffset of endRecordCandidates(view)) {
    try {
      const records = readDirectoryAt(bytes, view, endOffset, getZip64Index)

      if (records.length > 0) {
        return records
      }

      empty ??= records
    } catch (error) {
      lastError = error
    }
  }

  if (empty) {
    return empty
  }

  throw lastError
}

function readDirectoryAt(
  bytes: Uint8Array,
  view: DataView,
  endOffset: number,
  getZip64Index: () => Map<number, number[]>
) {
  const entryCount = view.getUint16(endOffset + 10, true)
  const directorySize = view.getUint32(endOffset + 12, true)
  const directoryOffset = view.getUint32(endOffset + 16, true)

  // Offsets in the archive are relative to its own start. Data prepended
  // to the archive (a self-extracting stub, for example) shifts every
  // offset by the same amount, which the classic end record reveals.
  // A ZIP64 archive keeps its end records between the directory and the
  // classic end record, even when the classic fields are not saturated,
  // so it is detected by its locator and its values are used instead.
  const requiresZip64 =
    entryCount === 0xffff ||
    directorySize === 0xffffffff ||
    directoryOffset === 0xffffffff
  if (requiresZip64 || hasZip64Locator(view, endOffset)) {
    try {
      return readZip64Directory(bytes, view, endOffset, getZip64Index)
    } catch (error) {
      // A classic entry comment can look like a locator. Only saturated
      // classic fields make a valid ZIP64 record mandatory.
      if (requiresZip64 || !(error instanceof ZipFormatError)) {
        throw error
      }
    }
  }

  return readDirectoryRecords(bytes, view, endOffset, {
    entryCount,
    directorySize,
    directoryOffset,
    prefix: endOffset - (directoryOffset + directorySize)
  })
}

function readDirectoryRecords(
  bytes: Uint8Array,
  view: DataView,
  endOffset: number,
  { entryCount, directorySize, directoryOffset, prefix }: DirectoryRecord
) {
  if (prefix < 0 || directoryOffset + directorySize + prefix > endOffset) {
    throw new ZipFormatError("Central directory is out of range")
  }

  const decoder = new TextDecoder()
  const records: CentralRecord[] = []
  let cursor = directoryOffset + prefix
  const directoryEnd = cursor + directorySize

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > directoryEnd) {
      throw new ZipFormatError("Central directory is out of range")
    }

    if (view.getUint32(cursor, true) !== centralFileHeaderSignature) {
      throw new ZipFormatError("Invalid central directory entry")
    }

    const nameLength = view.getUint16(cursor + 28, true)
    const extraLength = view.getUint16(cursor + 30, true)
    const commentLength = view.getUint16(cursor + 32, true)
    const nameStart = cursor + 46
    const extraStart = nameStart + nameLength

    const entryEnd = extraStart + extraLength + commentLength

    if (entryEnd > directoryEnd) {
      throw new ZipFormatError("Central directory is out of range")
    }

    const record: CentralRecord = {
      name: decoder.decode(bytes.subarray(nameStart, extraStart)),
      flags: view.getUint16(cursor + 8, true),
      method: view.getUint16(cursor + 10, true),
      compressedSize: view.getUint32(cursor + 20, true),
      uncompressedSize: view.getUint32(cursor + 24, true),
      localHeaderOffset: view.getUint32(cursor + 42, true),
      dataLimit: directoryOffset + prefix,
      directoryAttribute: (view.getUint32(cursor + 38, true) & 0x10) !== 0
    }

    applyZip64Extra(view, extraStart, extraLength, record)
    record.localHeaderOffset += prefix

    // A directory copied into the archive comment, with its own fake end
    // record, can parse cleanly yet point at the wrong bytes. Every entry
    // must lead to a real local header for the candidate to be accepted.
    requireRange(view, record.localHeaderOffset, 30)

    if (view.getUint32(record.localHeaderOffset, true) !== localFileHeaderSignature) {
      throw new ZipFormatError("Invalid local file header")
    }

    records.push(record)
    cursor = entryEnd
  }

  // The declared count must cover the whole directory, otherwise imports
  // can silently omit files. A digital signature may follow its entries.
  if (cursor + 6 <= directoryEnd && view.getUint32(cursor, true) === digitalSignature) {
    cursor += 6 + view.getUint16(cursor + 4, true)
  }

  if (cursor !== directoryEnd) {
    throw new ZipFormatError("Central directory size mismatch")
  }

  return records
}

function* endRecordCandidates(view: DataView) {
  const lowest = Math.max(0, view.byteLength - maxEndRecordSearch)

  for (let offset = view.byteLength - 22; offset >= lowest; offset -= 1) {
    if (view.getUint32(offset, true) === endOfCentralDirectorySignature) {
      yield offset
    }
  }
}

function hasZip64Locator(view: DataView, endOffset: number) {
  const locatorOffset = endOffset - 20

  return locatorOffset >= 0 && view.getUint32(locatorOffset, true) === zip64EndLocatorSignature
}

// Maps each ZIP64 end locator to the end records that finish right before
// it, in file order. Built at most once per archive: scanning again for each
// end record candidate would let a crafted file freeze the import.
function indexZip64EndRecords(view: DataView) {
  const recordsByLocator = new Map<number, number[]>()
  const lastLocator = view.byteLength - 22 - 20

  for (let offset = 0; offset <= lastLocator - 56; offset += 1) {
    if (view.getUint32(offset, true) !== zip64EndSignature) {
      continue
    }

    const size = view.getBigUint64(offset + 4, true)

    if (size < 44n || size > BigInt(lastLocator)) {
      continue
    }

    const locatorOffset = offset + 12 + Number(size)

    if (
      locatorOffset > lastLocator ||
      view.getUint32(locatorOffset, true) !== zip64EndLocatorSignature
    ) {
      continue
    }

    const records = recordsByLocator.get(locatorOffset)

    if (records) {
      records.push(offset)
    } else {
      recordsByLocator.set(locatorOffset, [offset])
    }
  }

  return recordsByLocator
}

function readZip64Directory(
  bytes: Uint8Array,
  view: DataView,
  endOffset: number,
  getZip64Index: () => Map<number, number[]>
) {
  const locatorOffset = endOffset - 20

  if (locatorOffset < 0 || view.getUint32(locatorOffset, true) !== zip64EndLocatorSignature) {
    throw new ZipFormatError("Missing ZIP64 end locator")
  }

  const declaredOffset = readUint64(view, locatorOffset + 8)
  let empty: CentralRecord[] | null = null
  let lastError: unknown = new ZipFormatError("Invalid ZIP64 end record")

  for (const recordOffset of zip64EndOffsets(view, locatorOffset, declaredOffset, getZip64Index)) {
    try {
      const records = readDirectoryRecords(bytes, view, endOffset, {
        entryCount: readUint64(view, recordOffset + 32),
        directorySize: readUint64(view, recordOffset + 40),
        directoryOffset: readUint64(view, recordOffset + 48),
        prefix: recordOffset - declaredOffset
      })

      if (records.length > 0) {
        return records
      }

      empty ??= records
    } catch (error) {
      lastError = error
    }
  }

  if (empty) {
    return empty
  }

  throw lastError
}

function* zip64EndOffsets(
  view: DataView,
  locatorOffset: number,
  declaredOffset: number,
  getZip64Index: () => Map<number, number[]>
) {
  // The locator's offset is also relative to the archive start. Locate
  // the physical record to recover the displacement of a prefixed ZIP64
  // archive. Both its length and directory placement must agree with the
  // locator to skip stray signatures in the variable-length extension.
  const isConsistentRecord = (offset: number) => {
    if (offset > locatorOffset - 56 || view.getUint32(offset, true) !== zip64EndSignature) {
      return false
    }

    const size = view.getBigUint64(offset + 4, true)
    const directorySize = view.getBigUint64(offset + 40, true)
    const directoryOffset = view.getBigUint64(offset + 48, true)
    return (
      size >= 44n &&
      BigInt(offset) + 12n + size === BigInt(locatorOffset) &&
      directoryOffset + directorySize === BigInt(declaredOffset)
    )
  }

  if (isConsistentRecord(declaredOffset)) {
    yield declaredOffset
  }

  // Prefer an enclosing record over signatures inside its extension.
  // Callers still validate each directory and prefer non-empty results,
  // since a candidate in an entry comment can claim a smaller prefix.
  for (const offset of getZip64Index().get(locatorOffset) ?? []) {
    if (offset > declaredOffset && isConsistentRecord(offset)) {
      yield offset
    }
  }
}

// ZIP64 extended information holds 8-byte values only for the fields whose
// 4-byte slot is saturated, in this fixed order.
function applyZip64Extra(view: DataView, start: number, length: number, record: CentralRecord) {
  let cursor = start
  const end = start + length

  while (cursor + 4 <= end) {
    const id = view.getUint16(cursor, true)
    const size = view.getUint16(cursor + 2, true)
    const fieldEnd = cursor + 4 + size

    if (fieldEnd > end) {
      throw new ZipFormatError("Invalid extra field")
    }

    if (id === zip64ExtraFieldId) {
      let field = cursor + 4
      const next = () => {
        if (field + 8 > fieldEnd) {
          throw new ZipFormatError("Invalid ZIP64 extra field")
        }

        const value = readUint64(view, field)
        field += 8
        return value
      }

      if (record.uncompressedSize === 0xffffffff) record.uncompressedSize = next()
      if (record.compressedSize === 0xffffffff) record.compressedSize = next()
      if (record.localHeaderOffset === 0xffffffff) record.localHeaderOffset = next()
    }

    cursor = fieldEnd
  }
}

async function extractEntry(bytes: Uint8Array, view: DataView, record: CentralRecord) {
  if (record.flags & encryptedFlag) {
    throw new ZipFormatError("Encrypted entries are not supported")
  }

  const header = record.localHeaderOffset
  requireRange(view, header, 30)

  if (view.getUint32(header, true) !== localFileHeaderSignature) {
    throw new ZipFormatError("Invalid local file header")
  }

  const dataStart = header + 30 + view.getUint16(header + 26, true) + view.getUint16(header + 28, true)
  requireRange(view, dataStart, record.compressedSize)

  if (dataStart + record.compressedSize > record.dataLimit) {
    throw new ZipFormatError("Entry data overlaps the central directory")
  }

  const compressed = bytes.subarray(dataStart, dataStart + record.compressedSize)

  if (record.method === methodStored) {
    if (record.compressedSize !== record.uncompressedSize) {
      throw new ZipFormatError("Stored entry size mismatch")
    }

    // Copies even when the input is a Node Buffer, whose slice() aliases.
    return new Uint8Array(compressed)
  }

  if (record.method !== methodDeflate) {
    throw new ZipFormatError("Unsupported compression method")
  }

  return inflateRaw(compressed, record.uncompressedSize)
}

// Retains only bytes actually produced and stops as soon as the stream
// exceeds the declared size. Allocate the joined buffer only after the
// size matches, so a false declaration cannot force a huge allocation.
async function inflateRaw(compressed: Uint8Array, expectedSize: number) {
  const chunks: Uint8Array[] = []
  const stream = new Blob([compressed as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"))
  const reader = stream.getReader()
  let written = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()

      if (done) {
        break
      }

      if (written + value.length > expectedSize) {
        throw new ZipFormatError("Entry is larger than declared")
      }

      chunks.push(value)
      written += value.length
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error instanceof ZipFormatError ? error : new ZipFormatError("Corrupt compressed data")
  }

  if (written !== expectedSize) {
    throw new ZipFormatError("Entry is smaller than declared")
  }

  const output = new Uint8Array(written)
  let offset = 0

  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.length
  }

  return output
}

function readUint64(view: DataView, offset: number) {
  const value = view.getBigUint64(offset, true)

  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipFormatError("ZIP64 value is out of range")
  }

  return Number(value)
}

function requireRange(view: DataView, offset: number, length: number) {
  if (offset < 0 || length < 0 || offset + length > view.byteLength) {
    throw new ZipFormatError("ZIP structure is out of range")
  }
}
