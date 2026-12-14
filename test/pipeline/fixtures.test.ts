// State mapping against real property captures from two robots (see
// test/fixtures/*.json `_note` for provenance).

import { readFileSync } from 'node:fs'

import { RvcOperationalState } from 'matterbridge/matter/clusters'
import { describe, expect, it } from 'vitest'

import { NO_MISSION, trackMission } from '../../src/pipeline/mission.js'
import { cleanModeForPower, MOP_CLEAN_MODE, RUN_MODE } from '../../src/pipeline/modes.js'
import { toMatter } from '../../src/pipeline/toMatter.js'
import { isJobActive, readCleaningParameters, readModelAndSerial, readSystemStatus } from '../../src/shark/readers.js'

const { OperationalState: S } = RvcOperationalState

function fixture(name: string): Record<string, unknown> {
  const props = JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'))
  delete props._note
  return props
}

describe('real captures', () => {
  it.each([
    ['rv2820-docked', S.Charging, RUN_MODE.idle],
    ['rv2820-cleaning', S.Running, RUN_MODE.cleaning],
    ['rv2820-paused', S.Paused, RUN_MODE.cleaning],
    ['rv2820-returning', S.SeekingCharger, RUN_MODE.idle],
    // DockedStatus/Charging_Status are hours stale in all three of these.
    ['rv2930-mission-start-stale', S.Running, RUN_MODE.cleaning],
    ['rv2930-paused', S.Paused, RUN_MODE.cleaning],
    ['rv2930-cleaning', S.Running, RUN_MODE.cleaning],
  ])('%s', (name, state, runMode) => {
    expect(toMatter(fixture(name))).toMatchObject({ operationalState: state, runMode })
  })
})

describe('newer-firmware readers', () => {
  it('reads sys_st from Operating_Mode_Ex, and ignores firmware without it', () => {
    expect(readSystemStatus(fixture('rv2930-paused'))).toBe(4)
    expect(readSystemStatus(fixture('rv2820-docked'))).toBeUndefined()
  })

  it('treats the idle placeholder as no job', () => {
    expect(isJobActive(fixture('rv2930-cleaning'))).toBe(true)
    expect(isJobActive(fixture('rv2820-docked'))).toBe(false)
  })

  it('reads the trimmed model number', () => {
    expect(readModelAndSerial(fixture('rv2820-docked')).model).toBe('RV2820VEUS')
  })

  it('reports a docked sys_st robot as Docked without a job', () => {
    const docked = {
      ...fixture('rv2930-cleaning'),
      Operating_Mode_Ex: '{"operating_mode":3,"sys_st":32}',
      AreasToClean_V3: '*',
    }
    expect(toMatter({ ...docked, Charging_Status: false }).operationalState).toBe(S.Docked)
    expect(toMatter({ ...docked, evacuate: 40 }).operationalState).toBe(S.EmptyingDustBin)
  })
})

describe('readCleaningParameters', () => {
  it('detects mop-capable models and the current clean type', () => {
    expect(readCleaningParameters(fixture('rv2930-cleaning'))).toEqual({ mopCapable: true, cleanType: 'dry' })
    expect(readCleaningParameters(fixture('rv2820-docked'))).toEqual({ mopCapable: false })
    expect(readCleaningParameters({ CleaningParameters: '{"Wet":1,"Dry":0,"Deep":0}' }).cleanType).toBe('wet')
    expect(readCleaningParameters({ CleaningParameters: '{"Wet":0,"Dry":0,"Deep":1}' }).cleanType).toBe('deep')
  })
})

describe('reported clean mode on a mop model', () => {
  it('reports nothing while docked, so the controller selection stands', () => {
    const docked = {
      ...fixture('rv2930-cleaning'),
      Operating_Mode_Ex: '{"operating_mode":3,"sys_st":13}',
      AreasToClean_V3: '*',
    }
    expect(toMatter(docked).cleanMode).toBeUndefined()
  })

  it('reports the kind of clean in progress', () => {
    const cleaning = fixture('rv2930-cleaning')
    expect(toMatter(cleaning).cleanMode).toBe(cleanModeForPower(0))
    expect(toMatter({ ...cleaning, CleaningParameters: '{"Wet":1,"Dry":0,"Deep":0}' }).cleanMode).toBe(MOP_CLEAN_MODE.mop)
    expect(toMatter({ ...cleaning, CleaningParameters: '{"Wet":0,"Dry":0,"Deep":1}' }).cleanMode).toBe(MOP_CLEAN_MODE.vacuumAndMop)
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
    expect(toMatter(returning)).toMatchObject({ operationalState: S.SeekingCharger, runMode: RUN_MODE.cleaning })
    expect(toMatter(emptying)).toMatchObject({ operationalState: S.EmptyingDustBin, runMode: RUN_MODE.cleaning })
  })

  it('does not report the mission complete', () => {
    let mission = NO_MISSION
    const completions = []
    for (const [t, props] of [
      cleaning,
      returning,
      emptying,
      cleaning,
    ].entries()) {
      const r = trackMission(mission, toMatter(props), t * 60_000)
      mission = r.mission
      if (r.completion) {
        completions.push(r.completion)
      }
    }
    expect(completions).toEqual([])
    expect(mission.active).toBe(true)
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
      RUN_MODE.idle,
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
      RUN_MODE.idle,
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
      RUN_MODE.idle,
    ],
  ])('%s', (_label, props, state, runMode) => {
    expect(toMatter(props)).toMatchObject({ operationalState: state, runMode })
  })
})

describe('mop missions (RV2930, observed 20:03-20:11)', () => {
  it.each([
    ['rv2930-mopping', MOP_CLEAN_MODE.mop],
    ['rv2930-vacuum-and-mop', MOP_CLEAN_MODE.vacuumAndMop],
    ['rv2930-room-mop', MOP_CLEAN_MODE.mop],
  ])('%s', (name, cleanMode) => {
    expect(toMatter(fixture(name))).toMatchObject({ operationalState: S.Running, runMode: RUN_MODE.cleaning, cleanMode })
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
      S.EmptyingDustBin,
    ],
    [
      'washing the pad',
      {
        ...base,
        Operating_Mode_Ex: '{"operating_mode":3,"sys_st":32}',
        evacuate: 0,
        pad_wash: 270,
      },
      S.CleaningMop,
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
      S.Charging,
    ],
  ])('%s', (_label, props, state) => {
    expect(toMatter(props)).toMatchObject({ operationalState: state, runMode: RUN_MODE.idle })
  })
})
