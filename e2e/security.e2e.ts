import { createSocket } from "node:dgram"
import { createServer, type Server } from "node:http"
import { createServer as createTcpServer, type AddressInfo } from "node:net"
import { networkInterfaces } from "node:os"
import type { ElectronApplication, Page } from "playwright-core"
import { afterAll, beforeAll, expect, it } from "vitest"
import { contentSecurityPolicy } from "../src/desktop/policy"
import { createProfile, electronPath, appFolder, launch, runProcess, sandboxArgs } from "./harness"

let profile: Awaited<ReturnType<typeof createProfile>>
let app: ElectronApplication
let page: Page
let server: Server
let serverUrl: string
const hits: string[] = []

beforeAll(async () => {
  server = createServer((request, response) => {
    hits.push(request.url ?? "")
    response.setHeader("Access-Control-Allow-Origin", "*").end("ok")
  })
  server.on("upgrade", (request, socket) => {
    hits.push(`upgrade ${request.url}`)
    socket.destroy()
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  profile = await createProfile()
  ;({ app, page } = await launch(profile.path))
})

afterAll(async () => {
  await app?.close()
  await new Promise((done) => server.close(done))
  await profile?.remove()
})

it("keeps the page away from the computer", async () => {
  expect(
    await page.evaluate(() => {
      const scope = globalThis as Record<string, unknown>

      return ["require", "process", "module", "electron", "Buffer"].filter(
        (name) => scope[name] !== undefined
      )
    })
  ).toEqual([])

  const preferences = await app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents as unknown as {
      getLastWebPreferences(): Record<string, unknown>
    }

    return contents.getLastWebPreferences()
  })

  expect(preferences).toMatchObject({
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true
  })
  expect(preferences.preload).toBeUndefined()
})

it("sends nothing from the page to the network", async () => {
  await page.evaluate(async (url) => {
    const settle = (run: () => unknown) =>
      Promise.resolve().then(run).catch(() => {})

    await settle(() => fetch(`${url}/fetch`))
    await settle(() => fetch(`${url}/no-cors`, { mode: "no-cors" }))
    await settle(() => navigator.sendBeacon(`${url}/beacon`, "x"))
    await settle(() => new WebSocket(url.replace("http", "ws")))
    await settle(() => new EventSource(`${url}/events`))

    for (const [tag, attribute] of [
      ["img", "src"],
      ["script", "src"],
      ["iframe", "src"],
      ["video", "src"]
    ]) {
      const node = document.createElement(tag)
      node.setAttribute(attribute, `${url}/${tag}`)
      document.body.append(node)
    }

    const link = document.createElement("link")
    link.rel = "stylesheet"
    link.href = `${url}/css`
    document.head.append(link)
    await new Promise((done) => setTimeout(done, 1000))
  }, serverUrl)

  expect(hits).toEqual([])
})

// The next three check one layer each, since any single layer is enough to
// keep the test above passing.
it("serves the page with its content security policy", async () => {
  expect(
    await app.evaluate(async ({ session }) =>
      (await session.defaultSession.fetch("phibo://app/index.html")).headers.get(
        "content-security-policy"
      )
    )
  ).toBe(contentSecurityPolicy)
})

it("cancels requests in the session's filter", async () => {
  const reason = await app.evaluate(async ({ BrowserWindow }, url) => {
    const window = new BrowserWindow({ show: false })

    try {
      await window.loadURL(`${url}/window`)
      return "loaded"
    } catch (error) {
      return String(error)
    } finally {
      window.destroy()
    }
  }, serverUrl)

  // Without the filter the resolver rule fails it with another error.
  expect(reason).toContain("ERR_BLOCKED_BY_CLIENT")
  expect(hits).toEqual([])
})

