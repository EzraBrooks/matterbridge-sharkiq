// Modified for matterbridge-sharkiq: the SharkIqVacuum class is now a plain
// record with module functions.

import type { AylaApi } from './ayla_api.js'
import type { SkegoxApi } from './skegox_api.js'

import { Buffer, transcode } from 'node:buffer'

import { safeJsonParse } from '../utils.js'
import { attempt_refresh, get_auth_header, makeRequest } from './ayla_api.js'
import { global_vars } from './const.js'
import { CLEANING_MODES, ERROR_MESSAGES, OperatingModes, PowerModes, Properties, SystemStatus } from './properties.js'
import { available, describeState, getMard, getPropertyValues, setProperty } from './skegox_api.js'

// Strip text from property name
function _clean_property_name(raw_property_name: string): string {
  const check_for = ['SET_', 'GET_']
  if (check_for.some(v => raw_property_name.slice(0, 4).toUpperCase().includes(v))) {
    return raw_property_name.slice(4)
  } else {
    return raw_property_name
  }
}

const ERROR_DELAY = 10000
export const TIMEOUT_DELAY = 30000
/**
 * Describe whether a vacuum reports a room list, for the debug log.
 *
 * Room-specific cleaning (#41) depends entirely on the vacuum publishing
 * `Robot_Room_List`, and that varies by model and by which API the vacuum is
 * live on. This states it directly rather than leaving a reporter to infer it.
 *
 * ⚠️ It exists because the plugin used to log only a property *count* ("Read 77
 * properties"). Asked to look for a room list, a reporter on #41 could not have
 * found one either way — an absent list and an unlogged one looked identical,
 * and a whole round trip was spent finding that out.
 *
 * The raw value is `mapIdentifier:room1:room2:...`.
 */
export function describeRoomList(raw: unknown): string {
  const label = `Room list (${Properties.ROBOT_ROOM_LIST})`
  if (typeof raw !== 'string' || raw === '') {
    return `${label}: not reported by this vacuum, so room-specific cleaning is not available on it.`
  }
  const [identifier, ...rooms] = raw.split(':')
  if (rooms.length === 0) {
    return `${label}: map "${identifier}" reported, but no rooms in it.`
  }
  return `${label}: map "${identifier}" with ${rooms.length} room(s): ${rooms.join(', ')}`
}

/**
 * The three generations of the "which areas to clean" property, oldest first.
 *
 * A vacuum can report all three (#41). The plugin writes
 * {@link Properties.AREAS_TO_CLEAN}, which is V2, but that was chosen before V3
 * existed, and a property *list* cannot tell us which one a given firmware acts
 * on. Logging all three lets a reporter start a single-room clean from the
 * SharkClean app and show us which one the app populates.
 */
export const AREA_FILTER_PROPERTIES = ['Areas_To_Clean', 'AreasToClean_V2', 'AreasToClean_V3'] as const

/**
 * Render one area-filter value for the debug log.
 *
 * The encoded form is a length-prefixed room list carrying control bytes, so it
 * is shown as hex with a printable rendering beside it rather than dumped raw
 * into the log.
 */
export function describeAreaFilter(name: string, raw: unknown): string {
  if (raw === undefined) {
    return `${name}: not reported`
  }
  if (raw === null || raw === '') {
    return `${name}: empty`
  }
  const text = String(raw)
  const hex = Buffer.from(text, 'latin1').toString('hex')
  const printable = text.replace(/[^\x20-\x7E]/g, '.')
  return `${name}: ${text.length} byte(s) hex=${hex} printable="${printable}"`
}

/**
 * Options for a V3 room clean, with the defaults observed on a real vacuum.
 *
 * ⚠️ Every value here came from ONE device (RV2800AF-UK, #41) doing one clean.
 * They are what the SharkClean app sent, not a documented default, so they are
 * settings rather than constants.
 */
export interface RoomCleanOptions {
  /**
   * Key inside `areas_to_clean`. The observed value was `UltraClean`, which is
   * what that app calls "Matrix Clean". Other models may name it differently.
   */
  mode?: string
  /** Number of passes. Observed: 2. */
  cleanCount?: number
  /** `dry` to vacuum, and presumably `wet`/`mop` on models that mop. Observed: `dry`. */
  cleanType?: string
}

/**
 * The two room-clean presets the SharkClean app offers, captured from a real
 * vacuum (#41). Selecting a room in the app gives "Clean" and "Matrix Clean",
 * and they differ in the mode key AND the pass count:
 *
 * ```
 * Clean         {"areas_to_clean":{"UserRoom":["Kitchen"]},"clean_count":1,...}
 * Matrix Clean  {"areas_to_clean":{"UltraClean":["Kitchen"]},"clean_count":2,...}
 * ```
 *
 * ⚠️ `UltraClean` was the first value seen, and was briefly the default — which
 * silently made every HomeKit room clean a two-pass Matrix Clean. A plain clean
 * is `UserRoom` with one pass.
 */
export const ROOM_CLEAN_PRESETS = {
  standard: { mode: 'UserRoom', cleanCount: 1, cleanType: 'dry' },
  matrix: { mode: 'UltraClean', cleanCount: 2, cleanType: 'dry' },
} as const satisfies Record<string, Required<RoomCleanOptions>>

/** A plain clean, matching the app's "Clean" button rather than "Matrix Clean". */
export const ROOM_CLEAN_DEFAULTS: Required<RoomCleanOptions> = ROOM_CLEAN_PRESETS.standard

/**
 * Build the V3 area filter: plain JSON, unlike V2's length-prefixed binary blob.
 *
 * Reproduced from a capture in #41 — a Kitchen clean started from the app sent:
 *
 * ```json
 * {"areas_to_clean":{"UltraClean":["Kitchen"]},"clean_count":2,"floor_id":"6ABE3ECC","cleantype":"dry"}
 * ```
 *
 * Key order matches that payload. It should not matter to a JSON parser, but
 * this is reverse-engineered from one sample and there is no upside to differing.
 *
 * `floorId` is the map identifier from `Robot_Room_List`, so no extra lookup is
 * needed — the room list already carries it.
 */
export function encodeRoomListV3(rooms: string[], floorId: string, options: RoomCleanOptions = {}): string {
  const { mode, cleanCount, cleanType } = {
    ...ROOM_CLEAN_DEFAULTS,
    ...options,
  }
  return JSON.stringify({
    areas_to_clean: { [mode]: rooms },
    clean_count: cleanCount,
    floor_id: floorId,
    cleantype: cleanType,
  })
}

/**
 * Which area-filter property to write for this vacuum.
 *
 * A vacuum that reports V3 is on the newer scheme and ignores V2 — confirmed in
 * #41, where V2 stayed at `*` for the whole of a room clean while V3 carried the
 * request. Older vacuums never report V3, so they keep the V2 binary path.
 */
export function chooseAreaFilterProperty(propertyValues: Record<string, unknown> | undefined): 'AreasToClean_V2' | 'AreasToClean_V3' {
  return propertyValues?.AreasToClean_V3 === undefined
    ? 'AreasToClean_V2'
    : 'AreasToClean_V3'
}

/** One entry of the Matter ServiceArea cluster's `supportedAreas`. */
/** A vacuum's rooms: the ids it uses in area filters, and the names the user gave them. */
export interface RoomMap {
  /** Map identifier ("floor id"). */
  identifier: string
  /** The robot's own room ids ("AZ_1", or the name on older maps); sent back in area filters. */
  rooms: string[]
  /** The names from the SharkClean app, in the same order. */
  names: string[]
}

