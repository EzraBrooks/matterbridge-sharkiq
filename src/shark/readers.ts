// Derived from homebridge-sharkiq (https://github.com/homebridge-plugins/homebridge-sharkiq),
// Copyright Bubba8291 and contributors, Apache-2.0. Modified for matterbridge-sharkiq:
// pure readers over a raw property record, independent of any device class.
//
// These normalise what the Shark APIs report (numbers, strings, booleans, or
// nothing at all depending on model and API) into typed values. They know
// nothing about Matter.

import type { SharkProps } from './properties.js'

import { ERROR_MESSAGES, OperatingModes, PowerModes, Properties } from './properties.js'

/** A number the API may report as a number or a numeric string. */
export function readNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw)
      ? raw
      : undefined
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number.parseInt(raw, 10)
    return Number.isFinite(parsed)
      ? parsed
      : undefined
  }
  return undefined
}

/**
 * A flag the API may report as a boolean, 0/1, or those as strings. Undefined
 * when not reported at all, which is different from reporting false.
 */
export function readFlag(raw: unknown): boolean | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined
  }
  if (typeof raw === 'boolean') {
    return raw
  }
  return raw === 1 || raw === '1' || String(raw).toLowerCase() === 'true'
}

export type OperatingMode = typeof OperatingModes[keyof typeof OperatingModes]
export type PowerMode = typeof PowerModes[keyof typeof PowerModes]

export function readOperatingMode(props: SharkProps): OperatingMode | undefined {
  const mode = readNumber(props[Properties.OPERATING_MODE])
  return (Object.values(OperatingModes) as number[]).includes(mode as number)
    ? mode as OperatingMode
    : undefined
}

export function readPowerMode(props: SharkProps): PowerMode | undefined {
  const mode = readNumber(props[Properties.POWER_MODE])
  return (Object.values(PowerModes) as number[]).includes(mode as number)
    ? mode as PowerMode
    : undefined
}

/**
 * A SharkNinja account holds every appliance the brand makes; a Ninja grill
 * turned up next to a vacuum upstream (#85). Every vacuum reports
 * `Operating_Mode`, so a device without it cannot be driven as one.
 */
export function isVacuum(props: SharkProps): boolean {
  return props[Properties.OPERATING_MODE] !== undefined
}

export interface VacuumBattery {
  /** 0-100, or undefined when not reported. */
  percent?: number
  charging: boolean
}

export function readBattery(props: SharkProps): VacuumBattery {
  const parsed = readNumber(props[Properties.BATTERY_CAPACITY])
  return {
    percent: parsed === undefined
      ? undefined
      : Math.max(0, Math.min(100, Math.round(parsed))),
    charging: readFlag(props[Properties.CHARGING_STATUS]) === true,
  }
}

/** A fault the vacuum is reporting. */
export interface VacuumFault {
  code: number
  /** `Extended_Error_Code`, when given. Meaning not yet known. */
  extendedCode?: number
  message: string
}

/**
 * The fault the vacuum is reporting, if any. Code 0 (or none) means no fault.
 * Unknown codes are still reported, with the number in the message.
 */
export function readFault(props: SharkProps): VacuumFault | undefined {
  const code = readNumber(props[Properties.ERROR_CODE])
  if (code === undefined || code === 0) {
    return undefined
  }
  const extended = readNumber(props[Properties.EXTENDED_ERROR_CODE])
  const extendedCode = extended === undefined || extended === 0
    ? undefined
    : extended
  const message = ERROR_MESSAGES[code]
    ?? `Unknown error (code ${code}${extendedCode === undefined
      ? ''
      : `, extended ${extendedCode}`})`
  return {
    code,
    ...(extendedCode === undefined
      ? {}
      : { extendedCode }),
    message,
  }
}

export interface WaterTank {
  installed?: boolean
  empty?: boolean
  /** Installed but out of water: the only combination worth warning about. */
  needsRefill: boolean
}

export function readWaterTank(props: SharkProps): WaterTank {
  const installed = readFlag(props[Properties.WATER_TANK_INSTALLED])
  const empty = readFlag(props[Properties.WATER_TANK_EMPTY])
  return { installed, empty, needsRefill: installed === true && empty === true }
}

