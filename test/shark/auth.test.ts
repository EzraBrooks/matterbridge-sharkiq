import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { buildAuthorizeUrl, createPkce, describeTokenExchangeFailure, exchangeCode, parseCallback } from '../../src/shark/auth.js'
import { REGIONS } from '../../src/shark/const.js'
import { routeFetch } from '../helpers.js'

describe('createPkce', () => {
  it('derives the S256 challenge from the verifier', () => {
    const pkce = createPkce()
    expect(pkce.code_challenge).toBe(createHash('sha256').update(pkce.code_verify).digest('base64url'))
    expect(pkce.code_verify).toMatch(/^[\w-]{43}$/)
  })

  it('uses the injected random source', () => {
    const pkce = createPkce(size => Buffer.alloc(size, 1))
    expect(pkce.state).toBe(Buffer.alloc(32, 1).toString('base64url'))
  })
})

describe('buildAuthorizeUrl', () => {
  it('carries the PKCE challenge, state and the region redirect uri', () => {
    const pkce = createPkce()
    const url = new URL(buildAuthorizeUrl('eu', pkce))
    expect(url.origin + url.pathname).toBe(REGIONS.eu.auth0.authUrl)
    expect(url.searchParams.get('state')).toBe(pkce.state)
    expect(url.searchParams.get('code_challenge')).toBe(pkce.code_challenge)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('redirect_uri')).toBe(REGIONS.eu.auth0.redirectUri)
    expect(url.searchParams.get('client_id')).toBe(REGIONS.eu.auth0.clientId)
  })
})

describe('parseCallback', () => {
  it('reads code and state from the full callback URL', () => {
    expect(parseCallback('com.sharkninja.shark://login.sharkninja.com/ios/com.sharkninja.shark/callback?code=abc123&state=xyz'))
      .toEqual({ code: 'abc123', state: 'xyz' })
  })

  it('accepts a bare code', () => {
    expect(parseCallback('  abc123 \n')).toEqual({ code: 'abc123' })
  })

  it('surfaces an error returned by the sign-in page', () => {
    expect(() => parseCallback('com.sharkninja.shark://x/callback?error=access_denied&error_description=User%20cancelled'))
      .toThrow('User cancelled')
  })

  it('rejects empty input', () => {
    expect(() => parseCallback('   ')).toThrow()
  })
})

describe('describeTokenExchangeFailure', () => {
  it('explains that a 401/403 means a spent or stale code', () => {
    for (const status of [401, 403]) {
      expect(describeTokenExchangeFailure(status)).toMatch(/already used or has expired/)
    }
  })

  it('leaves other statuses plain', () => {
    expect(describeTokenExchangeFailure(500)).toBe('Sign-in failed (HTTP 500).')
  })
})

describe('exchangeCode', () => {
  const pkce = { state: 's1', code_verify: 'v1', code_challenge: 'c1' }

  it('rejects a callback from a different sign-in attempt before any request', async () => {
    const { fetch, calls } = routeFetch([])
    await expect(exchangeCode(fetch, 'us', pkce, { code: 'c', state: 'other' })).rejects.toThrow(/different sign-in attempt/)
    expect(calls).toHaveLength(0)
  })

  it('exchanges the code for Auth0 tokens, then signs in to Ayla with the id_token', async () => {
    const { fetch, calls } = routeFetch([
      {
        method: 'POST',
        match: '/oauth/token',
        respond: () => ({
          body: { id_token: 'id-1', refresh_token: 'r-1', expires_in: 3600 },
        }),
      },
      {
        method: 'POST',
        match: '/api/v1/token_sign_in',
        respond: () => ({
          body: { access_token: 'a-1', refresh_token: 'ar-1', expires_in: 86400 },
        }),
      },
    ])
    const tokens = await exchangeCode(fetch, 'us', pkce, { code: 'the-code', state: 's1' })
    expect(tokens.auth0).toMatchObject({ id_token: 'id-1', refresh_token: 'r-1' })
    expect(tokens.ayla).toMatchObject({ access_token: 'a-1', refresh_token: 'ar-1' })
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ code: 'the-code', code_verifier: 'v1', grant_type: 'authorization_code' })
    expect(JSON.parse(String(calls[1].init.body))).toMatchObject({ token: 'id-1', app_id: REGIONS.us.ayla.appId })
  })

  it('turns a 403 into actionable advice', async () => {
    const { fetch } = routeFetch([
      {
        method: 'POST',
        match: '/oauth/token',
        respond: () => ({ status: 403 }),
      },
    ])
    await expect(exchangeCode(fetch, 'us', pkce, { code: 'c' })).rejects.toThrow(/already used or has expired/)
  })
})
