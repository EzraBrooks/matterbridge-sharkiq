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
      cleaningMop: S.CleaningMop,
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
      evacuate: 40,
    }).operationalState).toBe(S.EmptyingDustBin)
  })

  it('falls back to Evacuating where evacuate is not reported', () => {
    const docked = fixture('rv2820-docked')
    delete docked.evacuate
    expect(state({ ...docked, Evacuating: true }).operationalState).toBe(S.EmptyingDustBin)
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
    expect(state({ ...docked, evacuate: 40 }).operationalState).toBe(S.EmptyingDustBin)
  })
})

describe('mid-mission trip to empty the bin (RV2930, observed 19:45-19:48)', () => {
  const cleaning = fixture('rv2930-cleaning')
  const returning = {
    ...cleaning,
    Operating_Mode: 3,
    Operating_Mode_Ex: '{"operating_mode":3,"sys_st":7}',
    Evacuating: true,
  }
  const emptying = { ...returning, Operating_Mode_Ex: '{"operating_mode":3,"sys_st":32}', evacuate: 40 }

  it('stays in the Cleaning run mode while going home to empty and emptying', () => {
    expect(state(returning)).toEqual({ operationalState: S.SeekingCharger, cleaning: true })
    expect(state(emptying)).toEqual({ operationalState: S.EmptyingDustBin, cleaning: true })
  })

  it('stays Cleaning while returning to recharge and resume', () => {
    expect(state({ ...returning, AreasToClean_V3: '*', RechargingToResume: true }).cleaning).toBe(true)
  })

  it('is idle once the job is cleared', () => {
    expect(state({ ...returning, AreasToClean_V3: '*' })).toEqual({ operationalState: S.SeekingCharger, cleaning: false })
  })
})

describe('end of mission (RV2930, observed 19:55-19:57)', () => {
  const base = {
    ...fixture('rv2930-cleaning'),
    AreasToClean_V3: '*',
    Evacuating: false,
  }
  it.each([
    [
      'returning, job cleared',
      { ...base, Operating_Mode: 3, Operating_Mode_Ex: '{"operating_mode":3,"sys_st":7}' },
      S.SeekingCharger,
    ],
    [
      'emptying (Evacuating false, evacuate 40)',
      {
        ...base,
        Operating_Mode: 3,
        Operating_Mode_Ex: '{"operating_mode":3,"sys_st":32}',
        evacuate: 40,
      },
      S.EmptyingDustBin,
    ],
    [
      'docked and charging',
      {
        ...base,
        Operating_Mode: 3,
        Operating_Mode_Ex: '{"operating_mode":3,"sys_st":13}',
        evacuate: 0,
        MissionComplete: true,
      },
      S.Charging,
    ],
  ])('%s', (_label, props, operationalState) => {
    expect(state(props)).toEqual({ operationalState, cleaning: false })
  })
})

describe('vacuum-then-mop stage switch (RV2930, observed 2026-12-16 02:13-02:29 UTC)', () => {
  // A whole-home clean sets no AreasToClean_V3 job. Treating the stop
  // between stages as the end sent Apple Home "finished", then "cleaning".
  const switching = {
    ...fixture('rv2930-cleaning'),
    Operating_Mode: 3,
    AreasToClean_V3: '*',
    CleaningParameters: '{"Wet":0,"Dry":1,"Deep":1,"CleanStage":2}',
  }
  const ended = { ...switching, CleaningParameters: '{"Wet":1,"Dry":0,"Deep":1,"CleanStage":2}' }

  it('keeps the mission going on the way to the dock and on it', () => {
    expect(state({ ...switching, Operating_Mode_Ex: '{"operating_mode":3,"sys_st":7}' })).toEqual({ operationalState: S.SeekingCharger, cleaning: true })
    expect(state({ ...switching, Operating_Mode_Ex: '{"operating_mode":3,"sys_st":32}', evacuate: 40 })).toEqual({ operationalState: S.EmptyingDustBin, cleaning: true })
    expect(state({ ...switching, Operating_Mode_Ex: '{"operating_mode":3,"sys_st":32}', evacuate: 0 })).toEqual({ operationalState: S.Docked, cleaning: true })
  })

  it('ends after the mop stage', () => {
    expect(state({ ...ended, Operating_Mode_Ex: '{"operating_mode":3,"sys_st":7}' })).toEqual({ operationalState: S.SeekingCharger, cleaning: false })
    expect(state({ ...ended, Operating_Mode_Ex: '{"operating_mode":3,"sys_st":32}', evacuate: 40 })).toEqual({ operationalState: S.EmptyingDustBin, cleaning: false })
  })
})
