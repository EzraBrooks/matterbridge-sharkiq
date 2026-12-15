import type { AylaApi } from './ayla_api.js'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { create_ayla_api, get_devices } from './ayla_api.js'

const log = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
} as any

// A SharkNinja account holds every appliance of the brand, so the device list
// can carry a Ninja grill next to a Shark vacuum (#85)
const WOODFIRE = {
  dsn: 'AC000W033162165',
  key: 1,
  oem_model: 'woodfire',
  product_name: 'Woodfire ',
}
const VACUUM = {
  dsn: 'AC000W012345678',
  key: 2,
  oem_model: 'shark_iq',
  product_name: 'Shark IQ Robot',
}

function apiWithDevices(devices: any[], propertiesByDsn: Record<string, any>): AylaApi {
  const api = create_ayla_api('/tmp/sharkiq-test-auth.json', 'app-id', 'app-secret', log, false)
  // A signed-in session that is nowhere near expiry, so no refresh is attempted
  api._access_token = 'token'
  api._is_authed = true
  api._auth_expiration = new Date(Date.now() + 24 * 3600 * 1000)
  // Stand in for the device list and the per-device property fetch each vacuum does on startup
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = String(input)
    const body = url.endsWith('/apiv1/devices.json')
      ? devices.map(device => ({ device }))
      : propertiesByDsn[Object.keys(propertiesByDsn).find(dsn => url.includes(dsn)) ?? ''] ?? []
    return new Response(JSON.stringify(body), { status: 200 })
  }))
  return api
}

function props(names: string[]): any[] {
  return names.map(name => ({
    property: {
      name,
      value: 1,
      key: 1,
      base_type: 'integer',
    },
  }))
}

describe('aylaApi.get_devices', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('keeps devices that report Operating_Mode', async () => {
    const api = apiWithDevices([VACUUM], {
      [VACUUM.dsn]: props(['Operating_Mode', 'Docked_Status', 'Battery_Capacity']),
    })
    const devices = await get_devices(api)
    expect(devices).toHaveLength(1)
    expect(devices[0]._dsn).toBe(VACUUM.dsn)
  })

  it('drops a non-vacuum appliance such as a Ninja Woodfire grill (#85)', async () => {
    const api = apiWithDevices([WOODFIRE], {
      [WOODFIRE.dsn]: props(['Cook_Mode', 'Probe_Temperature']),
    })
    const devices = await get_devices(api)
    expect(devices).toHaveLength(0)
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('is not a vacuum'))
  })

  it('keeps the vacuum and drops the grill when an account holds both', async () => {
    const api = apiWithDevices([WOODFIRE, VACUUM], {
      [WOODFIRE.dsn]: props(['Cook_Mode']),
      [VACUUM.dsn]: props(['Operating_Mode']),
    })
    const devices = await get_devices(api)
    expect(devices.map(device => device._dsn)).toEqual([VACUUM.dsn])
  })

  it('does not filter when the caller skips the property update', async () => {
    const api = apiWithDevices([WOODFIRE, VACUUM], {})
    const devices = await get_devices(api, false)
    expect(devices).toHaveLength(2)
  })
})
