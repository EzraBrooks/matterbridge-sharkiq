// Routing between the Ayla and SharkNinja ("skegox") APIs follows
// homebridge-sharkiq (https://github.com/homebridge-plugins/homebridge-sharkiq),
// Copyright Bubba8291 and contributors, Apache-2.0. Modified for matterbridge-sharkiq.

import type { Region } from './const.js'
import type { Fetch, Log } from './http.js'
import type { SharkProps } from './properties.js'
import type { RoomMap } from './rooms.js'
import type { Auth0Tokens, AylaTokens } from './tokens.js'

import { refreshAuth0, refreshAyla } from './auth.js'
import { aylaGetProperties, aylaListDevices, aylaSetProperty } from './ayla.js'
import { isRateLimited, isUnauthorized } from './http.js'
import { parseMard } from './rooms.js'
import { skegoxDiscover, skegoxGetMard, skegoxGetProperties, skegoxSetProperty } from './skegox.js'
import { expiresWithin, readAuth0Tokens, readAylaTokens, writeAuth0Tokens, writeAylaTokens } from './tokens.js'

/** Everything needed to address one vacuum on whichever API(s) it is on. */
export interface SharkVacuumRef {
  dsn: string
  name: string
  model: string
  /** Listed by the Ayla API. */
  onAyla: boolean
  /** Present when the vacuum is on the newer SharkNinja API. */
  skegox?: { deviceId: string, householdId: string, connected: boolean }
}

export interface SharkClient {
  /** Whether any stored tokens exist (i.e. the user has signed in). */
  hasCredentials: () => Promise<boolean>
  listVacuums: () => Promise<SharkVacuumRef[]>
  /**
   * Current property values. `full` also reads Ayla for a vacuum that is live
   * on the newer API, for metadata (room list, serial, firmware) that only
   * Ayla may report.
   */
  getProperties: (vacuum: SharkVacuumRef, options?: { full?: boolean }) => Promise<SharkProps>
  /**
   * The current map's rooms with their app names, from the MARD file.
   * Undefined when the vacuum is not on the SharkNinja API or has no MARD.
   */
  getRoomMap: (vacuum: SharkVacuumRef) => Promise<RoomMap | undefined>
  /** Write one property. Rejects if every route fails. */
  setProperty: (vacuum: SharkVacuumRef, name: string, value: unknown) => Promise<void>
}

export interface SharkClientOptions {
  region: Region
  storageDir: string
  log: Log
  fetch?: Fetch
}

export class NotSignedInError extends Error {
  constructor() {
    super('Not signed in to SharkNinja.')
    this.name = 'NotSignedInError'
  }
}

/** Run `fn` once at a time; concurrent callers share the in-flight run. */
function singleFlight(fn: () => Promise<void>): () => Promise<void> {
  let inFlight: Promise<void> | undefined
  return () => (inFlight ??= fn().finally(() => {
    inFlight = undefined
  }))
}

/** Refresh Ayla this long before expiry. */
const AYLA_REFRESH_MARGIN_S = 600
/** Refresh Auth0 this long before expiry. */
const AUTH0_REFRESH_MARGIN_S = 120

