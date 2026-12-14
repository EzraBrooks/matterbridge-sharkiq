// Derived from homebridge-sharkiq (https://github.com/homebridge-plugins/homebridge-sharkiq),
// Copyright Bubba8291 and contributors, Apache-2.0. Modified for matterbridge-sharkiq:
// token files live in a caller-supplied directory and are written owner-only.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { TOKEN_FILES } from './const.js'

/** Ayla session tokens. `expiration` is an ISO date string. */
export interface AylaTokens {
  access_token: string
  refresh_token: string
  expiration: string
}

/** Auth0 tokens; the newer (skegox) API is authenticated with the id_token. */
export interface Auth0Tokens {
  id_token: string
  refresh_token: string
  expiration: string
}

/** PKCE state for an in-progress browser sign-in. */
export interface PkceState {
  state: string
  code_verify: string
  code_challenge: string
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch {
    return undefined
  }
}

async function writeJson(path: string, data: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
}

export const readAylaTokens = (dir: string) => readJson<AylaTokens>(join(dir, TOKEN_FILES.ayla))
export const readAuth0Tokens = (dir: string) => readJson<Auth0Tokens>(join(dir, TOKEN_FILES.auth0))
export const readPkce = (dir: string) => readJson<PkceState>(join(dir, TOKEN_FILES.pkce))

export async function writeAylaTokens(dir: string, tokens: AylaTokens): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeJson(join(dir, TOKEN_FILES.ayla), tokens)
}

export async function writeAuth0Tokens(dir: string, tokens: Auth0Tokens): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeJson(join(dir, TOKEN_FILES.auth0), tokens)
}

export async function writePkce(dir: string, pkce: PkceState): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeJson(join(dir, TOKEN_FILES.pkce), pkce)
}

export async function clearPkce(dir: string): Promise<void> {
  await rm(join(dir, TOKEN_FILES.pkce), { force: true })
}

/** Delete every stored token, forcing a fresh sign-in. */
export async function clearAllTokens(dir: string): Promise<void> {
  await Promise.all(Object.values(TOKEN_FILES).map(name => rm(join(dir, name), { force: true })))
}

/** Whether a token expires within `seconds` of `now` (or has no valid expiry). */
export function expiresWithin(tokens: { expiration: string }, seconds: number, now = Date.now()): boolean {
  const expiry = new Date(tokens.expiration).getTime()
  return !Number.isFinite(expiry) || expiry - now < seconds * 1000
}

export function expiryFromNow(expiresInSeconds: number | undefined, now = Date.now(), fallbackSeconds = 3600): string {
  const seconds = typeof expiresInSeconds === 'number' && Number.isFinite(expiresInSeconds)
    ? expiresInSeconds
    : fallbackSeconds
  return new Date(now + seconds * 1000).toISOString()
}
