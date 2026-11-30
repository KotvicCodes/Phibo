import { isCalendarDate } from "../calendarDate"
import { db } from "."

// Imports reject invalid dates, but rows stored by older versions can still
// carry one, and a single bad date breaks date formatting in every view.
// Every path that loads rows into the dashboard goes through these loaders
// so such rows stay out of the views. They remain stored, and backups still
// export them unchanged.
export async function loadStoredDailyMetrics() {
  return withValidDates(await db.dailyMetrics.orderBy("date").toArray())
}

export async function loadStoredTagEntries() {
  return withValidDates(await db.tagEntries.orderBy("date").toArray())
}

function withValidDates<T extends { date: string }>(rows: T[]) {
  return rows.filter((row) => isCalendarDate(row.date))
}
