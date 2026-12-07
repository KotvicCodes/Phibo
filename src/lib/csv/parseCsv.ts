// Minimal RFC 4180 CSV parser for Oura exports. Fields may be quoted with
// `"`, quotes inside a quoted field are doubled, and quoted fields may span
// lines. Rows end at `\r\n`, `\n`, or `\r` outside quotes. Malformed quoting
// throws a CsvFormatError with fixed text, never the offending content.

export class CsvFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CsvFormatError"
  }
}

const quote = 34 // "
const carriageReturn = 13 // \r
const lineFeed = 10 // \n

export function parseCsvRows(text: string, delimiter: string): string[][] {
  if (delimiter.length !== 1 || delimiter === '"' || delimiter === "\r" || delimiter === "\n") {
    throw new CsvFormatError("Unsupported CSV delimiter")
  }

  const delimiterCode = delimiter.charCodeAt(0)
  const rows: string[][] = []
  let row: string[] = []
  let cursor = 0
  const length = text.length

  if (length === 0) {
    return rows
  }

  for (;;) {
    let field: string

    if (text.charCodeAt(cursor) === quote) {
      // Quoted field: collect up to the closing quote, unescaping "".
      let value = ""
      let segmentStart = cursor + 1
      cursor += 1

      for (;;) {
        const nextQuote = text.indexOf('"', cursor)

        if (nextQuote === -1) {
          throw new CsvFormatError("Quoted CSV field is not terminated")
        }

        if (text.charCodeAt(nextQuote + 1) === quote) {
          value += text.slice(segmentStart, nextQuote + 1)
          cursor = nextQuote + 2
          segmentStart = cursor
          continue
        }

        value += text.slice(segmentStart, nextQuote)
        cursor = nextQuote + 1
        break
      }

      // Whitespace between the closing quote and the delimiter or line
      // break is tolerated and dropped.
      while (cursor < length && isInlineWhitespace(text.charCodeAt(cursor), delimiterCode)) {
        cursor += 1
      }

      const after = text.charCodeAt(cursor)

      if (
        cursor < length &&
        after !== delimiterCode &&
        after !== lineFeed &&
        after !== carriageReturn
      ) {
        throw new CsvFormatError("Quoted CSV field is followed by unexpected text")
      }

      field = value
    } else {
      // Unquoted field: everything up to the next delimiter or line break.
      // A quote inside an unquoted field is kept as a literal character.
      const start = cursor

      while (cursor < length) {
        const code = text.charCodeAt(cursor)

        if (code === delimiterCode || code === lineFeed || code === carriageReturn) {
          break
        }

        cursor += 1
      }

      field = text.slice(start, cursor)
    }

    row.push(field)

    if (cursor >= length) {
      rows.push(row)
      return rows
    }

    const code = text.charCodeAt(cursor)
    cursor += 1

    if (code === delimiterCode) {
      continue
    }

    if (code === carriageReturn && text.charCodeAt(cursor) === lineFeed) {
      cursor += 1
    }

    rows.push(row)
    row = []

    if (cursor >= length) {
      return rows
    }
  }
}

export interface CsvRecordOptions {
  delimiter: string
  transformHeader?: (header: string) => string
}

// Parses a CSV with a header row into one record per data row, keyed by
// header. Rows whose fields are all blank are skipped, including leading
// blank rows before the header. A row with fewer fields than the header
// omits the missing keys; extra fields beyond the header are dropped. When
// a header name repeats, the first column with that name wins.
export function parseCsvRecords(text: string, options: CsvRecordOptions) {
  const rows = parseCsvRows(text, options.delimiter).filter((row) => !isBlankRow(row))
  const [headerRow, ...dataRows] = rows

  if (!headerRow) {
    return []
  }

  const transform = options.transformHeader ?? ((header: string) => header)
  const columns: Array<[index: number, key: string]> = []
  const seen = new Set<string>()

  headerRow.forEach((header, index) => {
    const key = transform(header)

    if (!seen.has(key)) {
      seen.add(key)
      columns.push([index, key])
    }
  })

  return dataRows.map((row) => {
    const record: Record<string, string> = {}

    for (const [index, key] of columns) {
      if (index < row.length) {
        // defineProperty keeps a header such as "__proto__" an own key
        // instead of invoking the inherited setter.
        Object.defineProperty(record, key, {
          configurable: true,
          enumerable: true,
          value: row[index],
          writable: true
        })
      }
    }

    return record
  })
}

function isInlineWhitespace(code: number, delimiterCode: number) {
  return (
    code !== delimiterCode &&
    code !== lineFeed &&
    code !== carriageReturn &&
    String.fromCharCode(code).trim() === ""
  )
}

function isBlankRow(row: string[]) {
  return row.every((field) => field.trim() === "")
}
