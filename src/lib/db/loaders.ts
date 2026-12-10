import { isCalendarDate } from "../calendarDate"
import { db } from "."

// Imports reject invalid dates, but rows stored by older versions can still
// carry one, and a single bad date breaks date formatting in every view.
// Every path that loads rows into the dashboard goes through these loaders
// so such rows stay out of the views. They remain stored, and backups still
// export them unchanged.
//
// Both come back ordered by date: dailyMetrics is keyed by date, and
// tagEntries reads through its date index.
export async function loadStoredDailyMetrics() {
  return withValidDates(await db.dailyMetrics.toArray())
}

export async function loadStoredTagEntries() {
  return withValidDates(await db.tagEntries.getAllByIndex("date"))
}

function withValidDates<T extends { date: string }>(rows: T[]) {
  return rows.filter((row) => isCalendarDate(row.date))
}
