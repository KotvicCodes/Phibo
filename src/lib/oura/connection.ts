import { db } from "../db"
import type { AuthTokenRow } from "../db/types"
import {
  buildAuthorizeUrl,
  createAuthorizationState,
  createCodeChallenge,
  createCodeVerifier,
  exchangeAuthorizationCode,
  needsRefresh,
  OuraAuthError,
  parseAuthorizationRedirect,
  refreshAccessToken,
  type OuraClientCredentials,
  type OuraTokenSet
} from "./oauth"

export type OuraOAuthConnection = AuthTokenRow & {
  clientId: string
  clientSecret: string
  source: "oauth"
}

export interface OuraAuthFlowDeps {
  launch: (url: string) => Promise<string | undefined>
  redirectUri: string
}

const refreshLockName = "phibo.oura-token-refresh"

export function isOAuthConnection(
  row: AuthTokenRow | null | undefined
): row is OuraOAuthConnection {
  return Boolean(
    row &&
      row.source === "oauth" &&
      row.accessToken &&
      row.clientId &&
      row.clientSecret
  )
}

// The redirect URI Chrome intercepts for this extension. It is what the user
// registers on their Oura application, and it differs per extension id.
export function getOuraRedirectUri() {
  return chrome.identity.getRedirectURL("oura")
}

function chromeAuthFlowDeps(): OuraAuthFlowDeps {
  return {
    launch: (url) =>
      chrome.identity.launchWebAuthFlow({ url, interactive: true }),
    redirectUri: getOuraRedirectUri()
  }
}

// Opens Oura's consent page and trades the returned code for tokens.
export async function authorizeWithOura(
  client: OuraClientCredentials,
  deps: OuraAuthFlowDeps = chromeAuthFlowDeps()
) {
  const state = createAuthorizationState()
  const codeVerifier = createCodeVerifier()
  const url = buildAuthorizeUrl({
    clientId: client.clientId,
    codeChallenge: await createCodeChallenge(codeVerifier),
    redirectUri: deps.redirectUri,
    state
  })
  let redirectUrl: string | undefined

  try {
    redirectUrl = await deps.launch(url)
  } catch {
    // Chrome rejects when the window is closed or the page never redirects
    // back (for example a redirect URI that is not registered on the app).
    throw new OuraAuthError("cancelled")
  }

  if (!redirectUrl) {
    throw new OuraAuthError("cancelled")
  }

  const code = parseAuthorizationRedirect(redirectUrl, state)

  return exchangeAuthorizationCode({
    ...client,
    code,
    codeVerifier,
    redirectUri: deps.redirectUri
  })
}

export function buildOAuthConnection(
  client: OuraClientCredentials,
  tokens: OuraTokenSet,
  previous: AuthTokenRow | null | undefined,
  now = new Date()
): OuraOAuthConnection {
  const timestamp = now.toISOString()

  return {
    id: "oura",
    accessToken: tokens.accessToken,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    expiresAt: tokens.expiresAt,
    lastSyncedAt: previous?.source === "oauth" ? (previous.lastSyncedAt ?? null) : null,
    lastValidatedAt: timestamp,
    refreshToken: tokens.refreshToken,
    scopes: tokens.scopes,
    source: "oauth",
    tokenType: "bearer",
    updatedAt: timestamp
  }
}

// Returns the stored connection with an access token that is not about to
// expire, refreshing and storing a rotated token pair when needed. Tabs share
// one refresh at a time: a refresh token works once, so two tabs refreshing
// together would leave one holding a dead token.
export function getFreshConnection(now = () => new Date()) {
  return withRefreshLock(async () => {
    const row = await db.authTokens.get("oura")

    if (!isOAuthConnection(row)) {
      throw new OuraAuthError("not_connected")
    }

    if (!needsRefresh(row.expiresAt, now())) {
      return row
    }

    if (!row.refreshToken) {
      throw new OuraAuthError("expired")
    }

    const tokens = await refreshAccessToken({
      clientId: row.clientId,
      clientSecret: row.clientSecret,
      refreshToken: row.refreshToken
    }, now())
    const refreshedAt = now().toISOString()
    const updated: OuraOAuthConnection = {
      ...row,
      accessToken: tokens.accessToken,
      expiresAt: tokens.expiresAt,
      refreshToken: tokens.refreshToken,
      scopes: tokens.scopes.length > 0 ? tokens.scopes : row.scopes,
      updatedAt: refreshedAt
    }

    await db.transaction("rw", ["authTokens"], async (tx) => {
      const current = await tx.authTokens.get("oura")

      // Disconnected or reconnected while the request ran: keep whatever is
      // stored now instead of resurrecting the old connection.
      if (
        !isOAuthConnection(current) ||
        current.refreshToken !== row.refreshToken
      ) {
        throw new OuraAuthError("not_connected")
      }

      await tx.authTokens.put(updated)
    })

    return updated
  })
}

async function withRefreshLock<T>(callback: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks

  if (!locks) {
    return callback()
  }

  return locks.request(refreshLockName, callback)
}
