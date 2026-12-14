import type { SharkVacuumRef } from '../../src/shark/client.js'

import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { createSharkClient, NotSignedInError } from '../../src/shark/client.js'
import { TOKEN_FILES } from '../../src/shark/const.js'
import { fakeJwt, fakeLog, routeFetch } from '../helpers.js'

const inAnHour = () => new Date(Date.now() + 3600_000).toISOString()

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sharkiq-test-'))
})

async function signIn(which: { ayla?: boolean, auth0?: boolean } = { ayla: true, auth0: true }, expiration = inAnHour()) {
  if (which.ayla) {
    await writeFile(join(dir, TOKEN_FILES.ayla), JSON.stringify({ access_token: 'a-1', refresh_token: 'ar-1', expiration }))
  }
  if (which.auth0) {
    await writeFile(join(dir, TOKEN_FILES.auth0), JSON.stringify({
      id_token: fakeJwt('auth0|u1'),
      refresh_token: 'r-1',
      expiration,
    }))
  }
}

const AYLA_ONLY: SharkVacuumRef = {
  dsn: 'AC000W1',
  name: 'Upstairs',
  model: 'RV1001',
  onAyla: true,
}
const BOTH: SharkVacuumRef = {
  ...AYLA_ONLY,
  skegox: { deviceId: 'dev1', householdId: 'hh1', connected: true },
}
const NEW_ONLY: SharkVacuumRef = { ...BOTH, onAyla: false }

