// Derived from homebridge-sharkiq (https://github.com/homebridge-plugins/homebridge-sharkiq),
// Copyright Bubba8291 and contributors, Apache-2.0. Modified for matterbridge-sharkiq:
// extracted from the SharkIqVacuum class as pure functions.

import type { SharkProps } from './properties.js'

import { Buffer, transcode } from 'node:buffer'

import { Properties } from './properties.js'

export interface RoomList {
  /** Map identifier ("floor id"), the first segment of `Robot_Room_List`. */
  mapId: string
  rooms: string[]
}

/** Parse `Robot_Room_List` (`mapId:room1:room2...`). Many models never report it. */
export function parseRoomList(raw: unknown): RoomList {
  if (typeof raw !== 'string' || raw === '') {
    return { mapId: '', rooms: [] }
  }
  const [mapId, ...rooms] = raw.split(':')
  return {
    mapId,
    rooms: rooms.filter(room => room !== ''),
  }
}

/**
 * Options for a V3 room clean.
 *
 * Every value here came from ONE device (RV2800AF-UK, upstream #41) doing one
 * clean: they are what the SharkClean app sent, not a documented default.
 */
export interface RoomCleanOptions {
  /** Key inside `areas_to_clean`: `UserRoom` (Clean) or `UltraClean` (Matrix Clean). */
  mode: string
  cleanCount: number
  /** `dry` to vacuum; presumably something else on models that mop. */
  cleanType: string
}

/**
 * The two room-clean presets the SharkClean app offers (upstream #41):
 *
 * ```
 * Clean         {"areas_to_clean":{"UserRoom":["Kitchen"]},"clean_count":1,...}
 * Matrix Clean  {"areas_to_clean":{"UltraClean":["Kitchen"]},"clean_count":2,...}
 * ```
 */
export const ROOM_CLEAN_PRESETS = {
  standard: { mode: 'UserRoom', cleanCount: 1, cleanType: 'dry' },
  matrix: { mode: 'UltraClean', cleanCount: 2, cleanType: 'dry' },
} as const satisfies Record<string, RoomCleanOptions>

/**
 * The V3 area filter: plain JSON. Key order matches the captured payload; it
 * should not matter to a JSON parser, but there is no upside to differing.
 */
export function encodeRoomListV3(rooms: string[], mapId: string, options: RoomCleanOptions = ROOM_CLEAN_PRESETS.standard): string {
  return JSON.stringify({
    areas_to_clean: { [options.mode]: rooms },
    clean_count: options.cleanCount,
    floor_id: mapId,
    cleantype: options.cleanType,
  })
}

/** The V2 area filter: a length-prefixed binary blob, base64 encoded. */
export function encodeRoomListV2(rooms: string[], mapId: string): string {
  if (rooms.length === 0) {
    return '*'
  }
  const roomsEnc = rooms.map(room => String.fromCharCode(room.length) + room).join('\n')
  const footer = `\x1A${String.fromCharCode(mapId.length)}${mapId}`
  const header = `\x80\x01\x0B\xCA\x02${String.fromCharCode(1 + roomsEnc.length + footer.length)}\n`
  return transcode(Buffer.from(header + roomsEnc + footer), 'utf8', 'latin1').toString('base64')
}

/**
 * Which area-filter property this vacuum listens to. A vacuum that reports V3
 * ignores V2 (upstream #41); older vacuums never report V3.
 */
export function chooseAreaFilterProperty(props: SharkProps): typeof Properties.AREAS_TO_CLEAN_V2 | typeof Properties.AREAS_TO_CLEAN_V3 {
  return props[Properties.AREAS_TO_CLEAN_V3] === undefined
    ? Properties.AREAS_TO_CLEAN_V2
    : Properties.AREAS_TO_CLEAN_V3
}

/** The property write that restricts the next clean to `rooms`. */
export function areaFilterWrite(props: SharkProps, rooms: string[], options?: RoomCleanOptions): { name: string, value: string } {
  const { mapId } = parseRoomList(props[Properties.ROBOT_ROOM_LIST])
  const name = chooseAreaFilterProperty(props)
  const value = name === Properties.AREAS_TO_CLEAN_V3
    ? encodeRoomListV3(rooms, mapId, options)
    : encodeRoomListV2(rooms, mapId)
  return { name, value }
}
