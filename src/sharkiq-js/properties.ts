// Power Modes ENUM
const PowerModes = {
  ECO: 1,
  NORMAL: 0,
  MAX: 2,
}

// Operating Modes ENUM
const OperatingModes = {
  STOP: 0,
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
}

// Operating modes that mean a clean is in progress
const CLEANING_MODES: readonly number[] = [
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
const SystemStatus = {
  PAUSED: 4,
  STOPPED_BY_ERROR: 5,
  CLEANING: 6,
  RETURNING: 7,
  DOCKED: 13,
  /** On the dock doing something: pad prep at mission start, washing, filling, emptying. */
  DOCK_ACTIVITY: 32,
}

// Common properties for Vacuum ENUM
const Properties = {
  AREAS_TO_CLEAN: 'AreasToClean_V2',
  AREAS_TO_CLEAN_V3: 'AreasToClean_V3',
  BATTERY_CAPACITY: 'Battery_Capacity',
  CHARGING_STATUS: 'Charging_Status',
  CLEAN_COMPLETE: 'CleanComplete',
  CLEANING_PARAMETERS: 'CleaningParameters',
  CLEANING_STATISTICS: 'Cleaning_Statistics',
  DOCKED_STATUS: 'DockedStatus',
  ERROR_CODE: 'Error_Code',
  EVACUATING: 'Evacuating',
  /** Non-zero (observed: 40) while the dock is emptying the bin, on newer firmware. */
  EVACUATE: 'evacuate',
  /** Non-zero (observed: 270, a countdown in seconds) while the dock washes the mop pad. */
  PAD_WASH: 'pad_wash',
  EXTENDED_ERROR_CODE: 'Extended_Error_Code',
  FIND_DEVICE: 'Find_Device',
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
  DEVICE_MODEL_NUMBER: 'Device_Model_Number',
  DEVICE_SERIAL_NUMBER: 'Device_Serial_Num',
  WATER_TANK_EMPTY: 'Water_Tank_Empty',
  WATER_TANK_INSTALLED: 'WaterTankInstalled',
}

// Error messages enum
const ERROR_MESSAGES = {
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

export { CLEANING_MODES, ERROR_MESSAGES, OperatingModes, PowerModes, Properties, SystemStatus }
