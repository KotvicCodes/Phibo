// True only for a real YYYY-MM-DD calendar day: rejects malformed strings
// and impossible dates such as 2026-02-30.
export function isCalendarDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)

  if (!match) {
    return false
  }

  const [year, month, day] = match.slice(1).map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

// Negative when `left` is older, 0 when they are equal or either is unknown.
export function compareTimes(left: string | null, right: string | null) {
  const difference = Date.parse(left ?? "") - Date.parse(right ?? "")

  return Number.isNaN(difference) ? 0 : difference
}

// The last day of something that lasts from `first`, or null when it is a
// single day. A missing, equal, or earlier end means one day, and so does a
// range of over a year, which is a mistake rather than a habit or a trip.
export function getRangeEnd(first: string, last: string | null | undefined) {
  if (!last || last <= first || !isCalendarDate(last)) {
    return null
  }

  return Date.parse(last) - Date.parse(first) <= 366 * 86_400_000 ? last : null
}
