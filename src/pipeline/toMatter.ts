// Pipeline 1: Shark property values -> Matter attribute state. Pure.

import type { SharkProps } from '../shark/properties.js'
import type { VacuumBattery, VacuumFault } from '../shark/readers.js'

import { PowerSource, RvcOperationalState } from 'matterbridge/matter/clusters'

import { CLEANING_MODES, OperatingModes, Properties, SystemStatus } from '../shark/properties.js'
import { isEvacuating, isJobActive, isWashingPad, readBattery, readCleaningParameters, readFault, readFlag, readOperatingMode, readPowerMode, readSystemStatus, readWaterTank } from '../shark/readers.js'
import { cleanModeForPower, MOP_CLEAN_MODE, RUN_MODE } from './modes.js'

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
 * State from `sys_st`, on firmware that reports it. Undefined when it says
 * nothing conclusive, so the caller falls back to the older signals.
 */
function stateFromSystemStatus(props: SharkProps): RvcOperationalState.OperationalState | undefined {
  const evacuating = isEvacuating(props)
  switch (readSystemStatus(props)) {
    case SystemStatus.PAUSED: return OperationalState.Paused
    case SystemStatus.STOPPED_BY_ERROR: return OperationalState.Stopped
    case SystemStatus.CLEANING: return OperationalState.Running
    case SystemStatus.RETURNING: return OperationalState.SeekingCharger
    case SystemStatus.DOCKED:
      if (evacuating) {
        return OperationalState.EmptyingDustBin
      }
      return readBattery(props).charging
        ? OperationalState.Charging
        : OperationalState.Docked
    case SystemStatus.DOCK_ACTIVITY:
      if (evacuating) {
        return OperationalState.EmptyingDustBin
      }
      if (isWashingPad(props)) {
        return OperationalState.CleaningMop
      }
      // At mission start the robot reports dock activity (pad prep) and may
      // then report nothing more until the next command: with a job set, it
      // is out cleaning.
      return isJobActive(props)
        ? OperationalState.Running
        : OperationalState.Docked
    default: return undefined
  }
}

/**
 * The operational state, in priority order. Newer firmware reports `sys_st`
 * (see {@link SystemStatus}); older firmware only has Operating_Mode,
 * DockedStatus and Charging_Status, from which "returning" and "charging on
 * dock" are inferred.
 */
export function operationalState(props: SharkProps, hasError: boolean): RvcOperationalState.OperationalState {
  if (hasError) {
    return OperationalState.Error
  }
  const fromSystemStatus = stateFromSystemStatus(props)
  if (fromSystemStatus !== undefined) {
    return fromSystemStatus
  }
  const mode = readOperatingMode(props)
  const docked = readFlag(props[Properties.DOCKED_STATUS]) === true
  if (docked) {
    if (isEvacuating(props)) {
      return OperationalState.EmptyingDustBin
    }
    return readBattery(props).charging
      ? OperationalState.Charging
      : OperationalState.Docked
  }
  if (mode !== undefined && CLEANING_MODES.includes(mode)) {
    return OperationalState.Running
  }
  switch (mode) {
    case OperatingModes.RETURN: return OperationalState.SeekingCharger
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

/**
 * The clean mode to report. On mop-capable models the mop modes are a choice
 * for the *next* clean, so while idle nothing is reported and the
 * controller's selection stands; during a clean the robot's own
 * CleaningParameters say which kind it is doing.
 */
export function reportedCleanMode(props: SharkProps, cleaning: boolean): number | undefined {
  const { mopCapable, cleanType } = readCleaningParameters(props)
  if (!mopCapable) {
    return cleanModeForPower(readPowerMode(props))
  }
  if (!cleaning) {
    return undefined
  }
  switch (cleanType) {
    case 'wet': return MOP_CLEAN_MODE.mop
    case 'deep': return MOP_CLEAN_MODE.vacuumAndMop
    default: return cleanModeForPower(readPowerMode(props))
  }
}

/**
 * Whether a mission is in progress, judged on the pre-error state so a
 * vacuum that faults mid-clean still reads as Cleaning (with Error). A trip
 * home to empty the bin or recharge before resuming is still part of the
 * mission: the job is still set, or the robot says it will resume.
 */
export function isCleaning(props: SharkProps, preliminary: RvcOperationalState.OperationalState): boolean {
  if (preliminary === OperationalState.Running || preliminary === OperationalState.Paused) {
    return true
  }
  const midMission = isJobActive(props) || readFlag(props[Properties.RECHARGING_TO_RESUME]) === true
  return midMission && (preliminary === OperationalState.SeekingCharger || preliminary === OperationalState.EmptyingDustBin || preliminary === OperationalState.CleaningMop)
}

export function toMatter(props: SharkProps): MatterState {
  const preliminary = operationalState(props, false)
  const running = preliminary === OperationalState.Running
  const error = operationalError(props, running)
  const state = operationalState(props, error.errorStateId !== ErrorState.NoError)
  const cleaning = isCleaning(props, preliminary)
  return {
    runMode: cleaning ? RUN_MODE.cleaning : RUN_MODE.idle,
    cleanMode: reportedCleanMode(props, cleaning),
    operationalState: state,
    operationalError: error,
    ...batteryAttributes(readBattery(props)),
  }
}
