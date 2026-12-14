// State mapping against real property captures from two robots (see
// test/fixtures/*.json `_note` for provenance).

import { readFileSync } from 'node:fs'

import { RvcOperationalState } from 'matterbridge/matter/clusters'
import { describe, expect, it } from 'vitest'

import { RUN_MODE } from '../../src/pipeline/modes.js'
import { toMatter } from '../../src/pipeline/toMatter.js'
import { isJobActive, readModelAndSerial, readSystemStatus } from '../../src/shark/readers.js'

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
    expect(toMatter({ ...docked, Evacuating: true }).operationalState).toBe(S.EmptyingDustBin)
  })
})
