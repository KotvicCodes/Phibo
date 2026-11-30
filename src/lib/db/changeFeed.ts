import type { DBCore, Middleware } from "dexie"

// Tells other open dashboard tabs that this tab committed a change to local
// data, so they reload instead of showing (and analyzing) stale or wiped
// data. BroadcastChannel never delivers a message back to the channel that
// posted it, so a tab does not reload for its own writes.
const channelName = "phibo-local-data"

let channel: BroadcastChannel | null = null

function getChannel() {
  if (!channel && typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(channelName)
  }

  return channel
}

// Dexie middleware: after a transaction that wrote anything commits, post
// one change notice. Posting on commit (not per write) means a receiving tab
// reads the finished state, never a half-applied transaction.
export const changeBroadcastMiddleware: Middleware<DBCore> = {
  stack: "dbcore",
  name: "phiboChangeBroadcast",
  create(down) {
    const notifiedTransactions = new WeakSet<object>()

    return {
      ...down,
      table(tableName) {
        const table = down.table(tableName)

        return {
          ...table,
          mutate(request) {
            const transaction = request.trans as unknown as IDBTransaction

            if (
              typeof transaction?.addEventListener === "function" &&
              !notifiedTransactions.has(transaction)
            ) {
              notifiedTransactions.add(transaction)
              transaction.addEventListener("complete", () => {
                getChannel()?.postMessage({ type: "changed" })
              })
            }

            return table.mutate(request)
          }
        }
      }
    }
  }
}

// Tells other tabs that this tab deleted all local data. Empty tables alone
// cannot tell a wipe from deleting the last tag, so a wipe says so itself.
export function announceDataWiped() {
  getChannel()?.postMessage({ type: "wiped" })
}

export interface ExternalDataChange {
  // True when the burst included a wipe of all local data.
  wiped: boolean
}

// Calls `onChange` when another tab commits a change, at most once per
// burst of changes. Returns an unsubscribe function.
export function onExternalDataChange(
  onChange: (change: ExternalDataChange) => void,
  delayMs = 150
) {
  // Listening on the same channel object that posts is what keeps a tab's
  // own notices from coming back to it.
  const listener = getChannel()

  if (!listener) {
    return () => {}
  }

  let timer: ReturnType<typeof setTimeout> | null = null
  let wiped = false
  const handleMessage = (event: MessageEvent) => {
    if (event.data?.type === "wiped") {
      wiped = true
    }

    if (timer) {
      clearTimeout(timer)
    }

    timer = setTimeout(() => {
      const change = { wiped }

      timer = null
      wiped = false
      onChange(change)
    }, delayMs)
  }

  listener.addEventListener("message", handleMessage)

  return () => {
    if (timer) {
      clearTimeout(timer)
    }

    listener.removeEventListener("message", handleMessage)
  }
}
