import { PowerSource, RvcOperationalState } from 'matterbridge/matter/clusters'
import { describe, expect, it } from 'vitest'

import { RUN_MODE } from '../../src/pipeline/modes.js'
import { batteryAttributes, toMatter } from '../../src/pipeline/toMatter.js'

const { OperationalState: S, ErrorState: E } = RvcOperationalState

const DOCKED = {
  DockedStatus: 1,
  Operating_Mode: 0,
  Charging_Status: 0,
  Battery_Capacity: 100,
  Power_Mode: 0,
  Error_Code: 0,
}

describe('toMatter operational state', () => {
  it.each([
    [
      'docked, not charging',
      DOCKED,
      S.Docked,
      RUN_MODE.idle,
    ],
    [
      'docked and charging',
      { ...DOCKED, Charging_Status: 1 },
      S.Charging,
      RUN_MODE.idle,
    ],
    [
      'self-emptying on the dock',
      { ...DOCKED, Evacuating: 1, Charging_Status: 1 },
      S.EmptyingDustBin,
      RUN_MODE.idle,
    ],
    [
      'cleaning',
      { ...DOCKED, DockedStatus: 0, Operating_Mode: 2 },
      S.Running,
      RUN_MODE.cleaning,
    ],
    [
      'paused off the dock (reports STOP)',
      { ...DOCKED, DockedStatus: 0, Operating_Mode: 0 },
      S.Paused,
      RUN_MODE.cleaning,
    ],
    [
      'returning to the dock',
      { ...DOCKED, DockedStatus: 0, Operating_Mode: 3 },
      S.SeekingCharger,
      RUN_MODE.idle,
    ],
    [
      'unknown mode off the dock',
      { DockedStatus: 0 },
      S.Stopped,
      RUN_MODE.idle,
    ],
    [
      'START reported while still docked',
      { ...DOCKED, Operating_Mode: 2 },
      S.Docked,
      RUN_MODE.idle,
    ],
  ])('%s', (_label, props, state, runMode) => {
    expect(toMatter(props)).toMatchObject({
      operationalState: state,
      runMode,
      operationalError: { errorStateId: E.NoError },
    })
  })
})

describe('toMatter errors', () => {
  it('reports a fault as Error with the vacuum\'s wording, keeping Cleaning if it was mid-clean', () => {
    expect(toMatter({
      ...DOCKED,
      DockedStatus: 0,
      Operating_Mode: 2,
      Error_Code: 4,
    })).toMatchObject({
      operationalState: S.Error,
      runMode: RUN_MODE.cleaning,
      operationalError: { errorStateId: E.BrushJammed, errorStateDetails: 'Brushroll stuck' },
    })
  })

  it('maps unknown codes to UnableToCompleteOperation', () => {
    expect(toMatter({ ...DOCKED, Error_Code: 99 }).operationalError.errorStateId).toBe(E.UnableToCompleteOperation)
  })

  it('reports an empty water tank only while running', () => {
    const tank = { WaterTankInstalled: 1, Water_Tank_Empty: 1 }
    expect(toMatter({
      ...DOCKED,
      ...tank,
    }).operationalError.errorStateId).toBe(E.NoError)
    expect(toMatter({
      ...DOCKED,
      ...tank,
      DockedStatus: 0,
      Operating_Mode: 2,
    })).toMatchObject({
      operationalState: S.Error,
      operationalError: { errorStateId: E.WaterTankEmpty },
    })
  })

  it('never sets errorStateLabel', () => {
    expect(toMatter({ ...DOCKED, Error_Code: 4 }).operationalError).not.toHaveProperty('errorStateLabel')
  })
})

describe('toMatter clean mode', () => {
  it('maps power modes to clean modes, and leaves unknown ones unset', () => {
    expect(toMatter({ ...DOCKED, Power_Mode: 1 }).cleanMode).toBe(1)
    expect(toMatter({ ...DOCKED, Power_Mode: 0 }).cleanMode).toBe(2)
    expect(toMatter({ ...DOCKED, Power_Mode: 2 }).cleanMode).toBe(3)
    expect(toMatter({ ...DOCKED, Power_Mode: 7 }).cleanMode).toBeUndefined()
  })
})

describe('batteryAttributes', () => {
  it('doubles the percentage, as Matter requires', () => {
    expect(batteryAttributes({ percent: 57, charging: false }).batPercentRemaining).toBe(114)
  })

  it('sends null for an unknown battery', () => {
    expect(batteryAttributes({ charging: false }).batPercentRemaining).toBeNull()
  })

  it.each([
    [
      100,
      false,
      PowerSource.BatChargeLevel.Ok,
      PowerSource.BatChargeState.IsAtFullCharge,
    ],
    [
      50,
      true,
      PowerSource.BatChargeLevel.Ok,
      PowerSource.BatChargeState.IsCharging,
    ],
    [
      15,
      false,
      PowerSource.BatChargeLevel.Warning,
      PowerSource.BatChargeState.IsNotCharging,
    ],
    [
      5,
      false,
      PowerSource.BatChargeLevel.Critical,
      PowerSource.BatChargeState.IsNotCharging,
    ],
  ])('%i%% charging=%s', (percent, charging, level, state) => {
    expect(batteryAttributes({ percent, charging })).toMatchObject({ batChargeLevel: level, batChargeState: state })
  })
})