describe('createSharkClient', () => {
  it('reports no credentials, and refuses requests, before sign-in', async () => {
    const client = createSharkClient({
      region: 'us',
      storageDir: dir,
      log: fakeLog(),
      fetch: routeFetch([]).fetch,
    })
    expect(await client.hasCredentials()).toBe(false)
    await expect(client.getProperties(AYLA_ONLY)).rejects.toBeInstanceOf(NotSignedInError)
  })

  it('merges the Ayla and SharkNinja device lists by DSN', async () => {
    await signIn()
    const { fetch } = routeFetch([
      {
        match: '/apiv1/devices.json',
        respond: () => ({
          body: [
            {
              device: { dsn: 'ac000w1', product_name: 'Upstairs', oem_model: 'RV1001' },
            },
          ],
        }),
      },
      {
        match: '/householdsEndUser',
        respond: () => ({
          body: {
            households: ['hh1'],
          },
        }),
      },
      {
        match: '/users/u1',
        respond: () => ({
          body: [
            { deviceId: 'dev1' },
            { deviceId: 'dev2' },
          ],
        }),
      },
      {
        match: '/devices/dev1',
        respond: () => ({
          body: {
            registry: { Battery_Serial_Num: 'AC000W1-dev1' },
            connectivityStatus: { connected: true },
          },
        }),
      },
      {
        match: '/devices/dev2',
        respond: () => ({
          body: {
            registry: { Battery_Serial_Num: 'AC000W2-dev2', Product_Name: 'Downstairs' },
          },
        }),
      },
    ])
    const client = createSharkClient({
      region: 'us',
      storageDir: dir,
      log: fakeLog(),
      fetch,
    })
    expect(await client.listVacuums()).toEqual([
      {
        dsn: 'AC000W1',
        name: 'Upstairs',
        model: 'RV1001',
        onAyla: true,
        skegox: { deviceId: 'dev1', householdId: 'hh1', connected: true },
      },
      {
        dsn: 'AC000W2',
        name: 'Downstairs',
        model: '',
        onAyla: false,
        skegox: { deviceId: 'dev2', householdId: 'hh1', connected: false },
      },
    ])
  })

  it('refreshes the Ayla session once on a 401 and persists the new tokens', async () => {
    await signIn({ ayla: true })
    let reads = 0
    const { fetch } = routeFetch([
      {
        match: '/properties.json',
        respond: () => (++reads === 1
          ? { status: 401 }
          : {
              body: [
                {
                  property: { name: 'GET_Operating_Mode', value: 2 },
                },
              ],
            }),
      },
      {
        method: 'POST',
        match: '/users/refresh_token.json',
        respond: () => ({
          body: { access_token: 'a-2', refresh_token: 'ar-2', expires_in: 86400 },
        }),
      },
    ])
    const client = createSharkClient({
      region: 'us',
      storageDir: dir,
      log: fakeLog(),
      fetch,
    })
    expect(await client.getProperties(AYLA_ONLY)).toEqual({ Operating_Mode: 2 })
    expect(JSON.parse(await readFile(join(dir, TOKEN_FILES.ayla), 'utf8')).access_token).toBe('a-2')
  })

  it('refreshes an Auth0 token proactively when it is about to expire', async () => {
    await signIn({ auth0: true }, new Date(Date.now() + 30_000).toISOString())
    const { fetch, calls } = routeFetch([
      {
        method: 'POST',
        match: '/oauth/token',
        respond: () => ({
          body: {
            id_token: fakeJwt('auth0|u1'),
            expires_in: 3600,
          },
        }),
      },
      {
        match: '/devices/dev1',
        respond: () => ({
          body: {
            shadow: {
              properties: {
                reported: { Operating_Mode: 0 },
              },
            },
          },
        }),
      },
    ])
    const client = createSharkClient({
      region: 'us',
      storageDir: dir,
      log: fakeLog(),
      fetch,
    })
    await client.getProperties(NEW_ONLY)
    expect(calls.map(c => c.init.method ?? 'GET')).toEqual(['POST', 'GET'])
    // Auth0 did not rotate the refresh token, so the old one is kept
    expect(JSON.parse(await readFile(join(dir, TOKEN_FILES.auth0), 'utf8')).refresh_token).toBe('r-1')
  })

  it('reads live state from the newer API and overlays it on Ayla metadata for a full read', async () => {
    await signIn()
    const { fetch } = routeFetch([
      {
        match: '/devices/dev1',
        respond: () => ({
          body: {
            shadow: {
              properties: {
                reported: { Operating_Mode: 2 },
              },
            },
          },
        }),
      },
      {
        match: '/properties.json',
        respond: () => ({
          body: [
            {
              property: { name: 'GET_Operating_Mode', value: 0 },
            },
            {
              property: { name: 'GET_Robot_Room_List', value: 'M:Kitchen' },
            },
          ],
        }),
      },
    ])
    const client = createSharkClient({
      region: 'us',
      storageDir: dir,
      log: fakeLog(),
      fetch,
    })
    expect(await client.getProperties(BOTH)).toEqual({ Operating_Mode: 2 })
    expect(await client.getProperties(BOTH, { full: true })).toEqual({ Operating_Mode: 2, Robot_Room_List: 'M:Kitchen' })
  })

  it('writes through the newer API, falling back to Ayla on failure', async () => {
    await signIn()
    const { fetch, calls } = routeFetch([
      {
        method: 'PATCH',
        match: '/devices/dev1',
        respond: () => ({ status: 500 }),
      },
      {
        method: 'POST',
        match: '/SET_Operating_Mode/datapoints.json',
        respond: () => ({ status: 201, body: {} }),
      },
    ])
    const client = createSharkClient({
      region: 'us',
      storageDir: dir,
      log: fakeLog(),
      fetch,
    })
    await client.setProperty(BOTH, 'Operating_Mode', 2)
    expect(calls.map(c => c.init.method)).toEqual(['PATCH', 'POST'])
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      shadow: {
        properties: {
          desired: { Operating_Mode: 2 },
        },
      },
    })
    expect(JSON.parse(String(calls[1].init.body))).toEqual({
      datapoint: { value: 2 },
    })
  })

  it('rejects a failed write instead of swallowing it', async () => {
    await signIn()
    const { fetch } = routeFetch([
      {
        method: 'PATCH',
        match: '/devices/dev1',
        respond: () => ({ status: 500 }),
      },
    ])
    const client = createSharkClient({
      region: 'us',
      storageDir: dir,
      log: fakeLog(),
      fetch,
    })
    await expect(client.setProperty(NEW_ONLY, 'Operating_Mode', 2)).rejects.toThrow(/HTTP 500/)
  })

  it('does not fall back to Ayla when rate limited', async () => {
    await signIn()
    const { fetch, calls } = routeFetch([
      {
        match: '/devices/dev1',
        respond: () => ({ status: 429 }),
      },
    ])
    const client = createSharkClient({
      region: 'us',
      storageDir: dir,
      log: fakeLog(),
      fetch,
    })
    await expect(client.getProperties(BOTH)).rejects.toMatchObject({ status: 429 })
    expect(calls).toHaveLength(1)
  })
})

describe('getRoomMap', () => {
  it('downloads and parses the MARD file through its presigned URL', async () => {
    await signIn()
    const { fetch, calls } = routeFetch([
      {
        match: '/property-files?properties=MARD',
        respond: () => ({
          body: {
            files: [
              { presignedUrl: 'https://files.example/mard.bin' },
            ],
          },
        }),
      },
      {
        match: 'https://files.example/mard.bin',
        respond: () => ({
          body: {
            floor_id: 'F1',
            areas: [
              { robot_room_name: 'AZ_1', user_room_name: 'Den', area_meta_data: 'UserRoom:AZ_1' },
            ],
          },
        }),
      },
    ])
    const client = createSharkClient({
      region: 'us',
      storageDir: dir,
      log: fakeLog(),
      fetch,
    })
    expect(await client.getRoomMap(BOTH)).toEqual({
      mapId: 'F1',
      rooms: [
        { id: 'AZ_1', name: 'Den' },
      ],
    })
    // The presigned URL must not receive our bearer token.
    expect((calls[1].init.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined()
  })

  it('is undefined for a vacuum only on Ayla', async () => {
    await signIn()
    const client = createSharkClient({
      region: 'us',
      storageDir: dir,
      log: fakeLog(),
      fetch: routeFetch([]).fetch,
    })
    expect(await client.getRoomMap(AYLA_ONLY)).toBeUndefined()
  })
})
