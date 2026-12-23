// Room names from the MARD file, and the room list a vacuum keeps for its session.

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { create_shark_vacuum, get_room_list, get_room_names, load_room_map, parseMard } from '../src/sharkiq-js/sharkiq.js'
import { create_skegox_api } from '../src/sharkiq-js/skegox_api.js'

const log = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}

const mard = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))

function vacuumWith(property_values: Record<string, unknown>) {
  const vacuum = create_shark_vacuum({} as any, {
    dsn: 'AC000W000000001',
    key: '',
    oem_model: '',
    product_name: 'Test Shark',
  }, log)
  vacuum.property_values = property_values
  return vacuum
}

/** Link the vacuum to a newer-API session whose MARD request returns `file`. */
function onNewApiWithMard(vacuum: ReturnType<typeof vacuumWith>, file: unknown) {
  const auth0_file = join(mkdtempSync(join(tmpdir(), 'sharkiq-')), '.sharkiq_auth0.json')
  writeFileSync(auth0_file, JSON.stringify({
    id_token: 'header.e30.signature',
    refresh_token: 'refresh',
    expiration: new Date(Date.now() + 3600_000),
  }))
  const skegox = create_skegox_api(log, auth0_file)
  skegox.household_id = 'HH1'
  skegox.dsn_to_device_id.set(vacuum._dsn, 'SND1')
  vacuum.skegox = skegox
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const body = String(url).includes('property-files?properties=MARD')
      ? {
          files: [
            { presignedUrl: 'https://files.example/mard.json' },
          ],
        }
      : file
    return new Response(JSON.stringify(body), { status: 200 })
  }))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('parseMard', () => {
  it('maps robot room ids to the names from the app', () => {
    expect(parseMard(mard('rv2930-mard'))).toEqual({
      identifier: '577D3F37',
      rooms: [
        'AZ_1',
        'AZ_3',
        'AZ_2',
        'AZ_6',
        'AZ_5',
        'AZ_7',
      ],
      names: [
        'Dining Room',
        'Kitchen',
        'Hallway',
        'Living Room 1',
        'Laundry Room',
        'Bathroom',
      ],
    })
  })

  it('skips no-go zones', () => {
    expect(parseMard(mard('rv2820-mard'))).toEqual({
      identifier: '29048C01',
      rooms: ['Basement'],
      names: ['Basement'],
    })
  })

  it('rejects anything without rooms', () => {
    expect(parseMard(null)).toBeUndefined()
    expect(parseMard({ floor_id: 'X', areas: [] })).toBeUndefined()
  })
})

describe('load_room_map', () => {
  it('uses the MARD file on the newer API', async () => {
    const vacuum = vacuumWith({ Robot_Room_List: '577D3F37:AZ_1:AZ_3' })
    onNewApiWithMard(vacuum, mard('rv2930-mard'))
    await load_room_map(vacuum)
    expect(get_room_list(vacuum)).toEqual([
      'AZ_1',
      'AZ_3',
      'AZ_2',
      'AZ_6',
      'AZ_5',
      'AZ_7',
    ])
    expect(get_room_names(vacuum)[0]).toBe('Dining Room')
  })

  it('falls back to Robot_Room_List', async () => {
    const vacuum = vacuumWith({ Robot_Room_List: 'MAP1:Kitchen:Hallway' })
    await load_room_map(vacuum)
    expect(get_room_list(vacuum)).toEqual(['Kitchen', 'Hallway'])
    expect(get_room_names(vacuum)).toEqual(['Kitchen', 'Hallway'])
  })

  // Area ids are positions in this list. Re-reading a list that changed
  // since the areas were built made a room clean start in the wrong room.
  it('keeps the list the areas were built from', async () => {
    const vacuum = vacuumWith({ Robot_Room_List: 'MAP1:Dining Room:Kitchen' })
    await load_room_map(vacuum)
    vacuum.property_values = { Robot_Room_List: 'MAP2:Basement' }
    expect(get_room_list(vacuum)).toEqual(['Dining Room', 'Kitchen'])
  })
})
