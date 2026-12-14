// Derived from homebridge-sharkiq (https://github.com/homebridge-plugins/homebridge-sharkiq),
// Copyright Bubba8291 and contributors, Apache-2.0. Modified for matterbridge-sharkiq:
// rewritten as stateless request functions; auth and retry live in client.ts.
//
// Client for the newer SharkNinja device API used by the current SharkClean
// app. Newer vacuums only act on commands sent through this API - the Ayla API
// accepts the same commands but the vacuum ignores them (upstream #68).
// Protocol details are from the MIT-licensed shark2mqtt project
// (github.com/CamSoper/shark2mqtt).

import type { Region } from './const.js'
import type { Fetch } from './http.js'

import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'

import { REGIONS } from './const.js'
import { requestJson } from './http.js'

/** One vacuum as the newer SharkNinja API describes it. */
export interface SkegoxDevice {
  /** The Ayla DSN, read from the battery serial number. */
  dsn: string
  deviceId: string
  householdId: string
  name: string
  model: string
  /** Whether the device is currently live on this API. */
  connected: boolean
}

/**
 * Request headers. The signature header must be present but the server does
 * not validate its value, so random bytes are sufficient.
 */
export function skegoxHeaders(region: Region, idToken: string, now = new Date()): Record<string, string> {
  const date = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  return {
    'Authorization': `Bearer ${idToken}`,
    'content-type': 'application/json',
    'x-api-key': REGIONS[region].skegox.apiKey,
    'x-iotn-request-signature': `SN-HMAC-SHA256 Credential=x/${date}/*/end-user-api/sn_request, `
      + 'SignedHeaders=host;x-sn-date;x-sn-nonce, '
      + `Signature=${randomBytes(32).toString('hex')}`,
    'x-iotn-caller': 'ENDUSER_MOBILEAPP',
    'x-sn-nonce': randomBytes(16).toString('hex'),
    'x-sn-date': date,
  }
}

/** The user id is the JWT subject claim, minus the identity-provider prefix. */
export function userIdFromIdToken(idToken: string): string {
  const payload = idToken.split('.')[1] ?? ''
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: string }
  const sub = claims.sub ?? ''
  return sub.includes('|')
    ? sub.split('|', 2)[1]
    : sub
}

function call(fetchImpl: Fetch, region: Region, idToken: string, method: string, path: string, what: string, body?: unknown): Promise<any> {
  return requestJson(fetchImpl, `${REGIONS[region].skegox.baseUrl}${path}`, {
    method,
    headers: skegoxHeaders(region, idToken),
    body: body === undefined
      ? undefined
      : JSON.stringify(body),
  }, what)
}

/**
 * Turn a raw device record into a {@link SkegoxDevice}, or undefined when it
 * cannot be linked to an Ayla DSN. The battery serial number has the form
 * `<Ayla DSN>-<device id>`.
 */
export function toSkegoxDevice(raw: any, deviceId: string, householdId: string): SkegoxDevice | undefined {
  const batterySerial = String(raw?.registry?.Battery_Serial_Num ?? '')
  if (!batterySerial.includes('-')) {
    return undefined
  }
  return {
    dsn: batterySerial.split('-')[0].trim().toUpperCase(),
    deviceId,
    householdId,
    // A vacuum Ayla never listed often has no name here either (upstream #91)
    name: String(raw?.registry?.Product_Name || raw?.name || raw?.registry?.Model_Number || `Shark ${deviceId.slice(-4)}`),
    model: String(raw?.registry?.Model_Number ?? ''),
    connected: raw?.connectivityStatus?.connected === true,
  }
}

/** Every vacuum on the account's first household. */
export async function skegoxDiscover(fetchImpl: Fetch, region: Region, idToken: string): Promise<{ devices: SkegoxDevice[], skipped: string[] }> {
  const userId = userIdFromIdToken(idToken)
  const householdData = await call(fetchImpl, region, idToken, 'GET', `/householdsEndUser?userId=${encodeURIComponent(userId)}`, 'SharkNinja households')
  const householdId: string | undefined = householdData?.households?.[0]
  if (!householdId) {
    return { devices: [], skipped: [] }
  }
  const deviceData = await call(fetchImpl, region, idToken, 'GET', `/devicesEndUserController/${householdId}/users/${userId}`, 'SharkNinja device list')
  const items: any[] = Array.isArray(deviceData)
    ? deviceData
    : (deviceData?.items ?? [])

  const devices: SkegoxDevice[] = []
  const skipped: string[] = []
  for (const item of items) {
    const deviceId: string | undefined = item?.deviceId ?? item?.snd
    if (!deviceId) {
      continue
    }
    let raw: unknown
    try {
      raw = await call(fetchImpl, region, idToken, 'GET', `/devicesEndUserController/${householdId}/devices/${deviceId}`, `SharkNinja device ${deviceId}`)
    } catch {
      skipped.push(deviceId)
      continue
    }
    const device = toSkegoxDevice(raw, deviceId, householdId)
    if (device) {
      devices.push(device)
    } else {
      skipped.push(deviceId)
    }
  }
  return { devices, skipped }
}

/**
 * Live state: telemetry plus reported shadow properties, keyed by the same
 * property names the Ayla API uses.
 */
export function flattenSkegoxState(raw: any): Record<string, unknown> {
  const values: Record<string, unknown> = {
    ...(raw?.telemetry ?? {}),
  }
  for (const [key, value] of Object.entries(raw?.shadow?.properties?.reported ?? {})) {
    values[key] = value && typeof value === 'object' && 'value' in value
      ? (value as { value: unknown }).value
      : value
  }
  return values
}

export async function skegoxGetProperties(fetchImpl: Fetch, region: Region, idToken: string, device: Pick<SkegoxDevice, 'deviceId' | 'householdId'>): Promise<Record<string, unknown>> {
  const raw = await call(fetchImpl, region, idToken, 'GET', `/devicesEndUserController/${device.householdId}/devices/${device.deviceId}`, `SharkNinja state for ${device.deviceId}`)
  return flattenSkegoxState(raw)
}

/** Set a property through the desired-state shadow, as the SharkClean app does. */
export async function skegoxSetProperty(fetchImpl: Fetch, region: Region, idToken: string, device: Pick<SkegoxDevice, 'deviceId' | 'householdId'>, name: string, value: unknown): Promise<void> {
  await call(fetchImpl, region, idToken, 'PATCH', `/devicesEndUserController/${device.householdId}/devices/${device.deviceId}`, `SharkNinja set ${name}`, {
    shadow: {
      properties: {
        desired: { [name]: value },
      },
    },
  })
}

/**
 * The robot's MARD (map area definition) file: rooms with their app names.
 * Fetched through a presigned download URL. Undefined if the robot has none.
 */
export async function skegoxGetMard(fetchImpl: Fetch, region: Region, idToken: string, device: Pick<SkegoxDevice, 'deviceId' | 'householdId'>): Promise<unknown> {
  const listing = await call(fetchImpl, region, idToken, 'GET', `/devicesEndUserController/${device.householdId}/devices/${device.deviceId}/property-files?properties=MARD`, `SharkNinja MARD for ${device.deviceId}`)
  const url: unknown = listing?.files?.[0]?.presignedUrl
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    return undefined
  }
  return requestJson(fetchImpl, url, { method: 'GET' }, `SharkNinja MARD download for ${device.deviceId}`)
}