interface MardArea {
  robot_room_name?: string
  user_room_name?: string
  area_meta_data?: string
}

/**
 * Parse a MARD (map area definition) file: the current map's rooms with
 * their app names. Areas whose metadata is not `UserRoom:...` (no-go zones
 * and the like) are skipped. Undefined if it has no rooms.
 *
 * `Robot_Room_List` on newer firmware lists internal ids ("AZ_1") and only
 * some rooms - the RV2930 test robot reports two of its six - so the MARD
 * file is what the SharkClean app itself uses.
 */
export function parseMard(raw: unknown): RoomMap | undefined {
  const mard = raw as { floor_id?: unknown, areas?: MardArea[] } | null
  if (!mard || typeof mard.floor_id !== 'string' || !Array.isArray(mard.areas)) {
    return undefined
  }
  const rooms = mard.areas
    .filter(area => typeof area.area_meta_data === 'string' && area.area_meta_data.startsWith('UserRoom:'))
    .map((area) => {
      const id = area.robot_room_name || area.area_meta_data!.slice('UserRoom:'.length)
      return { id, name: area.user_room_name?.trim() || id }
    })
    .filter(room => room.id !== '')
  return rooms.length === 0
    ? undefined
    : {
        identifier: mard.floor_id,
        rooms: rooms.map(room => room.id),
        names: rooms.map(room => room.name),
      }
}

export interface MatterSupportedArea {
  areaId: number
  mapId: number | null
  areaInfo: {
    locationInfo: { locationName: string, floorNumber: number | null, areaType: number | null }
    landmarkInfo: null
  }
}

/**
 * A stable, non-zero uint31 area id for a room (FNV-1a over the robot's room
 * id). Ids that were list positions pointed at a different room after the
 * user deleted or reordered rooms in the SharkClean app, silently retargeting
 * a controller's saved selections. The robot's room id ("AZ_1") survives a
 * rename too.
 */
