import "fake-indexeddb/auto"

import { afterEach, expect, it, vi } from "vitest"
import { db } from "."
import { announceDataWiped, onExternalDataChange } from "./changeFeed"

const channels: BroadcastChannel[] = []

afterEach(async () => {
  channels.splice(0).forEach((channel) => channel.close())
  await db.tagEntries.clear()
})

// Stands in for another dashboard tab listening on the same channel.
function otherTab(onMessage: (event: MessageEvent) => void) {
  const channel = new BroadcastChannel("phibo-local-data")
  channel.onmessage = onMessage
  channels.push(channel)
}

it("tells other tabs after a write transaction commits", async () => {
  const received = vi.fn()
  otherTab(received)

  await db.transaction("rw", ["tagEntries"], async (tx) => {
    await tx.tagEntries.put({
      id: "a",
      date: "2026-01-01",
      tag: "tea",
      comment: null,
      sourceUpdatedAt: null,
      syncedAt: "2026-01-01T00:00:00Z"
    })
    await tx.tagEntries.delete("a")
  })

  await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1))
})

it("does not notify for reads", async () => {
  const received = vi.fn()
  otherTab(received)

  await db.tagEntries.toArray()
  await new Promise((resolve) => setTimeout(resolve, 50))

  expect(received).not.toHaveBeenCalled()
})

it("does not echo a tab's own writes back to it, but hears other tabs", async () => {
  const onChange = vi.fn()
  const stop = onExternalDataChange(onChange, 0)

  await db.tagEntries.clear()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(onChange).not.toHaveBeenCalled()

  const sender = new BroadcastChannel("phibo-local-data")
  channels.push(sender)
  sender.postMessage({ type: "changed" })
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))

  stop()
})

it("tells other tabs about a wipe, which an ordinary change is not", async () => {
  const received = vi.fn()
  otherTab((event: MessageEvent) => received(event.data))

  announceDataWiped()

  await vi.waitFor(() => expect(received).toHaveBeenCalledWith({ type: "wiped" }))
})

it("reports a wipe anywhere in a burst, and only for that burst", async () => {
  const onChange = vi.fn()
  const stop = onExternalDataChange(onChange, 20)
  const sender = new BroadcastChannel("phibo-local-data")
  channels.push(sender)

  sender.postMessage({ type: "changed" })
  sender.postMessage({ type: "wiped" })
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
  expect(onChange).toHaveBeenLastCalledWith({ wiped: true })

  // Deleting the last tag empties the tables too, but is no wipe.
  sender.postMessage({ type: "changed" })
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(2))
  expect(onChange).toHaveBeenLastCalledWith({ wiped: false })

  stop()
})
