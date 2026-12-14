// Rooms (from the MARD file or Robot_Room_List) as Matter ServiceArea areas.

import type { ServiceArea } from 'matterbridge/matter/clusters'

import type { Room } from '../shark/rooms.js'

import { CommonAreaNamespaceTag } from 'matterbridge/matter'

export interface AreaDef {
  areaId: number
  /** Robot room id, sent back verbatim in the area filter. Undefined for "Everywhere". */
  room?: string
  label: string
}

/** Area exposed when the vacuum reports no rooms; selecting it is a whole-home clean. */
export const EVERYWHERE: AreaDef = { areaId: 1, label: 'Everywhere' }

/**
 * Stable, non-zero uint31 id for a room name (FNV-1a). Ids derived from list
 * position (as upstream did) point at a different room after the user
 * reorders or deletes rooms in the SharkClean app, silently retargeting any
 * saved selection in a controller.
 */
export function areaIdForRoom(room: string): number {
  let hash = 0x811C9DC5
  for (const char of room) {
    hash ^= char.codePointAt(0)!
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return (hash & 0x7FFFFFFF) || 1
}

/**
 * Areas for a map's rooms. Ids hash the robot's room id, which survives the
 * user renaming the room in the app. A bare string is a room whose id is its name.
 */
export function buildAreas(rooms: ReadonlyArray<Room | string>): AreaDef[] {
  if (rooms.length === 0) {
    return [EVERYWHERE]
  }
  const used = new Set<number>()
  return rooms.map((entry) => {
    const { id, name } = typeof entry === 'string'
      ? { id: entry, name: entry }
      : entry
    let areaId = areaIdForRoom(id)
    while (used.has(areaId)) {
      areaId = (areaId % 0x7FFFFFFF) + 1
    }
    used.add(areaId)
    return { areaId, room: id, label: name }
  })
}

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')

const ALIASES: Record<string, keyof typeof CommonAreaNamespaceTag> = {
  living: 'LivingRoom',
  dining: 'Dining',
  diningroom: 'Dining',
  masterbedroom: 'PrimaryBedroom',
  masterbathroom: 'PrimaryBathroom',
  bath: 'Bathroom',
  wc: 'Toilet',
  hall: 'Hallway',
  laundry: 'LaundryRoom',
  utility: 'UtilityRoom',
  tvroom: 'MediaTvRoom',
  playroom: 'PlayRoom',
  entry: 'Entryway',
  stairs: 'Staircase',
}

/** Tag keys, longest first so "guestbedroom" beats "bedroom". */
const TAG_KEYS = (Object.keys(CommonAreaNamespaceTag) as Array<keyof typeof CommonAreaNamespaceTag>)
  .filter(key => !key.startsWith('Reserved'))
  .sort((a, b) => b.length - a.length)

/**
 * Best-effort Matter area type for a room name, so controllers can show an
 * icon. Exact alias first, then the longest tag name contained in the room
 * name ("Downstairs Toilet" -> Toilet). Null when nothing fits.
 */
export function areaTypeForRoom(room: string): number | null {
  const name = normalize(room)
  const alias = ALIASES[name]
  if (alias) {
    return CommonAreaNamespaceTag[alias].tag
  }
  const key = TAG_KEYS.find(k => name.includes(normalize(k)))
    ?? Object.entries(ALIASES).sort(([a], [b]) => b.length - a.length).find(([k]) => name.includes(k))?.[1]
  return key ? CommonAreaNamespaceTag[key].tag : null
}

export function toSupportedAreas(areas: AreaDef[]): ServiceArea.Area[] {
  return areas.map(area => ({
    areaId: area.areaId,
    mapId: null,
    areaInfo: {
      locationInfo: {
        locationName: area.label.slice(0, 128),
        floorNumber: null,
        areaType: area.room === undefined
          ? null
          : areaTypeForRoom(area.label),
      },
      landmarkInfo: null,
    },
  }))
}

/**
 * Rooms to restrict a clean to, or undefined for a whole-home clean.
 *
 * Whole-home when nothing (or nothing recognised) is selected, when
 * "Everywhere" is, or when every room is: the iOS workaround writes every
 * area id back after `selectAreas([])`, and an explicit "all rooms" filter is
 * never better than the robot's own whole-home clean. Writing an empty area
 * filter is what stopped the vacuum leaving the dock upstream (#68).
 */
export function roomsForSelection(selectedAreas: readonly number[], areas: AreaDef[]): string[] | undefined {
  const rooms = selectedAreas
    .map(id => areas.find(area => area.areaId === id)?.room)
    .filter((room): room is string => room !== undefined)
  const roomCount = areas.filter(area => area.room !== undefined).length
  return rooms.length === 0 || new Set(rooms).size >= roomCount
    ? undefined
    : rooms
}
