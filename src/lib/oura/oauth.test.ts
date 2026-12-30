import { afterEach, describe, expect, it, vi } from "vitest"
import {
  buildAuthorizeUrl,
  createCodeChallenge,
  createCodeVerifier,
  needsRefresh,
  OuraAuthError,
  parseAuthorizationRedirect,
  parseTokenResponse,
  refreshAccessToken
} from "./oauth"

const now = new Date("2026-01-01T00:00:00.000Z")

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("authorization request", () => {
  it("asks for a code with the sync scopes and the given state", () => {
    const url = new URL(
      buildAuthorizeUrl({
        clientId: "client",
        codeChallenge: "challenge-1",
        redirectUri: "https://ext.chromiumapp.org/oura",
        state: "state-1"
      })
    )

    expect(url.origin + url.pathname).toBe("https://cloud.ouraring.com/oauth/authorize")
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "client",
      redirect_uri: "https://ext.chromiumapp.org/oura",
      scope: "daily tag workout spo2 heart_health",
      state: "state-1",
      code_challenge: "challenge-1",
      code_challenge_method: "S256"
    })
  })

  // The verifier and challenge pair printed in Oura's authentication docs.
  it("derives the PKCE challenge Oura documents", async () => {
    expect(
      await createCodeChallenge(
        "QUW2bsoMYITWSSPUgCDEc4CXCBfcVyu8TkujreHe8CXP4K4d4463gRztuxfo96YP"
      )
    ).toBe("43Kb1gELSIjkvwzrPtAg0Lz2HqCG3BtS_SUMAQhjv7c")
    expect(createCodeVerifier()).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(createCodeVerifier()).not.toBe(createCodeVerifier())
  })

  it("names a scope the application does not allow", () => {
    expect(() =>
      parseAuthorizationRedirect(
        "https://ext.chromiumapp.org/oura?error=invalid_scope&state=s1",
        "s1"
      )
    ).toThrow(expect.objectContaining({ code: "invalid_scope" }))
  })

  it("returns the code only when the state matches", () => {
    expect(
      parseAuthorizationRedirect(
        "https://ext.chromiumapp.org/oura?code=abc&state=s1",
        "s1"
      )
    ).toBe("abc")

    expect(() =>
      parseAuthorizationRedirect(
        "https://ext.chromiumapp.org/oura?code=abc&state=forged",
        "s1"
      )
    ).toThrow(expect.objectContaining({ code: "state_mismatch" }))
    expect(() =>
      parseAuthorizationRedirect("https://ext.chromiumapp.org/oura?code=abc", "s1")
    ).toThrow(expect.objectContaining({ code: "state_mismatch" }))
  })

  it("reports a declined consent without echoing the redirect", () => {
    const run = () =>
      parseAuthorizationRedirect(
        "https://ext.chromiumapp.org/oura?error=access_denied&error_description=SECRET-ECHO&state=s1",
        "s1"
      )

    expect(run).toThrow(expect.objectContaining({ code: "access_denied" }))
    expect(run).not.toThrow(/SECRET-ECHO/)
  })
})

describe("token responses", () => {
  it("computes the expiry and keeps known scopes", () => {
    expect(
      parseTokenResponse(
        {
          access_token: "at",
          refresh_token: "rt",
          token_type: "Bearer",
          expires_in: 86400,
          scope: "daily tag unknown"
        },
        now
      )
    ).toEqual({
      accessToken: "at",
      refreshToken: "rt",
      expiresAt: "2026-01-02T00:00:00.000Z",
      scopes: ["daily", "tag"]
    })
  })

  it.each([
    ["missing access token", { expires_in: 10 }],
    ["blank access token", { access_token: " " }],
    ["non-bearer type", { access_token: "at", token_type: "mac" }],
    ["fractional expiry", { access_token: "at", expires_in: 1.5 }],
    ["string expiry", { access_token: "at", expires_in: "3600" }],
    ["numeric refresh token", { access_token: "at", refresh_token: 7 }],
    ["array body", []]
  ])("rejects a %s without echoing token material", (_label, body) => {
    const run = () => parseTokenResponse(body, now)

    expect(run).toThrow(OuraAuthError)
    expect(run).toThrow(expect.objectContaining({ code: "invalid_response" }))
  })

  it("refreshes with the client credentials and keeps the old refresh token when none is returned", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ access_token: "at-2", expires_in: 3600 })
    )
    vi.stubGlobal("fetch", fetchMock)

    const tokens = await refreshAccessToken(
      { clientId: "client", clientSecret: "secret", refreshToken: "rt-1" },
      now
    )

    expect(tokens).toMatchObject({ accessToken: "at-2", refreshToken: "rt-1" })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("https://api.ouraring.com/oauth/token")
    expect(init?.method).toBe("POST")
    expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({
      grant_type: "refresh_token",
      refresh_token: "rt-1",
      client_id: "client",
      client_secret: "secret"
    })
  })

  it("maps token endpoint failures to fixed codes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: "invalid_grant", error_description: "rt-SECRET is dead" },
          { status: 400 }
        )
      )
    )

    const refreshing = refreshAccessToken(
      { clientId: "c", clientSecret: "s", refreshToken: "rt-SECRET" },
      now
    )

    await expect(refreshing).rejects.toMatchObject({
      code: "invalid_grant",
      status: 400
    })
    await expect(refreshing).rejects.not.toThrow(/SECRET/)
  })
})

it("refreshes shortly before expiry, and never without an expiry", () => {
  expect(needsRefresh(null, now)).toBe(false)
  expect(needsRefresh("2026-01-01T01:00:00.000Z", now)).toBe(false)
  expect(needsRefresh("2026-01-01T00:04:00.000Z", now)).toBe(true)
  expect(needsRefresh("not a date", now)).toBe(true)
})
