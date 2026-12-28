import type { OuraScope } from "../db/types"

// Oura's OAuth2 endpoints. Personal access tokens stopped working in
// December 2025, so API access goes through the Authorization Code flow
// with the user's own registered Oura application (a confidential client:
// the token endpoint needs the client id and secret).
export const OURA_AUTHORIZE_URL = "https://cloud.ouraring.com/oauth/authorize"
export const OURA_TOKEN_URL = "https://api.ouraring.com/oauth/token"
export const OURA_APPLICATIONS_URL =
  "https://cloud.ouraring.com/oauth/applications"

// Every scope a sync reads. Oura lets the user untick any of them on the
// consent page; collections behind a declined scope are skipped.
export const OURA_SYNC_SCOPES: OuraScope[] = [
  "daily",
  "tag",
  "workout",
  "spo2",
  "heart_health"
]

const knownScopes = new Set<OuraScope>([
  "daily",
  "email",
  "heart_health",
  "heartrate",
  "personal",
  "session",
  "spo2",
  "tag",
  "workout"
])

// Refresh a little before the recorded expiry so a sync that starts just
// before it does not fail halfway through.
const refreshMarginMs = 5 * 60_000
const maxExpiresInSeconds = 2_147_483_647

export type OuraAuthErrorCode =
  | "access_denied"
  | "authorization_failed"
  | "cancelled"
  | "expired"
  | "invalid_client"
  | "invalid_grant"
  | "invalid_response"
  | "invalid_scope"
  | "network"
  | "not_connected"
  | "state_mismatch"
  | "token_request_failed"

// Messages carry only the fixed code and HTTP status. Redirect URLs, token
// responses, and Oura's error descriptions can hold codes and tokens, so
// none of their text is ever copied into an error.
export class OuraAuthError extends Error {
  code: OuraAuthErrorCode
  status?: number

  constructor(code: OuraAuthErrorCode, status?: number) {
    super(
      `Oura authorization failed (${code}${status === undefined ? "" : `, HTTP ${status}`}).`
    )
    this.name = "OuraAuthError"
    this.code = code
    this.status = status
  }
}

export interface OuraClientCredentials {
  clientId: string
  clientSecret: string
}

export interface OuraTokenSet {
  accessToken: string
  expiresAt: string | null
  refreshToken: string | null
  scopes: OuraScope[]
}

export function buildAuthorizeUrl(input: {
  clientId: string
  codeChallenge: string
  redirectUri: string
  scopes?: OuraScope[]
  state: string
}) {
  const url = new URL(OURA_AUTHORIZE_URL)

  url.searchParams.set("response_type", "code")
  url.searchParams.set("client_id", input.clientId)
  url.searchParams.set("redirect_uri", input.redirectUri)
  url.searchParams.set("scope", (input.scopes ?? OURA_SYNC_SCOPES).join(" "))
  url.searchParams.set("state", input.state)
  url.searchParams.set("code_challenge", input.codeChallenge)
  url.searchParams.set("code_challenge_method", "S256")

  return url.toString()
}

export function createAuthorizationState() {
  const bytes = new Uint8Array(32)

  crypto.getRandomValues(bytes)

  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

// PKCE (RFC 7636): only the sign-in that made the verifier can trade the
// returned code for tokens.
export function createCodeVerifier() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
}

export async function createCodeChallenge(verifier: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  )

  return toBase64Url(new Uint8Array(digest))
}

function toBase64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")
}

// Reads the authorization code from the URL Oura redirected back to.
export function parseAuthorizationRedirect(
  redirectUrl: string,
  expectedState: string
) {
  let url: URL

  try {
    url = new URL(redirectUrl)
  } catch {
    throw new OuraAuthError("invalid_response")
  }

  const params = url.searchParams
  const error = params.get("error")

  if (error) {
    throw new OuraAuthError(
      error === "access_denied" || error === "invalid_scope"
        ? error
        : "authorization_failed"
    )
  }

  if (!expectedState || params.get("state") !== expectedState) {
    throw new OuraAuthError("state_mismatch")
  }

  const code = params.get("code")

  if (!code) {
    throw new OuraAuthError("invalid_response")
  }

  return code
}

