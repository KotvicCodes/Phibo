import { describe, expect, it } from "vitest"
import { CsvFormatError, guessCsvDelimiter, parseCsvRecords, parseCsvRows } from "./parseCsv"

const marker = "SENSITIVE-MARKER-7f3a"

describe("parseCsvRows", () => {
  it("splits rows on LF, CRLF, and CR line breaks", () => {
    const expected = [["day", "score"], ["2026-01-01", "80"], ["2026-01-02", "81"]]

    expect(parseCsvRows("day,score\n2026-01-01,80\n2026-01-02,81\n", ",")).toEqual(expected)
    expect(parseCsvRows("day,score\r\n2026-01-01,80\r\n2026-01-02,81", ",")).toEqual(expected)
    expect(parseCsvRows("day,score\r2026-01-01,80\r2026-01-02,81\r", ",")).toEqual(expected)
  })

  it("strips a stray carriage return when line endings are mixed", () => {
    expect(parseCsvRows("day;score\n2026-01-01;80\r\n2026-01-02;81\n", ";")).toEqual([
      ["day", "score"],
      ["2026-01-01", "80"],
      ["2026-01-02", "81"]
    ])
  })

  it("reads quoted fields with delimiters, line breaks, and doubled quotes", () => {
    expect(parseCsvRows('day,comment\n1,"late, ""heavy""\r\ndinner"\n2,""\n', ",")).toEqual([
      ["day", "comment"],
      ["1", 'late, "heavy"\r\ndinner'],
      ["2", ""]
    ])
  })

  it("drops whitespace between a closing quote and the next delimiter or line break", () => {
    expect(parseCsvRows('a;b\n"x" \t;"y"  \n"z" ', ";")).toEqual([
      ["a", "b"],
      ["x", "y"],
      ["z"]
    ])
  })

  it("keeps a quote inside an unquoted field as a literal character", () => {
    expect(parseCsvRows('a,b\n5" screen,x"y\n', ",")).toEqual([
      ["a", "b"],
      ['5" screen', 'x"y']
    ])
  })

  it("keeps empty fields, including a trailing one", () => {
    expect(parseCsvRows("a\tb\tc\n1\t\t\n", "\t")).toEqual([
      ["a", "b", "c"],
      ["1", "", ""]
    ])
  })

  it("returns no rows for empty input", () => {
    expect(parseCsvRows("", ",")).toEqual([])
  })

  it("rejects malformed quoting without echoing file content", () => {
    for (const text of [`day,c\n1,"${marker}\n`, `day,c\n1,"${marker}"tail\n`]) {
      let caught: unknown

      try {
        parseCsvRows(text, ",")
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(CsvFormatError)
      expect((caught as Error).message).not.toContain(marker)
    }
  })

  it("rejects delimiters that would make the grammar ambiguous", () => {
    for (const delimiter of ["", ",,", '"', "\n", "\r"]) {
      expect(() => parseCsvRows("a", delimiter)).toThrow(CsvFormatError)
    }
  })
})

describe("guessCsvDelimiter", () => {
  const delimiters = [",", "\t", "|", ";", "\u001e", "\u001f"]

  it("prefers consistent field counts over a wider header", () => {
    expect(guessCsvDelimiter("a|b|c\u001ed\nx|y\u001ez\nw|v\u001eu\n", delimiters)).toBe("\u001e")
  })

  it("breaks consistency ties by average field count, then candidate order", () => {
    expect(guessCsvDelimiter("a|b\u001ec|d\nw|x\u001ey|z\n", delimiters)).toBe("|")
    expect(guessCsvDelimiter("a|b\u001ec\nx|y\u001ez\n", delimiters)).toBe("|")
  })

  it("requires at least two fields on average and ignores blank rows", () => {
    expect(guessCsvDelimiter("day|score\n2026-01-01\n", delimiters)).toBe("")
    expect(guessCsvDelimiter("\n \n", delimiters)).toBe("")
    expect(guessCsvDelimiter("\n \nday|score\n2026-01-01|80\n", delimiters)).toBe("|")
  })

  it("limits the guess to ten parsed rows", () => {
    const text = [
      ...Array(10).fill("a|b\u001ec|d"),
      ...Array(20).fill("x\u001ey\u001ez")
    ].join("\n")

    expect(guessCsvDelimiter(text, delimiters)).toBe("|")
  })

  it("counts malformed quoted rows without making the actual parse lenient", () => {
    for (const suffix of ['"80', '"80"tail']) {
      const text = `day|score\n2026-01-01|${suffix}\n`
      const delimiter = guessCsvDelimiter(text, delimiters)

      expect(delimiter).toBe("|")
      expect(() => parseCsvRows(text, delimiter)).toThrow(CsvFormatError)
    }
  })

  it("preserves the old preview's counts for a quote followed by whitespace at EOF", () => {
    expect(guessCsvDelimiter('\u001e"\n\n \n" ', delimiters)).toBe("\u001e")
  })

  it.each([["\r\n", "\n"], ["\n", "\r"], ["\r", "\n"]])(
    "samples %j rows without splitting quoted %j under another delimiter",
    (lineEnding, quotedLineEnding) => {
      const text = `day\u001fscore\u001f"note|a|b"${lineEnding}2026-01-01\u001f80\u001f"x|y|z${quotedLineEnding}x|y|z"${lineEnding}`

      expect(guessCsvDelimiter(text, delimiters)).toBe("\u001f")
    }
  )

  it("does not let a stray quote inside a field expose a quoted line break (#94)", () => {
    const text = [
      'day\u001fscreen 5"\u001f"a|b|c|d\na|b|c|d"',
      '2026-01-01\u001f80\u001f"x|y|z|said ""w"""',
      ""
    ].join("\r\n")

    expect(guessCsvDelimiter(text, delimiters)).toBe("\u001f")
  })
})

describe("parseCsvRecords", () => {
  const transformHeader = (header: string) => header.trim().replace(/^﻿/, "")

  it("keys rows by the transformed header", () => {
    expect(
      parseCsvRecords("﻿ day ; score \n2026-01-01;80\n", { delimiter: ";", transformHeader })
    ).toEqual([{ day: "2026-01-01", score: "80" }])
  })

  it("skips blank rows anywhere, including rows of only delimiters or spaces", () => {
    expect(
      parseCsvRecords("\n  \nday,score\n\n,\n , \n2026-01-01,80\n\n", { delimiter: "," })
    ).toEqual([{ day: "2026-01-01", score: "80" }])
  })

  it("omits missing trailing fields and drops fields beyond the header", () => {
    expect(parseCsvRecords("day,score,note\n1\n2,80,a,extra\n", { delimiter: "," })).toEqual([
      { day: "1" },
      { day: "2", score: "80", note: "a" }
    ])
  })

  it("keeps the first column when a header name repeats", () => {
    expect(parseCsvRecords("day,score,day\n1,80,2\n", { delimiter: "," })).toEqual([
      { day: "1", score: "80" }
    ])
  })

  it("keeps a __proto__ header as an own key without touching the prototype", () => {
    const [record] = parseCsvRecords("__proto__,score\nvalue,80\n", { delimiter: "," })

    expect(Object.getPrototypeOf(record)).toBe(Object.prototype)
    expect(Object.keys(record)).toEqual(["__proto__", "score"])
    expect(Object.getOwnPropertyDescriptor(record, "__proto__")?.value).toBe("value")
    expect(record.score).toBe("80")
  })

  it("returns no records for a file with only a header or only blank lines", () => {
    expect(parseCsvRecords("day,score\n", { delimiter: "," })).toEqual([])
    expect(parseCsvRecords("\n \n", { delimiter: "," })).toEqual([])
  })
})