export function createSharkClient({ region, storageDir, log, fetch: fetchImpl = fetch }: SharkClientOptions): SharkClient {
  let ayla: AylaTokens | undefined
  let auth0: Auth0Tokens | undefined
  let loaded = false

  async function load(): Promise<void> {
    if (!loaded) {
      [ayla, auth0] = await Promise.all([
        readAylaTokens(storageDir),
        readAuth0Tokens(storageDir),
      ])
      loaded = true
    }
  }

  const refreshAylaTokens = singleFlight(async () => {
    ayla = await refreshAyla(fetchImpl, region, ayla!)
    await writeAylaTokens(storageDir, ayla)
    log.debug('Refreshed the Ayla session.')
  })

  const refreshAuth0Tokens = singleFlight(async () => {
    auth0 = await refreshAuth0(fetchImpl, region, auth0!)
    await writeAuth0Tokens(storageDir, auth0)
    log.debug('Refreshed the SharkNinja sign-in token.')
  })

  /** Call with a valid token, refreshing proactively and once on a 401. */
  async function withToken<T>(
    get: () => string | undefined,
    expiring: () => boolean,
    refresh: () => Promise<void>,
    fn: (token: string) => Promise<T>,
  ): Promise<T> {
    await load()
    if (get() === undefined) {
      throw new NotSignedInError()
    }
    if (expiring()) {
      await refresh()
    }
    try {
      return await fn(get()!)
    } catch (error) {
      if (!isUnauthorized(error)) {
        throw error
      }
      await refresh()
      return fn(get()!)
    }
  }

  const withAyla = <T>(fn: (token: string) => Promise<T>) => withToken(
    () => ayla?.access_token,
    () => expiresWithin(ayla!, AYLA_REFRESH_MARGIN_S),
    refreshAylaTokens,
    fn,
  )

  const withAuth0 = <T>(fn: (token: string) => Promise<T>) => withToken(
    () => auth0?.id_token,
    () => expiresWithin(auth0!, AUTH0_REFRESH_MARGIN_S),
    refreshAuth0Tokens,
    fn,
  )

  function regionHint(error: unknown): void {
    if (isUnauthorized(error) && region === 'us') {
      log.warn('If your SharkNinja account is in the UK or Europe, enable the "europe" option - the regions use separate servers.')
    }
  }

  return {
    async hasCredentials() {
      await load()
      return ayla !== undefined || auth0 !== undefined
    },

    async listVacuums() {
      await load()
      const errors: unknown[] = []
      const [aylaDevices, skegox] = await Promise.all([
        ayla
          ? withAyla(token => aylaListDevices(fetchImpl, region, token)).catch((error) => {
              errors.push(error)
              regionHint(error)
              log.warn(`Could not list devices on the Ayla API: ${error}`)
              return undefined
            })
          : undefined,
        auth0
          ? withAuth0(token => skegoxDiscover(fetchImpl, region, token)).catch((error) => {
              errors.push(error)
              log.warn(`Could not list devices on the SharkNinja API: ${error}`)
              return undefined
            })
          : undefined,
      ])
      if (aylaDevices === undefined && skegox === undefined) {
        throw errors[0] ?? new NotSignedInError()
      }
      if (skegox?.skipped.length) {
        log.debug(`SharkNinja API devices without an Ayla DSN (ignored): ${skegox.skipped.join(', ')}`)
      }

      const byDsn = new Map<string, SharkVacuumRef>()
      for (const device of aylaDevices ?? []) {
        const dsn = device.dsn.trim().toUpperCase()
        byDsn.set(dsn, {
          dsn,
          name: device.product_name || dsn,
          model: device.oem_model ?? '',
          onAyla: true,
        })
      }
      for (const device of skegox?.devices ?? []) {
        const existing = byDsn.get(device.dsn)
        byDsn.set(device.dsn, {
          dsn: device.dsn,
          name: existing?.name ?? device.name,
          model: existing?.model || device.model,
          onAyla: existing?.onAyla ?? false,
          skegox: { deviceId: device.deviceId, householdId: device.householdId, connected: device.connected },
        })
      }
      return [
        ...byDsn.values(),
      ]
    },

    async getProperties(vacuum, { full = false } = {}) {
      if (vacuum.skegox) {
        try {
          const live = await withAuth0(token => skegoxGetProperties(fetchImpl, region, token, vacuum.skegox!))
          if (!full || !vacuum.onAyla) {
            return live
          }
          const base = await withAyla(token => aylaGetProperties(fetchImpl, region, token, vacuum.dsn)).catch((error) => {
            log.debug(`Ayla metadata read for ${vacuum.dsn} failed: ${error}`)
            return {}
          })
          return {
            ...base,
            ...live,
          }
        } catch (error) {
          if (!vacuum.onAyla || isRateLimited(error)) {
            throw error
          }
          log.debug(`SharkNinja API read for ${vacuum.dsn} failed (${error}); falling back to Ayla.`)
        }
      }
      return withAyla(token => aylaGetProperties(fetchImpl, region, token, vacuum.dsn))
    },

    async getRoomMap(vacuum) {
      if (!vacuum.skegox) {
        return undefined
      }
      return parseMard(await withAuth0(token => skegoxGetMard(fetchImpl, region, token, vacuum.skegox!)))
    },

    async setProperty(vacuum, name, value) {
      if (vacuum.skegox) {
        try {
          await withAuth0(token => skegoxSetProperty(fetchImpl, region, token, vacuum.skegox!, name, value))
          log.debug(`Set ${name}=${JSON.stringify(value)} on ${vacuum.dsn} via the SharkNinja API.`)
          return
        } catch (error) {
          if (!vacuum.onAyla) {
            throw error
          }
          log.debug(`SharkNinja API write of ${name} on ${vacuum.dsn} failed (${error}); falling back to Ayla.`)
        }
      }
      await withAyla(token => aylaSetProperty(fetchImpl, region, token, vacuum.dsn, name, value))
      log.debug(`Set ${name}=${JSON.stringify(value)} on ${vacuum.dsn} via the Ayla API.`)
    },
  }
}
