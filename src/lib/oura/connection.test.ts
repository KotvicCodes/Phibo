import "fake-indexeddb/auto"

import { afterEach, expect, it, vi } from "vitest"
import { db } from "../db"
import {
  authorizeWithOura,
  buildOAuthConnection,
  getFreshConnection,
  isOAuthConnection
} from "./connection"
import { createCodeChallenge } from "./oauth"

const client = { clientId: "client", clientSecret: "secret" }
const redirectUri = "https://ext.chromiumapp.org/oura"

afterEach(async () => {
  vi.unstubAllGlobals()
  await db.authTokens.clear()
})

function tokenResponse(body: Record<string, unknown>) {
  return vi.fn(async (_url: string, _init?: RequestInit) => Response.json(body))
}

it("signs in with a state check and trades the code for tokens", async () => {
  const fetchMock = tokenResponse({
    access_token: "at",
    refresh_token: "rt",
    expires_in: 86400,
    scope: "daily tag"
  })
  vi.stubGlobal("fetch", fetchMock)

  const launch = vi.fn(async (url: string) => {
    const state = new URL(url).searchParams.get("state")

    return `${redirectUri}?code=the-code&state=${state}`
  })

  const tokens = await authorizeWithOura(client, { launch, redirectUri })

  expect(tokens).toMatchObject({ accessToken: "at", refreshToken: "rt", scopes: ["daily", "tag"] })
  expect(new URL(launch.mock.calls[0][0]).searchParams.get("redirect_uri")).toBe(redirectUri)

  const body = Object.fromEntries(
    fetchMock.mock.calls[0][1]?.body as URLSearchParams
  )
  expect(body).toEqual({
    grant_type: "authorization_code",
    code: "the-code",
    code_verifier: expect.any(String),
    redirect_uri: redirectUri,
    client_id: "client",
    client_secret: "secret"
  })
  expect(
    new URL(launch.mock.calls[0][0]).searchParams.get("code_challenge")
  ).toBe(await createCodeChallenge(String(body.code_verifier)))
})

it("treats a closed sign-in window as cancelled", async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)

  await expect(
    authorizeWithOura(client, {
      launch: async () => {
        throw new Error("The user did not approve access.")
      },
      redirectUri
    })
  ).rejects.toMatchObject({ code: "cancelled" })
  expect(fetchMock).not.toHaveBeenCalled()
})

it("rejects a redirect carrying another sign-in's state", async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)

  await expect(
    authorizeWithOura(client, {
      launch: async () => `${redirectUri}?code=c&state=other`,
      redirectUri
    })
  ).rejects.toMatchObject({ code: "state_mismatch" })
  expect(fetchMock).not.toHaveBeenCalled()
})

it("does not treat a saved personal access token as connected", () => {
  expect(
    isOAuthConnection({
      id: "oura",
      accessToken: "pat",
      expiresAt: null,
      scopes: ["daily"],
      source: "user_token",
      tokenType: "bearer",
      updatedAt: "2025-01-01"
    })
  ).toBe(false)
})

it("returns a fresh connection without contacting Oura", async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
  await db.authTokens.put(
    buildOAuthConnection(
      client,
      { accessToken: "at", refreshToken: "rt", expiresAt: "2026-02-01T00:00:00.000Z", scopes: [] },
      null,
      new Date("2026-01-01T00:00:00.000Z")
    )
  )

  const connection = await getFreshConnection(() => new Date("2026-01-15T00:00:00.000Z"))

  expect(connection.accessToken).toBe("at")
  expect(fetchMock).not.toHaveBeenCalled()
})

it("refreshes an expiring token and stores the rotated pair", async () => {
  vi.stubGlobal(
    "fetch",
    tokenResponse({ access_token: "at-2", refresh_token: "rt-2", expires_in: 86400 })
  )
  await db.authTokens.put(
    buildOAuthConnection(
      client,
      { accessToken: "at-1", refreshToken: "rt-1", expiresAt: "2026-01-02T00:00:00.000Z", scopes: ["daily"] },
      null,
      new Date("2026-01-01T00:00:00.000Z")
    )
  )

  const connection = await getFreshConnection(() => new Date("2026-01-03T00:00:00.000Z"))

  expect(connection).toMatchObject({
    accessToken: "at-2",
    refreshToken: "rt-2",
    expiresAt: "2026-01-04T00:00:00.000Z",
    scopes: ["daily"]
  })
  expect(await db.authTokens.get("oura")).toEqual(connection)
})

it("does not resurrect a connection removed during a refresh", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      await db.authTokens.delete("oura")

      return Response.json({ access_token: "at-2", refresh_token: "rt-2", expires_in: 60 })
    })
  )
  await db.authTokens.put(
    buildOAuthConnection(
      client,
      { accessToken: "at-1", refreshToken: "rt-1", expiresAt: "2026-01-01T00:00:00.000Z", scopes: [] },
      null
    )
  )

  await expect(
    getFreshConnection(() => new Date("2026-01-03T00:00:00.000Z"))
  ).rejects.toMatchObject({ code: "not_connected" })
  expect(await db.authTokens.get("oura")).toBeUndefined()
})

it("asks to reconnect when an expired token has no refresh token", async () => {
  vi.stubGlobal("fetch", vi.fn())
  await db.authTokens.put(
    buildOAuthConnection(
      client,
      { accessToken: "at", refreshToken: null, expiresAt: "2026-01-01T00:00:00.000Z", scopes: [] },
      null
    )
  )

  await expect(
    getFreshConnection(() => new Date("2026-01-03T00:00:00.000Z"))
  ).rejects.toMatchObject({ code: "expired" })
})
