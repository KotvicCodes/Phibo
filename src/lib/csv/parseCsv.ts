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
  return readCsvRows(text, delimiter, Infinity, false)
}

// Match the former PapaParse fallback: inspect ten parsed rows, prefer the
// most consistent field count, then the larger average. Candidate order
// breaks remaining ties. This is only a guess; the chosen parse stays strict.
export function guessCsvDelimiter(text: string, delimiters: string[]): string {
  let bestDelimiter = ""
  let bestDelta = Infinity
  let bestAverage = 0
  const lineEnding = guessCsvLineEnding(text, delimiters)

  for (const delimiter of delimiters) {
    const rows = readCsvRows(text, delimiter, 10, lineEnding).filter((row) => !isBlankRow(row))
    const average = rows.reduce((sum, row) => sum + row.length, 0) / rows.length
    let delta = 0

    for (let index = 1; index < rows.length; index += 1) {
      delta += Math.abs(rows[index].length - rows[index - 1].length)
    }

    if (average > 1.99 && (delta < bestDelta || (delta === bestDelta && average > bestAverage))) {
      bestDelimiter = delimiter
      bestDelta = delta
      bestAverage = average
    }
  }

  return bestDelimiter
}

// Sampling uses the former parser's single inferred row ending. A quoted LF
// in a CRLF file must stay inside an unquoted field for a wrong candidate,
// otherwise its field counts can look more consistent than the real one.
function guessCsvLineEnding(text: string, delimiters: string[]): string {
  const sample = withoutQuotedFields(text.slice(0, 1024 * 1024), delimiters)
  const carriageReturns = sample.split("\r")
  const firstLineFeed = sample.indexOf("\n")

  if (
    carriageReturns.length === 1 ||
    (firstLineFeed !== -1 && firstLineFeed < carriageReturns[0].length)
  ) {
    return "\n"
  }

  const crlfCount = carriageReturns.filter((part) => part.startsWith("\n")).length

  return crlfCount >= carriageReturns.length / 2 ? "\r\n" : "\r"
}

// Drops quoted fields. A quote opens one only at the start of a field, so a
// stray quote inside an unquoted field cannot pair up with a later opener.
// The delimiter is not known yet, so any candidate counts as a field start.
function withoutQuotedFields(sample: string, delimiters: string[]) {
  const fieldStarts = new Set([...delimiters, "\r", "\n"])
  let kept = ""
  let keptUpTo = 0
  let opener = sample.indexOf('"')

  while (opener !== -1) {
    if (opener > 0 && !fieldStarts.has(sample[opener - 1])) {
      opener = sample.indexOf('"', opener + 1)
      continue
    }

    let closer = sample.indexOf('"', opener + 1)

    while (closer !== -1 && sample[closer + 1] === '"') {
      closer = sample.indexOf('"', closer + 2)
    }

    kept += sample.slice(keptUpTo, opener)
    keptUpTo = closer === -1 ? sample.length : closer + 1
    opener = sample.indexOf('"', keptUpTo)
  }

  return kept + sample.slice(keptUpTo)
}

function readCsvRows(text: string, delimiter: string, maxRows: number, guess: string | false): string[][] {
  if (delimiter.length !== 1 || delimiter === '"' || delimiter === "\r" || delimiter === "\n") {
    throw new CsvFormatError("Unsupported CSV delimiter")
  }

  const delimiterCode = delimiter.charCodeAt(0)
  const rows: string[][] = []
  let row: string[] = []
  let cursor = 0
  const length = text.length
  const isLineEnding = (index: number) =>
    guess
      ? text.startsWith(guess, index)
      : text.charCodeAt(index) === carriageReturn || text.charCodeAt(index) === lineFeed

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
          // Guessing counts the unfinished row too, like PapaParse's
          // preview. Actual imports still reject malformed quoting.
          if (guess) {
            row.push(value + text.slice(segmentStart))
            rows.push(row)
            return rows
          }

          throw new CsvFormatError("Quoted CSV field is not terminated")
        }

        if (text.charCodeAt(nextQuote + 1) === quote) {
          value += text.slice(segmentStart, nextQuote + 1)
          cursor = nextQuote + 2
          segmentStart = cursor
          continue
        }

        cursor = nextQuote + 1

        // Whitespace between the closing quote and the delimiter or line
        // break is tolerated and dropped.
        while (
          cursor < length &&
          !isLineEnding(cursor) &&
          isInlineWhitespace(text.charCodeAt(cursor), delimiterCode)
        ) {
          cursor += 1
        }

        const after = text.charCodeAt(cursor)

        if (
          // PapaParse's preview did not close a quote followed by trailing
          // whitespace at EOF. Preserve its counts only while guessing.
          (guess && cursor >= length && nextQuote !== length - 1) ||
          (cursor < length && after !== delimiterCode && !isLineEnding(cursor))
        ) {
          if (guess) {
            cursor = nextQuote + 1
            continue
          }

          throw new CsvFormatError("Quoted CSV field is followed by unexpected text")
        }

        value += text.slice(segmentStart, nextQuote)
        break
      }

      field = value
    } else {
      // Unquoted field: everything up to the next delimiter or line break.
      // A quote inside an unquoted field is kept as a literal character.
      const start = cursor

      while (cursor < length) {
        const code = text.charCodeAt(cursor)

        if (code === delimiterCode || isLineEnding(cursor)) {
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

    if (code === delimiterCode) {
      cursor += 1
      continue
    }

    cursor += guess ? guess.length : 1

    if (!guess && code === carriageReturn && text.charCodeAt(cursor) === lineFeed) {
      cursor += 1
    }

    rows.push(row)
    row = []

    if (cursor >= length || rows.length >= maxRows) {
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
  return code !== delimiterCode && String.fromCharCode(code).trim() === ""
}

function isBlankRow(row: string[]) {
  return row.every((field) => field.trim() === "")
}