/** Model and serial from `Device_Serial_Num` ("<model> <serial>"), when reported. */
export function readModelAndSerial(props: SharkProps): { model?: string, serial?: string } {
  const raw = props[Properties.DEVICE_SERIAL_NUMBER]
  const [fromSerialModel, serial] = typeof raw === 'string'
    ? raw.trim().split(/\s+/)
    : []
  // Device_Model_Number is space-padded ("RV2820VEUS      ").
  const modelNumber = props[Properties.DEVICE_MODEL_NUMBER]
  const model = typeof modelNumber === 'string' && modelNumber.trim() !== ''
    ? modelNumber.trim()
    : fromSerialModel || undefined
  return {
    ...(model
      ? { model }
      : {}),
    ...(serial
      ? { serial }
      : {}),
  }
}

/**
 * `sys_st` on newer firmware: from `Operating_Mode_Ex` (a JSON string like
 * `{"operating_mode":6,"sys_st":6}`), else `robot_status`. Undefined on older
 * firmware, where `robot_status` is absent or stuck at 0.
 */
export function readSystemStatus(props: SharkProps): number | undefined {
  const ex = props[Properties.OPERATING_MODE_EX]
  if (typeof ex === 'string' && ex.trim().startsWith('{')) {
    try {
      const status = readNumber((JSON.parse(ex) as { sys_st?: unknown }).sys_st)
      if (status !== undefined) {
        return status
      }
    } catch {}
  }
  if (ex === undefined) {
    return undefined
  }
  const status = readNumber(props[Properties.ROBOT_STATUS])
  return status === 0
    ? undefined
    : status
}

/** Whether `AreasToClean_V3` holds a job (as opposed to the idle placeholder `*`). */
export function isJobActive(props: SharkProps): boolean {
  const raw = props[Properties.AREAS_TO_CLEAN_V3]
  if (typeof raw !== 'string' || !raw.trim().startsWith('{')) {
    return false
  }
  try {
    const job = JSON.parse(raw) as { areas_to_clean?: Record<string, unknown> }
    return job.areas_to_clean !== undefined && Object.keys(job.areas_to_clean).length > 0
  } catch {
    return false
  }
}

export function readFirmwareVersion(props: SharkProps): string | undefined {
  const raw = props[Properties.ROBOT_FIRMWARE_VERSION]
  return typeof raw === 'string' && raw.trim() !== ''
    ? raw.trim()
    : undefined
}

export type CleanType = 'dry' | 'wet' | 'deep'

/**
 * Mop-capable models report `CleaningParameters` as a JSON string such as
 * `{"Wet":0,"Dry":1,"Deep":0,"CleanStage":1}`; vacuum-only models report an
 * empty string. "Deep" is the app's vacuum-then-mop.
 */
export function readCleaningParameters(props: SharkProps): { mopCapable: boolean, cleanType?: CleanType } {
  const raw = props[Properties.CLEANING_PARAMETERS]
  if (typeof raw !== 'string' || !raw.trim().startsWith('{')) {
    return { mopCapable: false }
  }
  try {
    const params = JSON.parse(raw) as Record<string, unknown>
    const cleanType: CleanType | undefined = readFlag(params.Deep)
      ? 'deep'
      : readFlag(params.Wet)
        ? 'wet'
        : readFlag(params.Dry)
          ? 'dry'
          : undefined
    return {
      mopCapable: true,
      ...(cleanType
        ? { cleanType }
        : {}),
    }
  } catch {
    return { mopCapable: false }
  }
}

/**
 * Whether the dock is emptying the bin. `Evacuating` is unreliable on newer
 * firmware: on the RV2930 it was true while *returning* to empty mid-mission,
 * and stayed false through the end-of-mission emptying, while `evacuate` read
 * 40 during both emptyings and 0 otherwise.
 */
export function isEvacuating(props: SharkProps): boolean {
  const evacuate = readNumber(props[Properties.EVACUATE])
  if (evacuate !== undefined) {
    return evacuate > 0
  }
  return readFlag(props[Properties.EVACUATING]) === true
}

/** Whether the dock is washing the mop pad (`pad_wash` > 0; observed for ~4.5 min after a mop clean). */
export function isWashingPad(props: SharkProps): boolean {
  return (readNumber(props[Properties.PAD_WASH]) ?? 0) > 0
}