export function areaIdForRoom(room: string): number {
  let hash = 0x811C9DC5
  for (const char of room) {
    hash ^= char.codePointAt(0)!
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return (hash & 0x7FFFFFFF) || 1
}

/** Area ids for a room list, one each; a rare hash collision moves to the next free id. */
function areaIdsForRooms(rooms: string[]): number[] {
  const used = new Set<number>()
  return rooms.map((room) => {
    let id = areaIdForRoom(room)
    while (used.has(id)) {
      id = (id % 0x7FFFFFFF) + 1
    }
    used.add(id)
    return id
  })
}

/**
 * Turn the vacuum's room list into Matter `supportedAreas`, with ids from
 * {@link areaIdForRoom}. Ids are never 0, which some controllers treat as
 * "unset".
 */
export function buildSupportedAreas(rooms: string[], names: string[] = rooms): MatterSupportedArea[] {
  const ids = areaIdsForRooms(rooms)
  return rooms.map((room, index) => ({
    areaId: ids[index],
    mapId: null,
    areaInfo: {
      locationInfo: { locationName: names[index] || room, floorNumber: null, areaType: null },
      landmarkInfo: null,
    },
  }))
}

/** The full ServiceArea cluster state, as matter.js requires it. */
export interface MatterServiceAreaCluster {
  supportedAreas: MatterSupportedArea[]
  /**
   * ⚠️ MUST be present, even when empty. matter.js's `ServiceAreaServer` calls
   * `maps.length` on it unguarded during initialize, so leaving it out throws
   * "Cannot read properties of undefined (reading 'length')", the behaviour
   * fails to initialise, and the WHOLE endpoint is rolled back - the vacuum
   * shows as No Response in Home. Shipped exactly that in 1.6.2-beta.4 (#41).
   */
  supportedMaps: never[]
  selectedAreas: number[]
}

/**
 * Build the ServiceArea cluster state for a vacuum's rooms.
 *
 * One function, so what the tests check is the same object the platform hands to
 * Matter. Testing only the pieces is what let the missing `supportedMaps`
 * through: `buildSupportedAreas` was well covered, and the bug was in the object
 * around it.
 *
 * An empty `supportedMaps` obliges every area to carry `mapId: null`, which
 * matter.js enforces too, so the two must change together.
 */
export function buildServiceAreaCluster(rooms: string[], names: string[] = rooms): MatterServiceAreaCluster {
  return {
    supportedAreas: buildSupportedAreas(rooms, names),
    supportedMaps: [],
    selectedAreas: [],
  }
}

/**
 * Map the area ids a controller selected back to the room names the vacuum wants.
 *
 * Unknown ids are dropped rather than throwing: a stale selection left over from
 * a renamed map should clean the rooms it still recognises, not fail outright.
 * An empty result means "no recognised rooms", which callers must treat as a
 * whole-house clean rather than an empty area filter — writing an empty filter is
 * what stopped the vacuum leaving the dock in #68.
 */
export function areaIdsToRoomNames(areaIds: number[], rooms: string[]): string[] {
  const ids = areaIdsForRooms(rooms)
  return areaIds
    .map(id => rooms[ids.indexOf(id)])
    .filter((name): name is string => typeof name === 'string')
}

/**
 * Battery and charging state, normalised from what the vacuum reports (#88).
 *
 * The vacuum publishes `Battery_Capacity` as a plain percentage and
 * `Charging_Status` as a flag. Neither reached HomeKit on either protocol
 * before this.
 */
export interface VacuumBattery {
  /** 0-100, or undefined when the vacuum has not reported one */
  percent?: number
  charging: boolean
  /** Matter's batChargeLevel: 0 Ok, 1 Warning, 2 Critical */
  chargeLevel: 0 | 1 | 2
  low: boolean
}

/** Below this the battery is reported as low on HAP and Warning on Matter. */
export const BATTERY_LOW_THRESHOLD = 20
/** Below this Matter reports Critical. */
export const BATTERY_CRITICAL_THRESHOLD = 10

export function readVacuumBattery(rawPercent: unknown, rawCharging: unknown): VacuumBattery {
  const parsed = typeof rawPercent === 'number'
    ? rawPercent
    : Number.parseInt(String(rawPercent ?? ''), 10)
  const percent = Number.isFinite(parsed)
    ? Math.max(0, Math.min(100, Math.round(parsed)))
    : undefined
  // Charging_Status is 1/0 on this API, but a boolean is cheap to tolerate.
  const charging = rawCharging === true || rawCharging === 1 || String(rawCharging) === '1'

  let chargeLevel: 0 | 1 | 2 = 0
  if (percent !== undefined) {
    if (percent < BATTERY_CRITICAL_THRESHOLD) {
      chargeLevel = 2
    } else if (percent < BATTERY_LOW_THRESHOLD) {
      chargeLevel = 1
    }
  }

  return {
    percent,
    charging,
    chargeLevel,
    low: percent !== undefined && percent < BATTERY_LOW_THRESHOLD,
  }
}

/**
 * The Matter PowerSource cluster state for a battery reading.
 *
 * ⚠️ `batPercentRemaining` is DOUBLE the percentage - 100% is 200, not 100.
 * Homebridge's own note says so (`clusterTypes.ts:337`). Sending the plain
 * percentage would report every battery at half its real charge.
 */
export function matterPowerSourceState(battery: VacuumBattery): Record<string, unknown> {
  return {
    status: 1, // Active
    order: 0,
    description: 'Battery',
    batPresent: true,
    batPercentRemaining: battery.percent === undefined
      ? null
      : battery.percent * 2,
    batChargeLevel: battery.chargeLevel,
    batReplacementNeeded: false,
    batReplaceability: 0, // NotReplaceable
    // 0 Unknown, 1 IsCharging, 2 IsAtFullCharge, 3 IsNotCharging
    batChargeState: battery.charging
      ? 1
      : (battery.percent === 100
          ? 2
          : 3),
    // ⚠️ Mandatory for a rechargeable power source, and matter.js defaults it to
    // FALSE if you leave it out - which claims the vacuum stops working the
    // moment it is on the dock. A Shark runs perfectly well from a part charge,
    // and Home showed no battery at all while it was docked and charging (#88).
    batFunctionalWhileCharging: true,
  }
}

/**
 * Matter mode tag numbers used by the clean modes below.
 *
 * ⚠️ These are spec values, not guesses. `@matter` is not a runtime dependency
 * of this plugin, so they cannot be imported here — instead every one of them is
 * asserted against `@matter/types`' own enums in `battery.test.ts`, which fails
 * if a number here drifts from the spec.
 */
export const MODE_TAG = {
  auto: 0, // ModeBase.ModeTag.Auto
  lowEnergy: 4, // ModeBase.ModeTag.LowEnergy
  max: 7, // ModeBase.ModeTag.Max
  vacuum: 16385, // RvcCleanMode.ModeTag.Vacuum
  mop: 16386, // RvcCleanMode.ModeTag.Mop
} as const

/**
 * The vacuum's suction levels, as Matter clean modes (#88).
 *
 * Mode numbers are the vacuum's own `PowerModes` values so the two cannot drift.
 *
 * ⚠️ **At least one mode must carry the `vacuum` tag** (or `mop`). Without it
 * matter.js throws "Provided supportedModes need to include at least Vacuum or
 * Mop mode tag", the behaviour fails to initialise, and the *whole endpoint*
 * rolls back — the vacuum shows as No Response in Home. Every mode carries it
 * here, and the tests restate the rule.
 *
 * ⚠️ **Every mode needs a descriptive tag as well as `vacuum`.** `Normal` first
 * shipped with only the `vacuum` tag, on the reasoning that `auto` means "the
 * device chooses" and this is a fixed suction level. Home then listed only
 * "Max" and "Energy Saving" — it names modes from the standard tags, so a mode
 * carrying nothing but `vacuum` has nothing to be called and drops out of the
 * picker. Spec purity lost to being usable.
 */
export const MATTER_CLEAN_MODES = [
  {
    label: 'Eco',
    mode: 1,
    modeTags: [
      { value: MODE_TAG.vacuum },
      { value: MODE_TAG.lowEnergy },
    ],
  }, // PowerModes.ECO
  {
    label: 'Normal',
    mode: 0,
    modeTags: [
      { value: MODE_TAG.vacuum },
      { value: MODE_TAG.auto },
    ],
  }, // PowerModes.NORMAL
  {
    label: 'Max',
    mode: 2,
    modeTags: [
      { value: MODE_TAG.vacuum },
      { value: MODE_TAG.max },
    ],
  }, // PowerModes.MAX
] as const

/** Whether a mode number a controller sent is one this vacuum actually has. */
export function isKnownCleanMode(mode: number): boolean {
  return MATTER_CLEAN_MODES.some(m => m.mode === mode)
}

/**
 * Extra clean modes on mop-capable models. They have no vacuum setting of
 * their own: selecting one writes nothing, and it applies when the next
 * clean starts (see {@link clean_rooms}).
 */
export const MOP_CLEAN_MODE = { mop: 3, vacuumAndMop: 4 } as const

export const MATTER_MOP_CLEAN_MODES = [
  {
    label: 'Mop',
    mode: MOP_CLEAN_MODE.mop,
    modeTags: [
      { value: MODE_TAG.mop },
    ],
  },
  {
    // Shark vacuums the area first and then mops it, which Matter's
    // VacuumThenMop tag describes exactly. Apple Home, however, groups clean
    // modes by tag set and only offers [Vacuum, Mop] as a selectable
    // "Vacuum & Mop"; with VacuumThenMop in the set, the entry shows but
    // can't be chosen (same as matterbridge-roomba). So: Apple-compatible
    // tags, and the accurate label for controllers that display labels.
    label: 'Vacuum then Mop',
    mode: MOP_CLEAN_MODE.vacuumAndMop,
    modeTags: [
      { value: MODE_TAG.vacuum },
      { value: MODE_TAG.mop },
    ],
  },
] as const

export function isMopCleanMode(mode: number | undefined): boolean {
  return MATTER_MOP_CLEAN_MODES.some(m => m.mode === mode)
}

/** What a clean does: `wet` mops, `deep` vacuums then mops. The values are Shark's own. */
export type CleanType = 'dry' | 'wet' | 'deep'

/** The kind of clean a Matter clean mode asks for. */
export function cleanTypeForMode(mode: number | undefined): CleanType {
  switch (mode) {
    case MOP_CLEAN_MODE.mop: return 'wet'
    case MOP_CLEAN_MODE.vacuumAndMop: return 'deep'
    default: return 'dry'
  }
}

/**
 * Mop-capable models report `CleaningParameters` as a JSON string such as
 * `{"Wet":0,"Dry":1,"Deep":0,"CleanStage":1}`; vacuum-only models report an
 * empty string. "Deep" is the app's vacuum-then-mop.
 */
export function readCleaningParameters(raw: unknown): { mopCapable: boolean, cleanType?: CleanType } {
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
 * The operating mode this vacuum actually uses for "paused" (#88).
 *
 * ⚠️ **It is `STOP`, not `PAUSE`.** Despite the name, `OperatingModes.PAUSE` (1)
 * is a value this vacuum uses in neither direction: a paused Shark *reports*
 * `STOP`, and writing `PAUSE` to it does nothing at all. The HAP path has always
 * paused with `STOP`, and the Matter polling loop already reads `STOP` as
 * Matter's Paused state — only the Matter pause/resume handlers disagreed, so
 * Home showed "Paused" while the vacuum carried on cleaning.
 *
 * Everything that pauses, resumes, or tests for paused uses this, so the read
 * and write sides cannot drift apart again.
 */
export const PAUSED_OPERATING_MODE = OperatingModes.STOP

/**
 * Matter `RvcOperationalState` error state IDs, from the spec (#88).
 *
 * As with `MODE_TAG`, `@matter` is not a runtime dependency so these cannot be
 * imported; every one is asserted against matter's own enum in `status.test.ts`.
 */
export const MATTER_ERROR_STATE = {
  noError: 0,
  unableToStartOrResume: 1,
  unableToCompleteOperation: 2,
  stuck: 65,
  dustBinMissing: 66,
  waterTankEmpty: 68,
  lowBattery: 72,
  wheelsJammed: 76,
  brushJammed: 77,
  navigationSensorObscured: 78,
} as const

/**
 * The vacuum's own error codes, mapped onto Matter's error states.
 *
 * Matter has a specific state for most of what this vacuum reports, so a
 * controller can say "brush jammed" rather than just "error". Anything without a
 * good match falls back to `unableToCompleteOperation`, with the real wording
 * carried in `errorStateDetails`.
 */
const MATTER_ERROR_STATE_BY_CODE: Record<number, number> = {
  1: MATTER_ERROR_STATE.wheelsJammed, // Side wheel is stuck
  2: MATTER_ERROR_STATE.brushJammed, // Side brush is stuck
  3: MATTER_ERROR_STATE.unableToCompleteOperation, // Suction motor failed
  4: MATTER_ERROR_STATE.brushJammed, // Brushroll stuck
  5: MATTER_ERROR_STATE.wheelsJammed, // Side wheel is stuck (2)
  6: MATTER_ERROR_STATE.stuck, // Bumper is stuck
  7: MATTER_ERROR_STATE.navigationSensorObscured, // Cliff sensor is blocked
  8: MATTER_ERROR_STATE.lowBattery, // Battery power is low
  9: MATTER_ERROR_STATE.dustBinMissing, // No Dustbin
  10: MATTER_ERROR_STATE.navigationSensorObscured, // Fall sensor is blocked
  11: MATTER_ERROR_STATE.wheelsJammed, // Front wheel is stuck
  13: MATTER_ERROR_STATE.unableToStartOrResume, // Switched off
  14: MATTER_ERROR_STATE.unableToCompleteOperation, // Magnetic strip error
  16: MATTER_ERROR_STATE.stuck, // Top bumper is stuck
  18: MATTER_ERROR_STATE.wheelsJammed, // Wheel encoder error
}

/** A fault the vacuum is reporting. Absent when there is nothing wrong. */
export interface VacuumFault {
  code: number
  /** `Extended_Error_Code`, when the vacuum gives one. Meaning not yet known. */
  extendedCode?: number
  /** Human wording, for logs and for Matter's `errorStateDetails`. */
  message: string
  matterErrorStateId: number
}

/** Reads a number the API may report as a number or a string. */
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
 * Reads a flag the API may report as a boolean, a 0/1 number, or those as
 * strings. Returns undefined when the vacuum has not reported the property at
 * all, which is different from reporting false.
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

/**
 * The fault the vacuum is reporting, if any (#88).
 *
 * Code 0 (and no code at all) means no fault. Unknown codes are still reported —
 * an unrecognised fault is better surfaced than swallowed — with the number in
 * the message so it can be identified from a log.
 */
export function readVacuumFault(rawCode: unknown, rawExtendedCode?: unknown): VacuumFault | undefined {
  const code = readNumber(rawCode)
  if (code === undefined || code === 0) {
    return undefined
  }
  const extendedCode = readNumber(rawExtendedCode)
  const known = ERROR_MESSAGES[code as keyof typeof ERROR_MESSAGES]
  const message = known ?? `Unknown error (code ${code}${extendedCode
    ? `, extended ${extendedCode}`
    : ''})`
  return {
    code,
    ...(extendedCode === undefined || extendedCode === 0
      ? {}
      : { extendedCode }),
    message,
    matterErrorStateId: MATTER_ERROR_STATE_BY_CODE[code] ?? MATTER_ERROR_STATE.unableToCompleteOperation,
  }
}

/** Water tank state. Each flag is undefined when the vacuum does not report it. */
export interface WaterTank {
  installed?: boolean
  empty?: boolean
  /** Installed but out of water — the only combination worth warning about. */
  needsRefill: boolean
}

export function readWaterTank(rawInstalled: unknown, rawEmpty: unknown): WaterTank {
  const installed = readFlag(rawInstalled)
  const empty = readFlag(rawEmpty)
  // A missing tank is not a problem: this vacuum runs perfectly well without one
  // when it is not mopping. Only an installed tank that has run dry is.
  return { installed, empty, needsRefill: installed === true && empty === true }
}

/**
 * The Matter `operationalError` for the current state (#88).
 *
 * ⚠️ **Setting this to anything but `noError` forces the whole device into the
 * Error state.** matter.js does it for you in `OperationalStateServer`'s
 * `#handleOperationalError`, so a value here is not a passive status — it is
 * what Home shows instead of "Docked" or "Charging". That is why an empty water
 * tank only counts while the vacuum is actually running: reporting it on a
 * docked vacuum would leave every mop-less user permanently in Error.
 *
 * ⚠️ `errorStateLabel` is deliberately never set. The spec only permits it on
 * manufacturer-specific IDs (0x80-0xBF), and matter.js rejects it on the
 * standard IDs used here as a conformance error, rolling back the whole
 * registration — the same trap as the operational state labels in #83.
 * `errorStateDetails` is the free-text field, and carries the real wording.
 */
export function matterOperationalError(
  fault: VacuumFault | undefined,
  waterTank: WaterTank,
  running: boolean,
): { errorStateId: number, errorStateDetails?: string } {
  if (fault) {
    return { errorStateId: fault.matterErrorStateId, errorStateDetails: fault.message }
  }
  if (running && waterTank.needsRefill) {
    return { errorStateId: MATTER_ERROR_STATE.waterTankEmpty, errorStateDetails: 'Water tank is empty' }
  }
  return { errorStateId: MATTER_ERROR_STATE.noError }
}

/**
 * Matter RVC operational state ids.
 *
 * ⚠️ Spec values, asserted against `@matter/types`' own enum in
 * `test/state.test.ts`, for the same reason as {@link MATTER_ERROR_STATE}.
 */
export const MATTER_OPERATIONAL_STATE = {
  stopped: 0,
  running: 1,
  paused: 2,
  error: 3,
  seekingCharger: 64,
  charging: 65,
  docked: 66,
  /** Matter 1.4, for self-emptying docks. */
  emptyingDustBin: 67,
  /** Matter 1.4, for pad-washing docks. */
  cleaningMop: 68,
} as const

/**
 * `sys_st` on newer firmware: from `Operating_Mode_Ex` (a JSON string like
 * `{"operating_mode":6,"sys_st":6}`), else `robot_status`. Undefined on older
 * firmware, where `robot_status` is absent or stuck at 0.
 */
export function readSystemStatus(rawOperatingModeEx: unknown, rawRobotStatus: unknown): number | undefined {
  if (typeof rawOperatingModeEx === 'string' && rawOperatingModeEx.trim().startsWith('{')) {
    try {
      const status = readNumber((JSON.parse(rawOperatingModeEx) as { sys_st?: unknown }).sys_st)
      if (status !== undefined) {
        return status
      }
    } catch {}
  }
  if (rawOperatingModeEx === undefined) {
    return undefined
  }
  const status = readNumber(rawRobotStatus)
  return status === 0
    ? undefined
    : status
}

/**
 * Whether the dock is emptying the bin. `Evacuating` is unreliable on newer
 * firmware: on the RV2930 it was true while *returning* to empty mid-mission,
 * and stayed false through the end-of-mission emptying, while `evacuate` read
 * 40 during both emptyings and 0 otherwise.
 */
export function isEvacuating(rawEvacuate: unknown, rawEvacuating: unknown): boolean {
  const evacuate = readNumber(rawEvacuate)
  if (evacuate !== undefined) {
    return evacuate > 0
  }
  return readFlag(rawEvacuating) === true
}

/**
 * Whether a vacuum-then-mop clean is between its stages: the vacuum stage is
 * done and the robot is on its way to (or at) the dock before mopping.
 * `CleaningParameters` (a JSON string on mop-capable models) reads
 * `Dry:1, Deep:1` then, and `Wet:1, Deep:1` once the mop stage has run.
 * `Operating_Mode` can't tell the two apart: it is RETURN in both.
 */
export function isBetweenStages(rawCleaningParameters: unknown): boolean {
  if (typeof rawCleaningParameters !== 'string' || !rawCleaningParameters.trim().startsWith('{')) {
    return false
  }
  try {
    const params = JSON.parse(rawCleaningParameters) as Record<string, unknown>
    return readFlag(params.Deep) === true && readFlag(params.Dry) === true && readFlag(params.Wet) !== true
  } catch {
    return false
  }
}

/** Whether `AreasToClean_V3` holds a job (as opposed to the idle placeholder `*`). */
export function isJobActive(rawAreasToCleanV3: unknown): boolean {
  if (typeof rawAreasToCleanV3 !== 'string' || !rawAreasToCleanV3.trim().startsWith('{')) {
    return false
  }
  try {
    const job = JSON.parse(rawAreasToCleanV3) as { areas_to_clean?: Record<string, unknown> }
    return job.areas_to_clean !== undefined && Object.keys(job.areas_to_clean).length > 0
  } catch {
    return false
  }
}

/**
 * The vacuum's Matter operational state, and whether a clean is in progress
 * (the Cleaning run mode).
 *
 * Newer firmware reports `sys_st` (see {@link SystemStatus}); its
 * `DockedStatus`/`Charging_Status` can be hours stale, so a cleaning robot
 * read as docked. Older firmware only has Operating_Mode, DockedStatus and
 * Charging_Status, from which "returning" and "charging on the dock" are
 * inferred. DockedStatus is a number on Ayla and a boolean on the newer API.
 */
export function matterRunState(vacuum: SharkIqVacuum, invertDockedStatus = false): { operationalState: number, cleaning: boolean } {
  const evacuating = isEvacuating(get_property_value(vacuum, Properties.EVACUATE), get_property_value(vacuum, Properties.EVACUATING))
  const onDock = () => {
    if (evacuating) {
      return MATTER_OPERATIONAL_STATE.emptyingDustBin
    }
    return battery(vacuum).charging
      ? MATTER_OPERATIONAL_STATE.charging
      : MATTER_OPERATIONAL_STATE.docked
  }
  const fromSystemStatus = (): number | undefined => {
    switch (readSystemStatus(get_property_value(vacuum, Properties.OPERATING_MODE_EX), get_property_value(vacuum, Properties.ROBOT_STATUS))) {
      case SystemStatus.PAUSED: return MATTER_OPERATIONAL_STATE.paused
      case SystemStatus.STOPPED_BY_ERROR: return MATTER_OPERATIONAL_STATE.stopped
      case SystemStatus.CLEANING: return MATTER_OPERATIONAL_STATE.running
      case SystemStatus.RETURNING: return MATTER_OPERATIONAL_STATE.seekingCharger
      case SystemStatus.DOCKED: return onDock()
      case SystemStatus.DOCK_ACTIVITY:
        if (evacuating) {
          return MATTER_OPERATIONAL_STATE.emptyingDustBin
        }
        // Observed for ~4.5 minutes after a mop clean
        if ((readNumber(get_property_value(vacuum, Properties.PAD_WASH)) ?? 0) > 0) {
          return MATTER_OPERATIONAL_STATE.cleaningMop
        }
        // At mission start the robot reports dock activity (pad prep) and may
        // then report nothing more until the next command: with a job set, it
        // is out cleaning.
        return isJobActive(get_property_value(vacuum, Properties.AREAS_TO_CLEAN_V3))
          ? MATTER_OPERATIONAL_STATE.running
          : MATTER_OPERATIONAL_STATE.docked
      default: return undefined
    }
  }
  const fromOlderSignals = (): number => {
    const docked = readFlag(docked_status(vacuum))
    if (invertDockedStatus
      ? docked === false
      : docked === true) {
      return onDock()
    }
    const mode = readNumber(operating_mode(vacuum))
    if (mode !== undefined && CLEANING_MODES.includes(mode)) {
      return MATTER_OPERATIONAL_STATE.running
    }
    switch (mode) {
      case OperatingModes.RETURN: return MATTER_OPERATIONAL_STATE.seekingCharger
      case PAUSED_OPERATING_MODE: return MATTER_OPERATIONAL_STATE.paused
      default: return MATTER_OPERATIONAL_STATE.stopped
    }
  }
  const operationalState = fromSystemStatus() ?? fromOlderSignals()
  // A trip home to empty the bin or recharge before resuming is still part
  // of the mission: the job is still set, the robot says it will resume, or
  // a vacuum-then-mop clean is between its stages.
  const midMission = isJobActive(get_property_value(vacuum, Properties.AREAS_TO_CLEAN_V3))
    || readFlag(get_property_value(vacuum, Properties.RECHARGING_TO_RESUME)) === true
    || isBetweenStages(get_property_value(vacuum, Properties.CLEANING_PARAMETERS))
  const homeAndBack = [
    MATTER_OPERATIONAL_STATE.seekingCharger,
    MATTER_OPERATIONAL_STATE.emptyingDustBin,
    MATTER_OPERATIONAL_STATE.cleaningMop,
    MATTER_OPERATIONAL_STATE.charging,
    MATTER_OPERATIONAL_STATE.docked,
  ] as number[]
  const cleaning = operationalState === MATTER_OPERATIONAL_STATE.running
    || operationalState === MATTER_OPERATIONAL_STATE.paused
    || (midMission && homeAndBack.includes(operationalState))
  return { operationalState, cleaning }
}

/**
 * The clean mode to report. On mop-capable models the mop modes are a choice
 * for the *next* clean, so while idle nothing is reported and the
 * controller's selection stands; during a clean the vacuum's own
 * CleaningParameters say which kind it is doing.
 */
export function matterCleanMode(vacuum: SharkIqVacuum, cleaning: boolean): number | undefined {
  const power = power_mode(vacuum)
  const suction = isKnownCleanMode(power)
    ? power
    : undefined
  const { mopCapable, cleanType } = readCleaningParameters(get_property_value(vacuum, Properties.CLEANING_PARAMETERS))
  if (!mopCapable) {
    return suction
  }
  if (!cleaning) {
    return undefined
  }
  switch (cleanType) {
    case 'wet': return MOP_CLEAN_MODE.mop
    case 'deep': return MOP_CLEAN_MODE.vacuumAndMop
    default: return suction
  }
}

export interface DeviceDct {
  dsn: string
  key: string
  oem_model: string
  product_name: string
}

export interface Log {
  warn: (message: string, ...args: any[]) => void
  debug: (message: string, ...args: any[]) => void
  info: (message: string, ...args: any[]) => void
  error: (message: string, ...args: any[]) => void
}

interface SharkIqVacuum {
  ayla_api: AylaApi
  _dsn: string
  _key: string
  _oem_model_number: string
  _vac_model_number: string
  _vac_serial_number: string
  properties_full
  property_values
  _settable_properties
  europe: boolean
  _name: string
  _firmware_version: string
  log: Log
  _error: string | null
  skegox: SkegoxApi | null
  /**
   * Whether this vacuum exists only on the newer SharkNinja API. The Ayla
   * account has no record of it, so there is nothing there to read or write
   * and every request must go to the newer API instead (#91).
   */
  newApiOnly: boolean
  /** Per-vacuum overrides for the V3 room-clean payload (#41) */
  roomCleanOptions: RoomCleanOptions
  /**
   * The rooms the vacuum's Matter areas were built from, kept so a room clean
   * uses the same list the controller was shown. See {@link load_room_map}.
   */
  room_map: RoomMap | null
}

// Shark IQ vacuum entity
function create_shark_vacuum(ayla_api: AylaApi, device_dct: DeviceDct, log: Log, europe = false): SharkIqVacuum {
  const vacuum = {} as SharkIqVacuum
  vacuum.ayla_api = ayla_api
  vacuum._dsn = device_dct.dsn
  vacuum._key = device_dct.key
  vacuum._oem_model_number = device_dct.oem_model
  vacuum._vac_model_number = ''
  vacuum._vac_serial_number = ''
  vacuum.properties_full = {}
  vacuum.property_values = {}
  vacuum._settable_properties = null
  vacuum.europe = europe
  vacuum._name = device_dct.product_name
  vacuum._firmware_version = ''
  vacuum.log = log
  vacuum._error = null
  vacuum.skegox = null
  vacuum.newApiOnly = false
  vacuum.roomCleanOptions = {}
  vacuum.room_map = null
  return vacuum
}

// Get current operating mode
function operating_mode(vacuum: SharkIqVacuum): number {
  return get_property_value(vacuum, Properties.OPERATING_MODE)
}

// Get current docked status
function docked_status(vacuum: SharkIqVacuum): number {
  return get_property_value(vacuum, Properties.DOCKED_STATUS)
}

// Get current power mode
function power_mode(vacuum: SharkIqVacuum): number {
  return get_property_value(vacuum, Properties.POWER_MODE)
}

/** Battery percentage and charging state, normalised (#88). */
function battery(vacuum: SharkIqVacuum): VacuumBattery {
  return readVacuumBattery(
    get_property_value(vacuum, Properties.BATTERY_CAPACITY),
    get_property_value(vacuum, Properties.CHARGING_STATUS),
  )
}

/** The fault the vacuum is reporting, or undefined when all is well (#88). */
function fault(vacuum: SharkIqVacuum): VacuumFault | undefined {
  return readVacuumFault(
    get_property_value(vacuum, Properties.ERROR_CODE),
    get_property_value(vacuum, Properties.EXTENDED_ERROR_CODE),
  )
}

/** Water tank state (#88). */
function water_tank(vacuum: SharkIqVacuum): WaterTank {
  return readWaterTank(
    get_property_value(vacuum, Properties.WATER_TANK_INSTALLED),
    get_property_value(vacuum, Properties.WATER_TANK_EMPTY),
  )
}

/**
 * Whether the mop plate is attached (#88). Undefined when the vacuum does not
 * report it, which is different from reporting that it is off.
 */
function mop_plate_attached(vacuum: SharkIqVacuum): boolean | undefined {
  return readFlag(get_property_value(vacuum, Properties.MOP_PLATE_ATTACHED))
}

/** Whether the vacuum is currently running a job. */
function is_running(vacuum: SharkIqVacuum): boolean {
  return operating_mode(vacuum) === OperatingModes.START
}

/** Whether a clean is paused. See {@link PAUSED_OPERATING_MODE}. */
function is_paused(vacuum: SharkIqVacuum): boolean {
  return operating_mode(vacuum) === PAUSED_OPERATING_MODE
}

/**
 * Make the vacuum play a sound so it can be found (#88).
 *
 * ⚠️ Untested against real hardware — `Find_Device` is in the property list
 * every vacuum reports, and 1 is the obvious trigger, but nobody has confirmed
 * the vacuum acts on it.
 */
async function find_device(vacuum: SharkIqVacuum): Promise<void> {
  await set_property_value(vacuum, Properties.FIND_DEVICE, 1)
}

// Update vacuum details such as the model and serial number. These come
// from optional properties, so a vacuum that does not report them must not
// take the whole plugin down with it (#85).
function _update_metadata(vacuum: SharkIqVacuum): void {
  const model_and_serial = get_property_value(vacuum, Properties.DEVICE_SERIAL_NUMBER)
  if (typeof model_and_serial === 'string' && model_and_serial.trim() !== '') {
    const model_serial_split = model_and_serial.split(/(\s+)/).filter((e) => {
      return e.trim().length > 0
    })
    vacuum._vac_model_number = model_serial_split[0] ?? ''
    vacuum._vac_serial_number = model_serial_split[1] ?? ''
  } else {
    vacuum.log.debug(`No model or serial number reported for ${vacuum._dsn}.`)
  }
  // Vacuums on the newer API report the model on its own, space-padded
  // ("RV2820VEUS      "), and no serial.
  const model_number = get_property_value(vacuum, Properties.DEVICE_MODEL_NUMBER)
  if (typeof model_number === 'string' && model_number.trim() !== '') {
    vacuum._vac_model_number = model_number.trim()
  }
  vacuum._firmware_version = get_property_value(vacuum, Properties.ROBOT_FIRMWARE_VERSION) ?? ''
}

// Get url for the endpoint of the setting a property API
function set_property_endpoint(vacuum: SharkIqVacuum, property_name): string {
  return `${vacuum.europe ? global_vars.EU_DEVICE_URL : global_vars.DEVICE_URL}`
    + `/apiv1/dsns/${vacuum._dsn}/properties/${property_name}/datapoints.json`
}

// Get a device property value
function get_property_value(vacuum: SharkIqVacuum, property_name) {
  if (property_name.value) {
    property_name = property_name.value
  }
  return vacuum.property_values[property_name]
}

// Set a device property value
async function set_property_value(vacuum: SharkIqVacuum, property_name, value, attempt = 0): Promise<void> {
  if (property_name.value) {
    property_name = property_name.value
  }
  if (value.value) {
    value = value.value
  }

  // Newer vacuums only act on commands sent through the newer SharkNinja
  // API - the Ayla request below succeeds but the vacuum ignores it (#68).
  // Try the new API first when this vacuum is known to it, and fall back
  // to Ayla on any error so older setups keep working.
  if (vacuum.skegox && available(vacuum.skegox, vacuum._dsn)) {
    try {
      await setProperty(vacuum.skegox, vacuum._dsn, property_name, value)
      vacuum.log.debug(`Set property ${property_name} to ${value} via the new SharkNinja API.`)
      vacuum.properties_full[property_name] = value
      // Read the state back shortly after a mode command, to show in the
      // debug log whether the vacuum actually picked the command up
      if (property_name === Properties.OPERATING_MODE) {
        setTimeout(async () => {
          try {
            vacuum.log.debug(`New-API state check for ${vacuum._dsn}: ${await describeState(vacuum.skegox!, vacuum._dsn)}`)
          } catch (error) {
            vacuum.log.debug(`New-API state check failed for ${vacuum._dsn}: ${error}`)
          }
        }, 4000)
      }
      return
    } catch (error) {
      if (vacuum.newApiOnly) {
        vacuum.log.warn(`Unable to set ${property_name} on ${vacuum._dsn} (${error}).`)
        return
      }
      vacuum.log.debug(`New SharkNinja API could not set ${property_name} (${error}), falling back to the Ayla API.`)
    }
  }

  const end_point = set_property_endpoint(vacuum, `SET_${property_name}`)
  const data = {
    datapoint: { value },
  }
  try {
    const auth_header = await get_auth_header(vacuum.ayla_api)
    const resp = await makeRequest(vacuum.ayla_api, 'POST', end_point, data, auth_header)
    if (resp.ok !== true) {
      // Check if this is an authentication error (401) that requires token refresh
      if (resp.status === 401) {
        vacuum.log.debug(`Authentication error setting property ${property_name}, attempting token refresh`)
        const status = await attempt_refresh(vacuum.ayla_api, attempt, false)
        if (!status && attempt === 1) {
          vacuum.log.warn(`Failed to set property ${property_name} after authentication retry`)
          return
        } else {
          await set_property_value(vacuum, property_name, value, attempt + 1)
          return
        }
      } else {
        // For non-authentication errors, log as debug since vacuum may still function
        vacuum.log.debug(`Unable to set property ${property_name} to ${value} (Status: ${resp.status}). This may be normal depending on device state.`)
        vacuum.log.debug(`API Response: ${resp.response}`)
        return
      }
    }
    // Log the successful outcome too, so a start/stop command that the API
    // accepts (but the vacuum then ignores) can be told apart from one the
    // API rejects (#68).
    vacuum.log.debug(`Set property ${property_name} to ${value} accepted by Shark (Status: ${resp.status}).`)
    vacuum.properties_full[property_name] = value
  } catch {
    vacuum.log.debug('Promise Rejected with setting property value.')
  }
}

// Get the url for the endpoint that gets property values
function update_url(vacuum: SharkIqVacuum): string {
  return `${vacuum.europe ? global_vars.EU_DEVICE_URL : global_vars.DEVICE_URL}/apiv1/dsns/${vacuum._dsn}/properties.json`
}

// Get properties
async function update(vacuum: SharkIqVacuum, property_list, attempt = 0): Promise<number> {
  if (property_list) {
    if (!Array.isArray(property_list)) {
      property_list = [property_list]
    }
  }
  const full_update = !property_list
  const url = update_url(vacuum)
  try {
    // A vacuum the Ayla account has never heard of has no properties there
    // to read, and asking anyway returns an error for every poll. The newer
    // API is the only source of state for it, full updates included (#91).
    if (vacuum.newApiOnly) {
      return await _apply_skegox_state(vacuum)
        ? 0
        : ERROR_DELAY
    }
    // Newer vacuums no longer report fresh state to the Ayla API, so read
    // the live state from the newer SharkNinja API when this vacuum is on
    // it (#68). Full updates still go to Ayla afterwards for the device
    // metadata, with the live state overlaid on top at the end.
    if (!full_update && property_list.length !== 0 && await _apply_skegox_state(vacuum)) {
      return 0
    }
    if (!full_update && property_list.length !== 0) {
      const params = new URLSearchParams()
      property_list.forEach((property) => {
        params.append('names[]', `GET_${property}`)
      })
      const auth_header = await get_auth_header(vacuum.ayla_api)
      const resp = await makeRequest(vacuum.ayla_api, 'GET', `${url}?${params.toString()}`, null, auth_header)
      try {
        // Use safe JSON parsing utility
        const parseResult = safeJsonParse(resp.response)
        if (!parseResult.success) {
          vacuum.log.warn(`Error parsing JSON response for properties: ${property_list.join(', ')}`)
          vacuum.log.debug(`Parse Error: ${parseResult.error}`)
          vacuum.log.debug(`Raw API Response: ${resp.response}`)
          vacuum.log.debug(`Response Status: ${resp.status}`)
          vacuum.log.debug(`Response OK: ${resp.ok}`)
          return ERROR_DELAY
        }

        const properties = parseResult.data
        if (resp.status === 429) {
          vacuum.log.debug('API Error: Too many requests')
          vacuum.log.debug('Waiting an extra 30 seconds before retrying...')
          return TIMEOUT_DELAY
        } else if (resp.status === 500) {
          // Handle 500 server errors gracefully
          vacuum.log.error(`Server error (500) - API temporarily unavailable. Status: ${resp.status}, Error: ${properties.error
            ? JSON.stringify(properties.error)
            : 'Internal server error'}`)
          return ERROR_DELAY
        } else if (resp.ok !== true) {
          vacuum.log.warn('Error getting property values', property_list.join(', '))
          vacuum.log.debug(`Raw API Response: ${resp.response}`)
          vacuum.log.error(`API Error - Status: ${resp.status}, Error: ${properties.error
            ? JSON.stringify(properties.error)
            : 'Unknown error'}`)
          const status = await attempt_refresh(vacuum.ayla_api, attempt)
          if (!status && attempt === 1) {
            return ERROR_DELAY
          } else {
            return await update(vacuum, property_list, attempt + 1)
          }
        } else {
          _do_update(vacuum, full_update, properties)
          return 0
        }
      } catch (e) {
        vacuum.log.warn(`Error processing API response for properties: ${property_list.join(', ')}`)
        vacuum.log.debug(`Error Message: ${e}`)
        vacuum.log.debug(`Raw Response: ${resp.response}`)
        return ERROR_DELAY
      }
    } else {
      const auth_header = await get_auth_header(vacuum.ayla_api)
      const resp = await makeRequest(vacuum.ayla_api, 'GET', url, null, auth_header)
      try {
        // Use safe JSON parsing utility
        const parseResult = safeJsonParse(resp.response)
        if (!parseResult.success) {
          vacuum.log.warn('Error parsing JSON response for full property update')
          vacuum.log.debug(`Parse Error: ${parseResult.error}`)
          vacuum.log.debug(`Raw API Response (full update): ${resp.response}`)
          vacuum.log.debug(`Response Status: ${resp.status}`)
          vacuum.log.debug(`Response OK: ${resp.ok}`)
          return ERROR_DELAY
        }

        const properties = parseResult.data
        if (resp.status === 429) {
          vacuum.log.debug('API Error: Too many requests')
          vacuum.log.debug('Waiting an extra 30 seconds before retrying...')
          return TIMEOUT_DELAY
        } else if (resp.status === 500) {
          // Handle 500 server errors gracefully
          vacuum.log.error(`Server error (500) - API temporarily unavailable. Status: ${resp.status}, Error: ${properties.error
            ? JSON.stringify(properties.error)
            : 'Internal server error'}`)
          return ERROR_DELAY
        } else if (resp.ok !== true) {
          vacuum.log.warn('Error getting property values.')
          vacuum.log.debug(`Raw API Response (full update): ${resp.response}`)
          vacuum.log.error(`API Error - Status: ${resp.status}, Error: ${properties.error
            ? JSON.stringify(properties.error)
            : 'Unknown error'}`)
          const status = await attempt_refresh(vacuum.ayla_api, attempt)
          if (!status && attempt === 1) {
            return ERROR_DELAY
          } else {
            return await update(vacuum, property_list, attempt + 1)
          }
        } else {
          _do_update(vacuum, full_update, properties)
          await _apply_skegox_state(vacuum)
          return 0
        }
      } catch (e) {
        vacuum.log.warn('Error processing API response for properties.')
        vacuum.log.debug(`Error Message: ${e}`)
        vacuum.log.debug(`Raw Response: ${resp.response}`)
        return ERROR_DELAY
      }
    }
  } catch (e) {
    vacuum.log.debug('Promise Rejected with updating properties.')
    return ERROR_DELAY
  }
}

// Overlay the live state from the newer SharkNinja API onto the local
// property values, for vacuums that are live on it. Returns whether the
// overlay happened, so callers know if the Ayla read can be skipped.
async function _apply_skegox_state(vacuum: SharkIqVacuum): Promise<boolean> {
  if (!vacuum.skegox || !available(vacuum.skegox, vacuum._dsn)) {
    return false
  }
  try {
    const values = await getPropertyValues(vacuum.skegox, vacuum._dsn)
    vacuum.property_values = {
      ...vacuum.property_values,
      ...values,
    }
    const names = Object.keys(values)
    vacuum.log.debug(`Read ${names.length} properties via the new SharkNinja API.`)
    // The names, not just the count. Asking a reporter to look for a property
    // in a log that only ever printed a number wasted a round trip on #41 -
    // "I can't see any mention of a room list" could not have been anything
    // else, because the list of names was never printed.
    vacuum.log.debug(`New-API properties: ${names.sort().join(', ')}`)
    vacuum.log.debug(describeRoomList(vacuum.property_values?.[Properties.ROBOT_ROOM_LIST]))
    // Values, not just names. Which of the three area-filter generations the
    // vacuum actually acts on can only be found by watching which one changes
    // when a single-room clean is started from the SharkClean app (#41).
    vacuum.log.debug(`Area filters: ${AREA_FILTER_PROPERTIES.map(name => describeAreaFilter(name, values[name])).join(' | ')}`)
    return true
  } catch (error) {
    vacuum.log.debug(`New SharkNinja API state read failed (${error}), falling back to the Ayla API.`)
    return false
  }
}

// Update or set properties locally from update function
function _do_update(vacuum: SharkIqVacuum, full_update, properties): void {
  const property_names = properties.map((property) => {
    return property.property.name
  })
  let settable_properties = property_names.map((property_name) => {
    if (property_name.toUpperCase().substring(0, 3) === 'SET') {
      return _clean_property_name(property_name)
    }
    return null
  })
  settable_properties = settable_properties.filter((el) => {
    return el !== null
  })
  const readable_properties = {}
  for (let i = 0; i < properties.length; i++) {
    if (properties[i].property.name.toUpperCase() !== 'SET') {
      const property_name = _clean_property_name(properties[i].property.name)
      readable_properties[property_name] = properties[i]
    }
  }

  if (full_update || vacuum._settable_properties === null) {
    vacuum._settable_properties = settable_properties
  } else {
    const combined_settable_properties = vacuum._settable_properties.concat(settable_properties)
    const result = combined_settable_properties.filter((item, pos) => {
      return combined_settable_properties.indexOf(item) === pos
    })
    vacuum._settable_properties = result
  }

  if (full_update) {
    vacuum.properties_full = {}
  }
  vacuum.properties_full = {
    ...vacuum.properties_full,
    ...readable_properties,
  }

  for (const [key, value] of Object.entries(readable_properties) as [string, any][]) {
    vacuum.property_values[key] = value.property.value
  }
}

// Set vacuum operating mode
async function set_operating_mode(vacuum: SharkIqVacuum, mode: number): Promise<void> {
  try {
    const modeName = Object.keys(OperatingModes).find(k => OperatingModes[k] === mode) ?? mode
    vacuum.log.debug(`Setting operating mode to ${modeName} (${mode}).`)
    await set_property_value(vacuum, Properties.OPERATING_MODE, mode)
  } catch {
    vacuum.log.debug('Promise Rejected with setting opertating mode.')
  }
}

// Encode room list for specifying multiple rooms
function _encode_room_list(vacuum: SharkIqVacuum, rooms): string {
  if (!rooms) {
    return '*'
  } else if (rooms.length === 0) {
    return '*'
  }

  const room_list = _get_device_room_list(vacuum)

  let header = '\x80\x01\x0B\xCA\x02'

  let rooms_enc = ''
  rooms.forEach((room) => {
    rooms_enc += `${String.fromCharCode(room.length) + room}\n`
  })
  rooms_enc = rooms_enc.replace(/\n$/, '')

  const footer = `\x1A${String.fromCharCode(room_list.identifier.length)}${room_list.identifier}`

  const header_byte = String.fromCharCode(0 + 1 + rooms_enc.length + footer.length)
  header += header_byte
  header += '\n'

  const latin1Buffer = transcode(Buffer.from(header + rooms_enc + footer), 'utf8', 'latin1')
  const encoded = Buffer.from(latin1Buffer).toString('base64')
  return encoded
}

// Get object of the device room list for starting a clean
function _get_device_room_list(vacuum: SharkIqVacuum): RoomMap {
  if (vacuum.room_map) {
    return vacuum.room_map
  }
  // Many models never report Robot_Room_List at all. This used to call .split()
  // on undefined and throw, which aborted Matter registration entirely and left
  // the owner with no accessories - after the cached HAP ones had already been
  // removed.
  const room_list = get_property_value(vacuum, Properties.ROBOT_ROOM_LIST)
  if (typeof room_list !== 'string' || room_list === '') {
    return { identifier: '', rooms: [], names: [] }
  }
  const split = room_list.split(':')
  return {
    identifier: split[0],
    rooms: split.slice(1),
    names: split.slice(1),
  }
}

// Get device room list (will output * for all)
function get_room_list(vacuum: SharkIqVacuum) {
  return _get_device_room_list(vacuum).rooms
}

// Get the names the user gave the rooms, in the same order
function get_room_names(vacuum: SharkIqVacuum) {
  return _get_device_room_list(vacuum).names
}

/**
 * Fix the vacuum's room list for this session: the MARD file when the newer
 * API has one, else `Robot_Room_List`. Matter area ids are positions in this
 * list, so room cleans must keep using it rather than re-reading a list that
 * may since have changed.
 */
async function load_room_map(vacuum: SharkIqVacuum): Promise<RoomMap> {
  vacuum.room_map = null
  if (vacuum.skegox && available(vacuum.skegox, vacuum._dsn)) {
    try {
      vacuum.room_map = parseMard(await getMard(vacuum.skegox, vacuum._dsn)) ?? null
    } catch (error) {
      vacuum.log.debug(`No MARD room file for ${vacuum._dsn} (${error}); using Robot_Room_List.`)
    }
  }
  vacuum.room_map ??= _get_device_room_list(vacuum)
  return vacuum.room_map
}

// Whole-home cleans start with the operating mode for the kind of clean
const WHOLE_HOME_MODE = {
  dry: OperatingModes.START,
  wet: OperatingModes.MOP,
  deep: OperatingModes.VACUUM_AND_MOP,
}

// Start the vacuum cleaning
async function clean_rooms(vacuum: SharkIqVacuum, rooms, cleanType: CleanType = 'dry'): Promise<void> {
  try {
    // Only write an area filter for a genuine room-specific clean. For a
    // whole-house clean (no rooms) we send START on its own, the same as the
    // physical button and the Shark app. Writing the placeholder '*' area
    // filter first told the vacuum to clean an empty set of areas, so it
    // accepted START but never left the dock (#68).
    if (rooms && rooms.length > 0) {
      // Which generation of the area filter this vacuum listens to decides
      // both the property AND the encoding - V3 is JSON, V2 a binary blob, so
      // the two are not interchangeable (#41).
      const property = chooseAreaFilterProperty(vacuum.property_values)
      const payload = property === 'AreasToClean_V3'
        ? encodeRoomListV3(rooms, _get_device_room_list(vacuum).identifier, { ...vacuum.roomCleanOptions, cleanType })
        : _encode_room_list(vacuum, rooms)
      vacuum.log.debug(`Starting a clean of ${rooms.length} room(s) via ${property}: ${payload}`)
      await set_property_value(vacuum, property, payload)
      // A V3 area filter starts the clean by itself (verified on an RV2820,
      // and what shark2mqtt does); START after it could override a wet clean
      // type. The older V2 filter needs START.
      if (property === 'AreasToClean_V3') {
        return
      }
    } else {
      vacuum.log.debug(`Starting a whole-house ${cleanType} clean.`)
      await set_operating_mode(vacuum, WHOLE_HOME_MODE[cleanType])
      return
    }
    await set_operating_mode(vacuum, OperatingModes.START)
  } catch {
    vacuum.log.debug('Promise Rejected with starting clean.')
  }
}

// Stop or cancel a vacuum cleaning
async function cancel_clean(vacuum: SharkIqVacuum): Promise<void> {
  try {
    await set_operating_mode(vacuum, OperatingModes.RETURN)
  } catch {
    vacuum.log.debug('Promise Rejected with canceling clean.')
  }
}

export type { SharkIqVacuum }
export { _apply_skegox_state, _do_update, _encode_room_list, _get_device_room_list, _update_metadata, battery, cancel_clean, clean_rooms, create_shark_vacuum, docked_status, fault, find_device, get_property_value, get_room_list, get_room_names, is_paused, is_running, load_room_map, mop_plate_attached, operating_mode, OperatingModes, power_mode, PowerModes, Properties, set_operating_mode, set_property_endpoint, set_property_value, update, update_url, water_tank }