export function exchangeAuthorizationCode(
  input: OuraClientCredentials & {
    code: string
    codeVerifier: string
    redirectUri: string
  },
  now = new Date()
) {
  return requestToken(
    {
      grant_type: "authorization_code",
      code: input.code,
      code_verifier: input.codeVerifier,
      redirect_uri: input.redirectUri,
      client_id: input.clientId,
      client_secret: input.clientSecret
    },
    now
  )
}

// Oura rotates refresh tokens: the one sent here stops working as soon as
// the request succeeds, so the caller must store the returned one.
export async function refreshAccessToken(
  input: OuraClientCredentials & { refreshToken: string },
  now = new Date()
) {
  const tokens = await requestToken(
    {
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
      client_id: input.clientId,
      client_secret: input.clientSecret
    },
    now
  )

  return {
    ...tokens,
    refreshToken: tokens.refreshToken ?? input.refreshToken
  }
}

export function needsRefresh(expiresAt: string | null, now = new Date()) {
  if (!expiresAt) {
    return false
  }

  const expiresAtMs = Date.parse(expiresAt)

  return !Number.isFinite(expiresAtMs) || expiresAtMs - now.getTime() < refreshMarginMs
}

export function parseTokenResponse(body: unknown, now = new Date()): OuraTokenSet {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new OuraAuthError("invalid_response")
  }

  const record = body as Record<string, unknown>
  const accessToken = record.access_token
  const refreshToken = record.refresh_token
  const tokenType = record.token_type
  const expiresIn = record.expires_in

  if (typeof accessToken !== "string" || accessToken.trim() === "") {
    throw new OuraAuthError("invalid_response")
  }

  if (
    tokenType !== undefined &&
    (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer")
  ) {
    throw new OuraAuthError("invalid_response")
  }

  if (
    refreshToken !== undefined &&
    refreshToken !== null &&
    (typeof refreshToken !== "string" || refreshToken.trim() === "")
  ) {
    throw new OuraAuthError("invalid_response")
  }

  if (
    expiresIn !== undefined &&
    expiresIn !== null &&
    (typeof expiresIn !== "number" ||
      !Number.isInteger(expiresIn) ||
      expiresIn < 1 ||
      expiresIn > maxExpiresInSeconds)
  ) {
    throw new OuraAuthError("invalid_response")
  }

  return {
    accessToken,
    expiresAt:
      typeof expiresIn === "number"
        ? new Date(now.getTime() + expiresIn * 1000).toISOString()
        : null,
    refreshToken: typeof refreshToken === "string" ? refreshToken : null,
    scopes: parseScopes(record.scope)
  }
}

function parseScopes(value: unknown) {
  if (typeof value !== "string") {
    return []
  }

  return Array.from(
    new Set(
      value
        .split(/[\s,]+/)
        .filter((scope): scope is OuraScope => knownScopes.has(scope as OuraScope))
    )
  )
}

async function requestToken(params: Record<string, string>, now: Date) {
  let response: Response

  try {
    response = await fetch(OURA_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params)
    })
  } catch {
    throw new OuraAuthError("network")
  }

  if (!response.ok) {
    throw new OuraAuthError(
      await readTokenErrorCode(response),
      response.status
    )
  }

  let body: unknown

  try {
    body = await response.json()
  } catch {
    throw new OuraAuthError("invalid_response", response.status)
  }

  return parseTokenResponse(body, now)
}

async function readTokenErrorCode(
  response: Response
): Promise<OuraAuthErrorCode> {
  let error: unknown

  try {
    error = ((await response.json()) as { error?: unknown }).error
  } catch {
    error = undefined
  }

  if (error === "invalid_client" || response.status === 401) {
    return "invalid_client"
  }

  if (error === "invalid_grant") {
    return "invalid_grant"
  }

  return "token_request_failed"
}
