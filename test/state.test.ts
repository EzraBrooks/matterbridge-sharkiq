// State readings against real property captures from two robots (see
// test/fixtures/*.json `_note` for provenance).

import { readFileSync } from 'node:fs'

import { RvcOperationalState } from '@matter/types/clusters/rvc-operational-state'
import { describe, expect, it, vi } from 'vitest'

import { _update_metadata, create_shark_vacuum, isJobActive, MATTER_OPERATIONAL_STATE, matterRunState, readSystemStatus } from '../src/sharkiq-js/sharkiq.js'

const { OperationalState: S } = RvcOperationalState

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
  }, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  })
  vacuum.property_values = property_values
  return vacuum
}

describe('_update_metadata', () => {
  it('reads the trimmed model number the newer API reports', () => {
    const vacuum = vacuumWith(fixture('rv2820-docked'))
    _update_metadata(vacuum)
    expect(vacuum._vac_model_number).toBe('RV2820VEUS')
  })
})

describe('matter operational state ids', () => {
  it('matches the spec values', () => {
    expect(MATTER_OPERATIONAL_STATE).toEqual({
      stopped: S.Stopped,
      running: S.Running,
      paused: S.Paused,
      error: S.Error,
      seekingCharger: S.SeekingCharger,
      charging: S.Charging,
      docked: S.Docked,
      emptyingDustBin: S.EmptyingDustBin,
    })
  })
})

const state = (props: Record<string, unknown>) => matterRunState(vacuumWith(props))

describe('real captures', () => {
  it.each([
    ['rv2820-docked', S.Charging, false],
    ['rv2820-cleaning', S.Running, true],
    ['rv2820-paused', S.Paused, true],
    ['rv2820-returning', S.SeekingCharger, false],
    // DockedStatus/Charging_Status are hours stale in all three of these.
    ['rv2930-mission-start-stale', S.Running, true],
    ['rv2930-paused', S.Paused, true],
    ['rv2930-cleaning', S.Running, true],
  ])('%s', (name, operationalState, cleaning) => {
    expect(state(fixture(name))).toEqual({ operationalState, cleaning })
  })
})

describe('older firmware', () => {
  it('reads DockedStatus as a number (Ayla) or a boolean (newer API)', () => {
    const docked = {
      ...fixture('rv2820-docked'),
      Charging_Status: 0,
    }
    expect(state({ ...docked, DockedStatus: 1 }).operationalState).toBe(S.Docked)
    expect(state({ ...docked, DockedStatus: true }).operationalState).toBe(S.Docked)
  })

  it('honours invertDockedStatus', () => {
    const vacuum = vacuumWith({
      ...fixture('rv2820-docked'),
      DockedStatus: false,
    })
    expect(matterRunState(vacuum, true).operationalState).toBe(S.Charging)
  })

  it('reports the dock emptying the bin', () => {
    expect(state({
      ...fixture('rv2820-docked'),
      Evacuating: true,
    }).operationalState).toBe(S.EmptyingDustBin)
  })
})

describe('newer firmware', () => {
  it('reads sys_st from Operating_Mode_Ex, and ignores firmware without it', () => {
    const paused = fixture('rv2930-paused')
    expect(readSystemStatus(paused.Operating_Mode_Ex, paused.robot_status)).toBe(4)
    const docked = fixture('rv2820-docked')
    expect(readSystemStatus(docked.Operating_Mode_Ex, docked.robot_status)).toBeUndefined()
  })

  it('treats the idle placeholder as no job', () => {
    expect(isJobActive(fixture('rv2930-cleaning').AreasToClean_V3)).toBe(true)
    expect(isJobActive(fixture('rv2820-docked').AreasToClean_V3)).toBe(false)
  })

  it('reports a robot on the dock as Docked when no job is set', () => {
    const docked = {
      ...fixture('rv2930-cleaning'),
      Operating_Mode_Ex: '{"operating_mode":3,"sys_st":32}',
      AreasToClean_V3: '*',
    }
    expect(state({ ...docked, Charging_Status: false })).toEqual({ operationalState: S.Docked, cleaning: false })
    expect(state({ ...docked, Evacuating: true }).operationalState).toBe(S.EmptyingDustBin)
  })
})
