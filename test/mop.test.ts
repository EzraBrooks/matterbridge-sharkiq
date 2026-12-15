// Mop and Vacuum then Mop on mop-capable models (observed on an RV2930).

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RvcCleanMode } from '@matter/types/clusters/rvc-clean-mode'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { clean_rooms, cleanTypeForMode, create_shark_vacuum, MATTER_OPERATIONAL_STATE, matterCleanMode, matterRunState, MODE_TAG, MOP_CLEAN_MODE, readCleaningParameters } from '../src/sharkiq-js/sharkiq.js'
import { create_skegox_api } from '../src/sharkiq-js/skegox_api.js'

const log = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}

function fixture(name: string): Record<string, unknown> {
  const props = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
  delete props._note
  return props
}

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

/** Link the vacuum to the newer API and record the properties written to it. */
function recordWrites(vacuum: ReturnType<typeof vacuumWith>): Array<Record<string, unknown>> {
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
  const writes: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit = {}) => {
    if (init.method === 'PATCH') {
      writes.push(JSON.parse(String(init.body)).shadow.properties.desired)
    }
    return new Response('{}', { status: 200 })
  }))
  return writes
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('mop mode tag', () => {
  it('matches the spec value', () => {
    expect(MODE_TAG.mop).toBe(RvcCleanMode.ModeTag.Mop)
  })
})

describe('readCleaningParameters', () => {
  it('detects mop-capable models and the current clean type', () => {
    expect(readCleaningParameters(fixture('rv2930-cleaning').CleaningParameters)).toEqual({ mopCapable: true, cleanType: 'dry' })
    expect(readCleaningParameters(fixture('rv2820-docked').CleaningParameters)).toEqual({ mopCapable: false })
    expect(readCleaningParameters('{"Wet":1,"Dry":0,"Deep":0}').cleanType).toBe('wet')
    expect(readCleaningParameters('{"Wet":0,"Dry":0,"Deep":1}').cleanType).toBe('deep')
  })
})

describe('matterCleanMode', () => {
  it('reports suction on a vacuum-only model', () => {
    expect(matterCleanMode(vacuumWith({
      ...fixture('rv2820-docked'),
      Power_Mode: 2,
    }), false)).toBe(2)
  })

  it('reports nothing on an idle mop model, so the controller selection stands', () => {
    expect(matterCleanMode(vacuumWith(fixture('rv2930-cleaning')), false)).toBeUndefined()
  })

  it('reports the kind of clean in progress', () => {
    const cleaning = fixture('rv2930-cleaning')
    expect(matterCleanMode(vacuumWith(cleaning), true)).toBe(0)
    expect(matterCleanMode(vacuumWith({ ...cleaning, CleaningParameters: '{"Wet":1,"Dry":0,"Deep":0}' }), true)).toBe(MOP_CLEAN_MODE.mop)
    expect(matterCleanMode(vacuumWith({ ...cleaning, CleaningParameters: '{"Wet":0,"Dry":0,"Deep":1}' }), true)).toBe(MOP_CLEAN_MODE.vacuumAndMop)
  })
})

describe('clean_rooms', () => {
  it.each([
    ['dry', 2],
    ['wet', 7],
    ['deep', 8],
  ] as const)('starts a whole-home %s clean with its operating mode', async (cleanType, mode) => {
    vi.useFakeTimers()
    const vacuum = vacuumWith(fixture('rv2930-cleaning'))
    const writes = recordWrites(vacuum)
    await clean_rooms(vacuum, [], cleanType)
    expect(writes).toEqual([
      { Operating_Mode: mode },
    ])
  })

  it('starts a room mop with the V3 area filter alone', async () => {
    const vacuum = vacuumWith(fixture('rv2930-cleaning'))
    vacuum.room_map = {
      identifier: '577D3F37',
      rooms: ['AZ_1', 'AZ_3'],
      names: ['Dining Room', 'Kitchen'],
    }
    const writes = recordWrites(vacuum)
    await clean_rooms(vacuum, ['AZ_3'], cleanTypeForMode(MOP_CLEAN_MODE.mop))
    expect(writes).toHaveLength(1)
    expect(JSON.parse(String(writes[0].AreasToClean_V3))).toMatchObject({
      areas_to_clean: {
        UserRoom: ['AZ_3'],
      },
      floor_id: '577D3F37',
      cleantype: 'wet',
    })
  })
})

describe('mop missions (RV2930, observed 20:03-20:11)', () => {
  it.each([
    ['rv2930-mopping', MOP_CLEAN_MODE.mop],
    ['rv2930-vacuum-and-mop', MOP_CLEAN_MODE.vacuumAndMop],
    ['rv2930-room-mop', MOP_CLEAN_MODE.mop],
  ])('%s', (name, cleanMode) => {
    const vacuum = vacuumWith(fixture(name))
    const state = matterRunState(vacuum)
    expect(state).toEqual({ operationalState: MATTER_OPERATIONAL_STATE.running, cleaning: true })
    expect(matterCleanMode(vacuum, state.cleaning)).toBe(cleanMode)
  })
})

describe('end of a mop mission (RV2930, observed 20:24-20:33)', () => {
  const base = {
    ...fixture('rv2930-room-mop'),
    AreasToClean_V3: '*',
    Operating_Mode: 3,
  }
  it.each([
    [
      'emptying the bin',
      { ...base, Operating_Mode_Ex: '{"operating_mode":3,"sys_st":32}', evacuate: 40 },
      MATTER_OPERATIONAL_STATE.emptyingDustBin,
    ],
    [
      'washing the pad',
      {
        ...base,
        Operating_Mode_Ex: '{"operating_mode":3,"sys_st":32}',
        evacuate: 0,
        pad_wash: 270,
      },
      MATTER_OPERATIONAL_STATE.cleaningMop,
    ],
    [
      'docked, pad drying',
      {
        ...base,
        Operating_Mode_Ex: '{"operating_mode":3,"sys_st":13}',
        evacuate: 0,
        pad_wash: 0,
        pad_dry: 120,
        Charging_Status: true,
      },
      MATTER_OPERATIONAL_STATE.charging,
    ],
  ])('%s', (_label, props, operationalState) => {
    expect(matterRunState(vacuumWith(props))).toEqual({ operationalState, cleaning: false })
  })
})
