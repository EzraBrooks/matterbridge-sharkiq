/** Minimal logger interface; matterbridge's AnsiLogger satisfies it. */
export interface Log {
  debug: (message: string, ...args: unknown[]) => void
  info: (message: string, ...args: unknown[]) => void
  warn: (message: string, ...args: unknown[]) => void
  error: (message: string, ...args: unknown[]) => void
}

export type Fetch = typeof fetch

/** A failed Shark cloud request. `status` is 0 for network failures. */
export class SharkHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'SharkHttpError'
  }
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof SharkHttpError && error.status === 401
}

export function isRateLimited(error: unknown): boolean {
  return error instanceof SharkHttpError && error.status === 429
}

/**
 * Perform a request and parse the JSON body. Throws {@link SharkHttpError} on
 * a non-2xx status or a network failure. An empty body resolves to null.
 */
export async function requestJson(fetchImpl: Fetch, url: string, init: RequestInit, what: string): Promise<any> {
  let response: Response
  try {
    response = await fetchImpl(url, init)
  } catch (error) {
    throw new SharkHttpError(0, `${what}: network error: ${error instanceof Error
      ? error.message
      : String(error)}`)
  }
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    throw new SharkHttpError(response.status, `${what}: HTTP ${response.status}${text
      ? ` ${truncate(text)}`
      : ''}`)
  }
  if (text.trim() === '') {
    return null
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new SharkHttpError(response.status, `${what}: response was not JSON: ${truncate(text)}`)
  }
}

function truncate(text: string, max = 300): string {
  return text.length > max
    ? `${text.slice(0, max)}…`
    : text
}
