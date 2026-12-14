// Derived from homebridge-sharkiq (https://github.com/homebridge-plugins/homebridge-sharkiq),
// Copyright Bubba8291 and contributors, Apache-2.0. Modified for matterbridge-sharkiq:
// extracted from the SharkIqVacuum class as pure functions.

import type { SharkProps } from './properties.js'

import { Buffer, transcode } from 'node:buffer'

import { Properties } from './properties.js'

export interface Room {
  /** The robot's own id for the room ("AZ_1", or the name on older maps); sent back in area filters. */
  id: string
  /** The name the user gave it in the SharkClean app. */
  name: string
}

export interface RoomMap {
  /** Map identifier ("floor id"). */
  mapId: string
  rooms: Room[]
}

/**
 * Parse `Robot_Room_List` (`mapId:room1:room2...`). Many models never report
 * it, and newer ones list internal ids ("AZ_1") and only some rooms, so
 * prefer {@link parseMard} when the MARD file is available.
 */
export function parseRoomList(raw: unknown): RoomMap {
  if (typeof raw !== 'string' || raw === '') {
    return { mapId: '', rooms: [] }
  }
  const [mapId, ...ids] = raw.split(':')
  return {
    mapId,
    rooms: ids.filter(id => id !== '').map(id => ({ id, name: id })),
  }
}

interface MardArea {
  robot_room_name?: string
  user_room_name?: string
  area_meta_data?: string
}

/**
 * Parse the robot's MARD (map area definition) file: the current map's
 * rooms with their app names. Areas whose metadata is not `UserRoom:...`
 * (no-go zones and the like) are skipped. Undefined if it has no rooms.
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
    : { mapId: mard.floor_id, rooms }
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

/** The property write that restricts the next clean to the rooms with these robot ids. */
export function areaFilterWrite(props: SharkProps, mapId: string, roomIds: string[], options?: RoomCleanOptions): { name: string, value: string } {
  const name = chooseAreaFilterProperty(props)
  const value = name === Properties.AREAS_TO_CLEAN_V3
    ? encodeRoomListV3(roomIds, mapId, options)
    : encodeRoomListV2(roomIds, mapId)
  return { name, value }
}
