// Everything the page can ask of the Android side (WebBridge.java). The
// page has no other access to the phone, and none to the network.
export interface PhiboBridge {
  // The stored state, or "" before the first save. Throws when a stored
  // state exists but cannot be read.
  load(): string
  // False when nothing was written.
  save(state: string): boolean
  // Deletes the stored state and its key.
  erase(): boolean
  // Opens the system's save dialog. Ends with a "phibo-file" event.
  saveFile(name: string, text: string): void
  // How the last file dialog ended, once: "saved", "cancelled", "failed",
  // "interrupted" (Android closed the app while a file was being chosen), or
  // "". Also asked at startup, because Android may restart the app meanwhile.
  takeFileResult(): string
  // Minutes after midnight, or -1 when off.
  getReminder(): number
  // May ask for permission first. Ends with a "phibo-reminder" event.
  setReminder(minutes: number): void
  getVersion(): string
}

declare global {
  interface Window {
    phiboAndroid: PhiboBridge
  }
}

export const fileEvent = "phibo-file"
// "changed" or "denied".
export const reminderEvent = "phibo-reminder"
