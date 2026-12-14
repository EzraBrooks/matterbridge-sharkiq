// Derived from homebridge-sharkiq (https://github.com/homebridge-plugins/homebridge-sharkiq),
// Copyright Bubba8291 and contributors, Apache-2.0. Modified for matterbridge-sharkiq:
// rewritten as stateless request functions; auth and retry live in client.ts.

import type { Region } from './const.js'
import type { Fetch } from './http.js'

import { REGIONS } from './const.js'
import { requestJson } from './http.js'

/** One device as Ayla's device list describes it. */
export interface AylaDevice {
  dsn: string
  key: string
  oem_model: string
  product_name: string
}

interface AylaProperty {
  property: { name: string, value: unknown }
}

const authHeader = (accessToken: string) => ({ Authorization: `auth_token ${accessToken}` })

export async function aylaListDevices(fetchImpl: Fetch, region: Region, accessToken: string): Promise<AylaDevice[]> {
  const data: Array<{ device: AylaDevice }> | null = await requestJson(
    fetchImpl,
    `${REGIONS[region].ayla.deviceUrl}/apiv1/devices.json`,
    {
      method: 'GET',
      headers: authHeader(accessToken),
    },
    'Ayla device list',
  )
  return (data ?? []).map(entry => entry.device).filter(device => device?.dsn)
}

/**
 * Flatten Ayla's property list into `{ name: value }` with the `GET_`/`SET_`
 * prefixes stripped. A `GET_` (reported) value wins over the `SET_` (last
 * commanded) value of the same name.
 */
export function flattenAylaProperties(properties: AylaProperty[]): Record<string, unknown> {
  const commanded: Record<string, unknown> = {}
  const reported: Record<string, unknown> = {}
  for (const { property } of properties ?? []) {
    if (!property?.name) {
      continue
    }
    const upper = property.name.toUpperCase()
    if (upper.startsWith('SET_')) {
      commanded[property.name.slice(4)] = property.value
    } else if (upper.startsWith('GET_')) {
      reported[property.name.slice(4)] = property.value
    } else {
      reported[property.name] = property.value
    }
  }
  return {
    ...commanded,
    ...reported,
  }
}

export async function aylaGetProperties(fetchImpl: Fetch, region: Region, accessToken: string, dsn: string): Promise<Record<string, unknown>> {
  const data: AylaProperty[] | null = await requestJson(
    fetchImpl,
    `${REGIONS[region].ayla.deviceUrl}/apiv1/dsns/${encodeURIComponent(dsn)}/properties.json`,
    {
      method: 'GET',
      headers: authHeader(accessToken),
    },
    `Ayla properties for ${dsn}`,
  )
  return flattenAylaProperties(data ?? [])
}

export async function aylaSetProperty(fetchImpl: Fetch, region: Region, accessToken: string, dsn: string, name: string, value: unknown): Promise<void> {
  await requestJson(
    fetchImpl,
    `${REGIONS[region].ayla.deviceUrl}/apiv1/dsns/${encodeURIComponent(dsn)}/properties/SET_${name}/datapoints.json`,
    {
      method: 'POST',
      headers: {
        ...authHeader(accessToken),
        'Content-Type': 'application/json;charset=UTF-8',
      },
      body: JSON.stringify({
        datapoint: { value },
      }),
    },
    `Ayla set ${name} on ${dsn}`,
  )
}
