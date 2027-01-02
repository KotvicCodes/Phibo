// The encrypted file that carries tags from the phone app to the computer.
// Shared by both sides, so it must not depend on either one's storage.
import { isCalendarDate } from "../calendarDate"

export interface PhoneTag {
  // Unique per tap: adding a removed tag again creates a new id, so an old
  // removal can never delete it.
  id: string
  date: string
  tag: string
  createdAt: string
}

export interface PhoneRemoval {
  id: string
  removedAt: string
}

// One note per day. An empty note means the user cleared it.
export interface PhoneNote {
  date: string
  note: string
  updatedAt: string
}

export interface PhoneTags {
  tags: PhoneTag[]
  removed: PhoneRemoval[]
  notes: PhoneNote[]
}

// Messages stay privacy-safe: never tag names, notes, or dates.
export class PhoneTransferError extends Error {}

// Limits what a phone file can touch on the computer to the phone's own rows.
const phoneIdPattern = /^phone-[0-9a-f-]{36}$/
export const isPhoneTagId = (id: string) => phoneIdPattern.test(id)
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

// Not crypto.randomUUID, which older Android WebViews do not have.
export function newPhoneTagId() {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("")

  return `phone-${hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-")}`
}

function asRecord(value: unknown) {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {}
}

const isTimestamp = (value: unknown): value is string =>
  typeof value === "string" && timestampPattern.test(value)

const isDate = (value: unknown): value is string =>
  typeof value === "string" && isCalendarDate(value)

// Null when the shape is wrong. All or nothing: both sides are Phibo, so one
// bad row means the content cannot be trusted.
export function parsePhoneTags(value: unknown): PhoneTags | null {
  const { tags, removed, notes } = asRecord(value)

  if (!Array.isArray(tags) || !Array.isArray(removed) || !Array.isArray(notes)) {
    return null
  }

  const isId = (id: unknown) => typeof id === "string" && isPhoneTagId(id)
  const valid =
    tags.map(asRecord).every(
      (row) =>
        isId(row.id) &&
        isDate(row.date) &&
        typeof row.tag === "string" &&
        row.tag.trim() !== "" &&
        isTimestamp(row.createdAt)
    ) &&
    removed.map(asRecord).every((row) => isId(row.id) && isTimestamp(row.removedAt)) &&
    notes
      .map(asRecord)
      .every(
        (row) =>
          isDate(row.date) && typeof row.note === "string" && isTimestamp(row.updatedAt)
      )

  return valid
    ? {
        tags: tags.map(({ id, date, tag, createdAt }) => ({ id, date, tag, createdAt })),
        removed: removed.map(({ id, removedAt }) => ({ id, removedAt })),
        notes: notes.map(({ date, note, updatedAt }) => ({ date, note, updatedAt }))
      }
    : null
}

// The code is generated, never chosen: 16 characters from 32 give 80 random
// bits, which stay out of reach even for someone who holds the file. Letters
// and digits that look alike are left out.
const codeAlphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
const codeLength = 16

export function createTransferCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(codeLength))

  return formatTransferCode(
    Array.from(bytes, (byte) => codeAlphabet[byte % codeAlphabet.length]).join("")
  )
}

export function formatTransferCode(code: string) {
  return code.match(/.{1,4}/g)?.join("-") ?? ""
}

// Accepts any case, spacing, and dashes. Null when it cannot be a code.
export function readTransferCode(input: string) {
  const code = input.toUpperCase().replace(/[\s\p{P}]/gu, "")

  return code.length === codeLength &&
    [...code].every((character) => codeAlphabet.includes(character))
    ? formatTransferCode(code)
    : null
}

const schema = "phibo-phone-tags"
const version = 1
// Fixed per version, never read from the file.
const iterations = 600_000
const additionalData = new TextEncoder().encode(`${schema}:${version}`)

async function deriveKey(code: string, salt: BufferSource) {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(code.replaceAll("-", "")),
    "PBKDF2",
    false,
    ["deriveKey"]
  )

  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  )
}

function toBase64(bytes: Uint8Array) {
  let text = ""

  for (const byte of bytes) {
    text += String.fromCharCode(byte)
  }

  return btoa(text)
}

function fromBase64(value: unknown) {
  if (typeof value !== "string") {
    throw new TypeError("not base64")
  }

  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
}

export async function encryptPhoneTags(data: PhoneTags, code: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    await deriveKey(code, salt),
    new TextEncoder().encode(JSON.stringify(data))
  )

  return JSON.stringify({
    schema,
    version,
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(encrypted))
  })
}

export async function decryptPhoneTags(text: string, codeInput: string) {
  let file: Record<string, unknown>

  try {
    file = asRecord(JSON.parse(text))
  } catch {
    file = {}
  }

  if (file.schema !== schema) {
    throw new PhoneTransferError("This file is not from the Phibo phone app.")
  }

  if (file.version !== version) {
    throw new PhoneTransferError("This file was made by a newer Phibo version.")
  }

  const code = readTransferCode(codeInput)

  if (!code) {
    throw new PhoneTransferError(
      "Enter the 16-character code shown in the phone app."
    )
  }

  let content: unknown

  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(file.iv), additionalData },
      await deriveKey(code, fromBase64(file.salt)),
      fromBase64(file.data)
    )

    content = JSON.parse(new TextDecoder().decode(decrypted))
  } catch {
    throw new PhoneTransferError("The code does not match, or the file is damaged.")
  }

  const data = parsePhoneTags(content)

  if (!data) {
    throw new PhoneTransferError("This phone file is damaged.")
  }

  return data
}
