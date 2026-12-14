// Derived from homebridge-sharkiq (https://github.com/homebridge-plugins/homebridge-sharkiq),
// Copyright Bubba8291 and contributors, Apache-2.0. Modified for matterbridge-sharkiq.

export const PowerModes = {
  NORMAL: 0,
  ECO: 1,
  MAX: 2,
} as const

export const OperatingModes = {
  STOP: 0,
  /**
   * Never used: a paused Shark *reports* STOP, and writing PAUSE does nothing
   * (upstream #88). Pause with STOP.
   */
  PAUSE: 1,
  START: 2,
  RETURN: 3,
  /** Mapping run. */
  EXPLORE: 4,
  /** Reported (not written) by newer firmware during a room clean. */
  ROOM_CLEAN: 6,
  /** Mop-only clean, on mop-capable models. */
  MOP: 7,
  /** Vacuum then mop, on mop-capable models. */
  VACUUM_AND_MOP: 8,
} as const

/** Operating modes that mean a clean is in progress. */
export const CLEANING_MODES: readonly number[] = [
  OperatingModes.START,
  OperatingModes.EXPLORE,
  OperatingModes.ROOM_CLEAN,
  OperatingModes.MOP,
  OperatingModes.VACUUM_AND_MOP,
]

/**
 * `sys_st` from `Operating_Mode_Ex` (mirrored in `robot_status`) on newer
 * firmware. Observed on an RV2930XEUS (and by shark2mqtt on a UR2850ZEUS).
 * On these robots `DockedStatus`/`Charging_Status` can go hours without
 * updating, so `sys_st` is the only trustworthy state.
 */
export const SystemStatus = {
  PAUSED: 4,
  STOPPED_BY_ERROR: 5,
  CLEANING: 6,
  RETURNING: 7,
  DOCKED: 13,
  /** On the dock doing something: pad prep at mission start, washing, filling, emptying. */
  DOCK_ACTIVITY: 32,
} as const

/** Property names, without the Ayla `GET_`/`SET_` prefixes. */
export const Properties = {
  AREAS_TO_CLEAN_V2: 'AreasToClean_V2',
  AREAS_TO_CLEAN_V3: 'AreasToClean_V3',
  BATTERY_CAPACITY: 'Battery_Capacity',
  CHARGING_STATUS: 'Charging_Status',
  CLEAN_COMPLETE: 'CleanComplete',
  CLEANING_PARAMETERS: 'CleaningParameters',
  CLEANING_STATISTICS: 'Cleaning_Statistics',
  DEVICE_MODEL_NUMBER: 'Device_Model_Number',
  DEVICE_SERIAL_NUMBER: 'Device_Serial_Num',
  DOCKED_STATUS: 'DockedStatus',
  ERROR_CODE: 'Error_Code',
  EVACUATING: 'Evacuating',
  /** Non-zero (observed: 270, a countdown in seconds) while the dock washes the mop pad. */
  PAD_WASH: 'pad_wash',
  /** Non-zero (observed: 40) while the dock is emptying the bin, on newer firmware. */
  EVACUATE: 'evacuate',
  EXTENDED_ERROR_CODE: 'Extended_Error_Code',
  FIND_DEVICE: 'Find_Device',
  FLOW_MODE: 'Flow_Mode',
  LOW_LIGHT_MISSION: 'LowLightMission',
  MOP_PLATE_ATTACHED: 'MopPlateAttached',
  NAV_MODULE_FW_VERSION: 'Nav_Module_FW_Version',
  OPERATING_MODE: 'Operating_Mode',
  OPERATING_MODE_EX: 'Operating_Mode_Ex',
  POWER_MODE: 'Power_Mode',
  RECHARGE_RESUME: 'Recharge_Resume',
  RECHARGING_TO_RESUME: 'RechargingToResume',
  ROBOT_FIRMWARE_VERSION: 'Robot_Firmware_Version',
  ROBOT_ROOM_LIST: 'Robot_Room_List',
  ROBOT_STATUS: 'robot_status',
  RSSI: 'RSSI',
  WATER_TANK_EMPTY: 'Water_Tank_Empty',
  WATER_TANK_INSTALLED: 'WaterTankInstalled',
} as const

export const ERROR_MESSAGES: Record<number, string> = {
  1: 'Side wheel is stuck',
  2: 'Side brush is stuck',
  3: 'Suction motor failed',
  4: 'Brushroll stuck',
  5: 'Side wheel is stuck (2)',
  6: 'Bumper is stuck',
  7: 'Cliff sensor is blocked',
  8: 'Battery power is low',
  9: 'No Dustbin',
  10: 'Fall sensor is blocked',
  11: 'Front wheel is stuck',
  13: 'Switched off',
  14: 'Magnetic strip error',
  16: 'Top bumper is stuck',
  18: 'Wheel encoder error',
}

/** Raw property values for one vacuum, keyed by property name. */
export type SharkProps = Readonly<Record<string, unknown>>
