// Pipeline 1: Shark property values -> Matter attribute state. Pure.

import type { SharkProps } from '../shark/properties.js'
import type { VacuumBattery, VacuumFault } from '../shark/readers.js'

import { PowerSource, RvcOperationalState } from 'matterbridge/matter/clusters'

import { OperatingModes, Properties } from '../shark/properties.js'
import { readBattery, readFault, readFlag, readOperatingMode, readPowerMode, readWaterTank } from '../shark/readers.js'
import { cleanModeForPower, RUN_MODE } from './modes.js'

const { OperationalState, ErrorState } = RvcOperationalState

export interface MatterState {
  runMode: number
  /** Undefined when the vacuum has not reported a known power mode. */
  cleanMode?: number
  operationalState: RvcOperationalState.OperationalState
  operationalError: { errorStateId: number, errorStateDetails?: string }
  batPercentRemaining: number | null
  batChargeLevel: PowerSource.BatChargeLevel
  batChargeState: PowerSource.BatChargeState
}

/** Shark error codes mapped onto Matter error states; others -> UnableToCompleteOperation. */
const ERROR_STATE_BY_CODE: Record<number, RvcOperationalState.ErrorState> = {
  1: ErrorState.WheelsJammed, // Side wheel is stuck
  2: ErrorState.BrushJammed, // Side brush is stuck
  3: ErrorState.UnableToCompleteOperation, // Suction motor failed
  4: ErrorState.BrushJammed, // Brushroll stuck
  5: ErrorState.WheelsJammed, // Side wheel is stuck (2)
  6: ErrorState.Stuck, // Bumper is stuck
  7: ErrorState.NavigationSensorObscured, // Cliff sensor is blocked
  8: ErrorState.LowBattery, // Battery power is low
  9: ErrorState.DustBinMissing, // No Dustbin
  10: ErrorState.NavigationSensorObscured, // Fall sensor is blocked
  11: ErrorState.WheelsJammed, // Front wheel is stuck
  13: ErrorState.UnableToStartOrResume, // Switched off
  14: ErrorState.UnableToCompleteOperation, // Magnetic strip error
  16: ErrorState.Stuck, // Top bumper is stuck
  18: ErrorState.WheelsJammed, // Wheel encoder error
}

export function errorStateForFault(fault: VacuumFault): RvcOperationalState.ErrorState {
  return ERROR_STATE_BY_CODE[fault.code] ?? ErrorState.UnableToCompleteOperation
}

/**
 * Setting a non-NoError operationalError forces matter.js into the Error
 * state, so only report conditions that actually stop the vacuum. An empty
 * water tank only counts while running - otherwise every docked mop-capable
 * vacuum would sit in Error.
 *
 * errorStateLabel is never set: it is only legal on manufacturer-specific ids
 * and matter.js rejects it on standard ones (upstream #83).
 */
export function operationalError(props: SharkProps, running: boolean): MatterState['operationalError'] {
  const fault = readFault(props)
  if (fault) {
    return {
      errorStateId: errorStateForFault(fault),
      errorStateDetails: fault.message,
    }
  }
  if (running && readWaterTank(props).needsRefill) {
    return { errorStateId: ErrorState.WaterTankEmpty, errorStateDetails: 'Water tank is empty' }
  }
  return { errorStateId: ErrorState.NoError }
}

/**
 * The operational state, in priority order. Shark reports no explicit
 * "returning" or "charging on dock" states; they are inferred from
 * Operating_Mode, DockedStatus and Charging_Status.
 */
export function operationalState(props: SharkProps, hasError: boolean): RvcOperationalState.OperationalState {
  const mode = readOperatingMode(props)
  const docked = readFlag(props[Properties.DOCKED_STATUS]) === true
  if (hasError) {
    return OperationalState.Error
  }
  if (docked) {
    if (readFlag(props[Properties.EVACUATING]) === true) {
      return OperationalState.EmptyingDustBin
    }
    return readBattery(props).charging
      ? OperationalState.Charging
      : OperationalState.Docked
  }
  switch (mode) {
    case OperatingModes.RETURN: return OperationalState.SeekingCharger
    case OperatingModes.START: return OperationalState.Running
    // A paused Shark reports STOP (upstream #88).
    case OperatingModes.STOP: return OperationalState.Paused
    default: return OperationalState.Stopped
  }
}

const BATTERY_WARNING_BELOW = 20
const BATTERY_CRITICAL_BELOW = 10

export function batteryAttributes(battery: VacuumBattery): Pick<MatterState, 'batPercentRemaining' | 'batChargeLevel' | 'batChargeState'> {
  const { percent, charging } = battery
  let batChargeLevel = PowerSource.BatChargeLevel.Ok
  if (percent !== undefined && percent < BATTERY_CRITICAL_BELOW) {
    batChargeLevel = PowerSource.BatChargeLevel.Critical
  } else if (percent !== undefined && percent < BATTERY_WARNING_BELOW) {
    batChargeLevel = PowerSource.BatChargeLevel.Warning
  }
  return {
    // Matter's batPercentRemaining is in half-percent units: 100% is 200.
    batPercentRemaining: percent === undefined
      ? null
      : percent * 2,
    batChargeLevel,
    batChargeState: charging
      ? PowerSource.BatChargeState.IsCharging
      : percent === 100
        ? PowerSource.BatChargeState.IsAtFullCharge
        : PowerSource.BatChargeState.IsNotCharging,
  }
}

export function toMatter(props: SharkProps): MatterState {
  const preliminary = operationalState(props, false)
  const running = preliminary === OperationalState.Running
  const error = operationalError(props, running)
  const state = operationalState(props, error.errorStateId !== ErrorState.NoError)
  // Judged on the pre-error state, so a vacuum that faults mid-clean still
  // reads as Cleaning (with Error) rather than Idle.
  const cleaning = preliminary === OperationalState.Running || preliminary === OperationalState.Paused
  return {
    runMode: cleaning ? RUN_MODE.cleaning : RUN_MODE.idle,
    cleanMode: cleanModeForPower(readPowerMode(props)),
    operationalState: state,
    operationalError: error,
    ...batteryAttributes(readBattery(props)),
  }
}
