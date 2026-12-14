// Derived from homebridge-sharkiq (https://github.com/homebridge-plugins/homebridge-sharkiq),
// Copyright Bubba8291 and contributors, Apache-2.0. Modified for matterbridge-sharkiq:
// split into pure functions, cryptographic PKCE randomness, callback `state`
// verification, and token refresh moved here from the API clients.

import type { Buffer } from 'node:buffer'

import type { Region } from './const.js'
import type { Fetch } from './http.js'
import type { Auth0Tokens, AylaTokens, PkceState } from './tokens.js'

import { createHash, randomBytes } from 'node:crypto'

import { REGIONS } from './const.js'
import { requestJson, SharkHttpError } from './http.js'
import { expiryFromNow } from './tokens.js'

/** Fresh PKCE state. Uses a CSPRNG (upstream used Math.random). */
export function createPkce(random: (size: number) => Buffer = randomBytes): PkceState {
  const state = random(32).toString('base64url')
  const code_verify = random(32).toString('base64url')
  const code_challenge = createHash('sha256').update(code_verify).digest('base64url')
  return { state, code_verify, code_challenge }
}

/** The SharkNinja sign-in URL for a PKCE state. */
export function buildAuthorizeUrl(region: Region, pkce: PkceState): string {
  const oauth = REGIONS[region].auth0
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: oauth.clientId,
    state: pkce.state,
    scope: oauth.scopes,
    redirect_uri: oauth.redirectUri,
    code_challenge: pkce.code_challenge,
    code_challenge_method: 'S256',
    ui_locales: 'en',
  })
  // auth0Client is already base64 and was sent unencoded upstream; keep it so.
  return `${oauth.authUrl}?${params.toString()}&auth0Client=${oauth.auth0Client}`
}

/**
 * Accept what a user pastes after signing in: the full
 * `com.sharkninja.shark://...callback?code=...&state=...` URL, or just the code.
 */
export function parseCallback(input: string): { code: string, state?: string } {
  const trimmed = input.trim()
  if (trimmed === '') {
    throw new Error('Nothing was pasted. Paste the callback URL (or code) from the sign-in page.')
  }
  if (!trimmed.includes('://') && !trimmed.includes('code=')) {
    return { code: trimmed }
  }
  const query = trimmed.includes('?')
    ? trimmed.slice(trimmed.indexOf('?') + 1)
    : trimmed
  const params = new URLSearchParams(query.split('#')[0])
  const code = params.get('code')
  if (!code) {
    const error = params.get('error_description') ?? params.get('error')
    throw new Error(error
      ? `SharkNinja sign-in failed: ${error}`
      : 'No "code" found in the pasted URL. Copy the full URL the sign-in page redirected to.')
  }
  return { code, state: params.get('state') ?? undefined }
}

/**
 * Turn a failed token exchange into something a user can act on.
 *
 * A 403 here almost never means what the bare status suggests. The login code
 * is single-use and short-lived, so it is already spent if the SharkClean app
 * opened the callback (it treats it as an account link, consuming the code and
 * showing a "Linking Error"), and stale if the sign-in happened a while ago
 * (upstream #84, #85).
 */
export function describeTokenExchangeFailure(status: number): string {
  if (status === 403 || status === 401) {
    return `Sign-in failed (HTTP ${status}). This usually means the login code was already used or has expired, not a problem with your account. `
      + 'Generate a fresh login URL, sign in again, and paste the new callback URL straight away. '
      + 'If the SharkClean app opened when you signed in, it consumed the code - use a browser on a device without the app installed.'
  }
  return `Sign-in failed (HTTP ${status}).`
}

interface Auth0TokenResponse {
  id_token: string
  refresh_token?: string
  expires_in?: number
}

interface AylaTokenResponse {
  access_token: string
  refresh_token: string
  expires_in: number
}

/** Trade an Auth0 id_token for an Ayla session. */
async function aylaSignIn(fetchImpl: Fetch, region: Region, idToken: string): Promise<AylaTokens> {
  const { ayla } = REGIONS[region]
  const data: AylaTokenResponse = await requestJson(fetchImpl, `${ayla.loginUrl}/api/v1/token_sign_in`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: ayla.appId, app_secret: ayla.appSecret, token: idToken }),
  }, 'Ayla sign-in')
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expiration: expiryFromNow(data.expires_in),
  }
}

/**
 * Exchange the authorization code from the sign-in callback for Auth0 and
 * Ayla tokens. Never logs token values.
 */
export async function exchangeCode(
  fetchImpl: Fetch,
  region: Region,
  pkce: PkceState,
  callback: { code: string, state?: string },
): Promise<{ auth0: Auth0Tokens, ayla: AylaTokens }> {
  if (callback.state !== undefined && callback.state !== pkce.state) {
    throw new Error('The pasted callback URL belongs to a different sign-in attempt. Generate a fresh login URL and try again.')
  }
  const oauth = REGIONS[region].auth0
  let tokenData: Auth0TokenResponse
  try {
    tokenData = await requestJson(fetchImpl, oauth.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Auth0-Client': oauth.auth0Client },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: oauth.clientId,
        code: callback.code,
        code_verifier: pkce.code_verify,
        redirect_uri: oauth.redirectUri,
      }),
    }, 'Auth0 token exchange')
  } catch (error) {
    if (error instanceof SharkHttpError && error.status !== 0) {
      throw new SharkHttpError(error.status, describeTokenExchangeFailure(error.status))
    }
    throw error
  }
  if (!tokenData?.id_token || !tokenData.refresh_token) {
    throw new Error('Sign-in response did not include the expected tokens.')
  }
  const auth0: Auth0Tokens = {
    id_token: tokenData.id_token,
    refresh_token: tokenData.refresh_token,
    expiration: expiryFromNow(tokenData.expires_in),
  }
  const ayla = await aylaSignIn(fetchImpl, region, auth0.id_token)
  return { auth0, ayla }
}

/** Refresh the Auth0 id_token. Keeps the old refresh token if none is returned. */
export async function refreshAuth0(fetchImpl: Fetch, region: Region, tokens: Auth0Tokens): Promise<Auth0Tokens> {
  const oauth = REGIONS[region].auth0
  const data: Auth0TokenResponse = await requestJson(fetchImpl, oauth.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Auth0-Client': oauth.auth0Client },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: oauth.clientId,
      refresh_token: tokens.refresh_token,
    }),
  }, 'Auth0 token refresh')
  return {
    id_token: data.id_token,
    refresh_token: data.refresh_token ?? tokens.refresh_token,
    expiration: expiryFromNow(data.expires_in),
  }
}

/** Refresh an Ayla session. */
export async function refreshAyla(fetchImpl: Fetch, region: Region, tokens: AylaTokens): Promise<AylaTokens> {
  const { ayla } = REGIONS[region]
  const data: AylaTokenResponse = await requestJson(fetchImpl, `${ayla.loginUrl}/users/refresh_token.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    body: JSON.stringify({
      user: { refresh_token: tokens.refresh_token },
    }),
  }, 'Ayla token refresh')
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? tokens.refresh_token,
    expiration: expiryFromNow(data.expires_in),
  }
}
