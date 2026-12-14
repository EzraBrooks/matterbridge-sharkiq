import type { Log } from '../src/shark/http.js'

import { Buffer } from 'node:buffer'

import { vi } from 'vitest'

export function fakeLog() {
  return {
    debug: vi.fn<Log['debug']>(),
    info: vi.fn<Log['info']>(),
    warn: vi.fn<Log['warn']>(),
    error: vi.fn<Log['error']>(),
  }
}

export function fakeJwt(sub: string): string {
  return `header.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.signature`
}

export interface Route {
  method?: string
  match: string | RegExp
  respond: (url: string, init: RequestInit) => { status?: number, body?: unknown }
}

/** A fetch stub that answers by URL; unmatched requests fail the test. */
export function routeFetch(routes: Route[]) {
  const calls: Array<{ url: string, init: RequestInit }> = []
  const fn = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input)
    calls.push({ url, init })
    const route = routes.find(r => (r.method ?? 'GET') === (init.method ?? 'GET')
      && (typeof r.match === 'string'
        ? url.includes(r.match)
        : r.match.test(url)))
    if (!route) {
      throw new Error(`unexpected request ${init.method ?? 'GET'} ${url}`)
    }
    const { status = 200, body } = route.respond(url, init)
    const text = body === undefined
      ? ''
      : typeof body === 'string'
        ? body
        : JSON.stringify(body)
    return new Response(text, { status })
  })
  return { fetch: fn as unknown as typeof fetch, calls }
}