it("sends nothing through WebRTC, which ignores the other rules", async () => {
  // Chromium treats loopback addresses specially, so use a real one.
  const address =
    Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry?.family === "IPv4" && !entry.internal)?.address ?? "127.0.0.1"
  let packets = 0
  let connections = 0
  const udp = createSocket("udp4").on("message", () => (packets += 1))
  const tcp = createTcpServer((socket) => {
    connections += 1
    socket.on("error", () => {}).destroy()
  })

  await new Promise<void>((done) => udp.bind(0, address, done))
  await new Promise<void>((done) => tcp.listen(0, address, done))

  try {
    await page.evaluate(
      async ({ stun, turn }) => {
        const connection = new RTCPeerConnection({
          iceServers: [
            { urls: `stun:${stun}` },
            { credential: "x", urls: `turn:${turn}?transport=tcp`, username: "x" }
          ]
        })

        connection.createDataChannel("x")
        await connection.setLocalDescription(await connection.createOffer())
        await new Promise((done) => setTimeout(done, 2000))
        connection.close()
      },
      {
        stun: `${address}:${udp.address().port}`,
        turn: `${address}:${(tcp.address() as AddressInfo).port}`
      }
    )
  } finally {
    udp.close()
    tcp.close()
  }

  expect({ connections, packets }).toEqual({ connections: 0, packets: 0 })
})

it("stays on the dashboard and opens only the Oura link outside", async () => {
  await app.evaluate(({ shell }) => {
    const opened: string[] = []
    ;(globalThis as Record<string, unknown>).opened = opened
    shell.openExternal = async (url: string) => {
      opened.push(url)
    }
  })

  await page.evaluate((url) => {
    window.open(`${url}/popup`)
    window.open("file:///etc/passwd")
  }, serverUrl)
  await page.getByRole("button", { name: "Import data" }).click()
  await page.getByRole("link", { name: "Oura Membership Hub" }).click()

  await expect
    .poll(() => app.evaluate(() => (globalThis as Record<string, unknown>).opened))
    .toEqual(["https://membership.ouraring.com/"])
  expect(app.windows()).toHaveLength(1)
  expect(hits).toEqual([])
  expect(await page.getByText("Oura key").count()).toBe(0)
  await page.getByRole("button", { name: "Close", exact: true }).click()
})

it("keeps its database when the disk runs low", async () => {
  await expect.poll(() => page.evaluate(() => navigator.storage.persisted())).toBe(true)
})

it("denies browser permissions", async () => {
  expect(
    await page.evaluate(async () => {
      const states = await Promise.all(
        ["geolocation", "notifications", "camera", "microphone"].map(
          async (name) =>
            (await navigator.permissions.query({ name: name as PermissionName })).state
        )
      )

      return [...new Set(states)]
    })
  ).toEqual(["denied"])
})

it("does not serve files from outside the page folder", async () => {
  const statuses = await app.evaluate(async ({ session }) =>
    Promise.all(
      ["index.html", "..%2fpackage.json", "..%2fmain.js", "missing.js"].map(
        async (path) =>
          (await session.defaultSession.fetch(`phibo://app/${path}`)).status
      )
    )
  )

  expect(statuses).toEqual([200, 404, 404, 404])
})

it("lets only one copy use a profile", async () => {
  const second = await runProcess(electronPath, [
    appFolder,
    `--user-data-dir=${profile.path}`,
    ...sandboxArgs
  ])

  expect(second.code).toBe(0)
  expect(app.windows()).toHaveLength(1)
  await page.getByRole("button", { name: "Import data" }).waitFor()
})

// Last, because Playwright keeps waiting for a navigation that the app
// cancels, so its own actions stall afterwards. Plain scripts still run.
it("cannot be navigated away", async () => {
  await page.evaluate(async (url) => {
    location.href = `${url}/navigate`
    await new Promise((done) => setTimeout(done, 500))
  }, serverUrl)

  expect(
    await page.evaluate(() => [
      location.href,
      document.querySelectorAll(".dashboard-sync-button").length
    ])
  ).toEqual(["phibo://app/index.html", 1])
  expect(hits).toEqual([])
})
