// Modified for matterbridge-sharkiq: token files are written owner-only and
// the PKCE state and verifier come from a cryptographic RNG.

import type { Auth0Data, AuthData, OAuthData } from './type.js'

import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'

import { global_vars } from './sharkiq-js/const.js'

export async function getAuthData(authFilePath: string): Promise<AuthData> {
  try {
    const data = await fs.readFile(authFilePath, 'utf8')
    const authData = JSON.parse(data)
    return authData
  } catch (error) {
    return Promise.reject(new Error(`Error reading OAuth data: ${error}`))
  }
}

export async function setAuthData(authFilePath: string, data: AuthData): Promise<void> {
  try {
    await fs.writeFile(authFilePath, JSON.stringify(data, null, 4), { encoding: 'utf8', mode: 0o600 })
  } catch (error) {
    return Promise.reject(new Error(`Error writing auth data: ${error}`))
  }
}

export async function getOAuthData(oAuthFilePath: string): Promise<OAuthData> {
  try {
    const data = await fs.readFile(oAuthFilePath, 'utf8')
    const oAuthData = JSON.parse(data)
    return oAuthData
  } catch (error) {
    return Promise.reject(new Error(`Error reading OAuth data: ${error}`))
  }
}

async function setOAuthData(oAuthFilePath: string, data: OAuthData): Promise<void> {
  try {
    await fs.writeFile(oAuthFilePath, JSON.stringify(data, null, 4), { encoding: 'utf8', mode: 0o600 })
  } catch (error) {
    return Promise.reject(new Error(`Error writing OAuth data: ${error}`))
  }
}

export async function getAuth0Data(auth0FilePath: string): Promise<Auth0Data> {
  try {
    const data = await fs.readFile(auth0FilePath, 'utf8')
    return JSON.parse(data)
  } catch (error) {
    return Promise.reject(new Error(`Error reading Auth0 data: ${error}`))
  }
}

export async function setAuth0Data(auth0FilePath: string, data: Auth0Data): Promise<void> {
  try {
    await fs.writeFile(auth0FilePath, JSON.stringify(data, null, 4), { encoding: 'utf8', mode: 0o600 })
  } catch (error) {
    return Promise.reject(new Error(`Error writing Auth0 data: ${error}`))
  }
}

export async function removeFile(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath)
  } catch (error) {
    return Promise.reject(new Error(`Error removing file: ${error}`))
  }
}

export async function generateURL(oauth_file_path: string, europe = false): Promise<string> {
  const state = generateRandomString(43)
  const code_verify = generateRandomString(43)
  const code_challenge = crypto.createHash('sha256').update(code_verify).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

  const oAuthData = {
    state,
    code_verify,
    code_challenge,
  }

  try {
    await setOAuthData(oauth_file_path, oAuthData)

    const oauthConfig = europe ? global_vars.EU_OAUTH : global_vars.OAUTH
    const url = `${oauthConfig.AUTH_URL
    }?response_type=code`
    + `&client_id=${encodeURIComponent(oauthConfig.CLIENT_ID)
    }&state=${encodeURIComponent(oAuthData.state)
    }&scope=${encodeURIComponent(oauthConfig.SCOPES)
    }&redirect_uri=${encodeURIComponent(oauthConfig.REDIRECT_URI)
    }&code_challenge=${encodeURIComponent(oAuthData.code_challenge)
    }&code_challenge_method=S256`
    + '&ui_locales=en'
    + `&auth0Client=${oauthConfig.AUTH0_CLIENT}`

    return url
  } catch (error) {
    return Promise.reject(new Error(`Error generating Shark login URL: ${error}`))
  }
}

function generateRandomString(length: number): string {
  const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let result = ''
  for (let i = 0; i < length; i++) {
    const randomIndex = crypto.randomInt(characters.length)
    result += characters.charAt(randomIndex)
  }
  return result
}
