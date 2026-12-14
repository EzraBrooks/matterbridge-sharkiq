import type { MatterState } from '../../src/pipeline/toMatter.js'

import { CommonAreaNamespaceTag } from 'matterbridge/matter'
import { RvcOperationalState } from 'matterbridge/matter/clusters'
import { describe, expect, it } from 'vitest'

import { areaIdForRoom, areaTypeForRoom, buildAreas, EVERYWHERE, roomsForSelection, toSupportedAreas } from '../../src/pipeline/areas.js'
import { diff } from '../../src/pipeline/diff.js'
import { NO_MISSION, noteCommand, trackMission } from '../../src/pipeline/mission.js'
import { CLEAN_MODES, RUN_MODE } from '../../src/pipeline/modes.js'
import { nextDelay } from '../../src/pipeline/schedule.js'
import { toMatter } from '../../src/pipeline/toMatter.js'

const { OperationalState: S, ErrorState: E } = RvcOperationalState

const DOCKED = toMatter({
  DockedStatus: 1,
  Operating_Mode: 0,
  Battery_Capacity: 100,
  Power_Mode: 0,
})
const RUNNING = toMatter({
  DockedStatus: 0,
  Operating_Mode: 2,
  Battery_Capacity: 80,
  Power_Mode: 0,
})
const PAUSED = toMatter({
  DockedStatus: 0,
  Operating_Mode: 0,
  Battery_Capacity: 80,
  Power_Mode: 0,
})
const RETURNING = toMatter({
  DockedStatus: 0,
  Operating_Mode: 3,
  Battery_Capacity: 70,
  Power_Mode: 0,
})

describe('modes', () => {
  it('tags every clean mode Vacuum plus something descriptive', () => {
    for (const { option } of CLEAN_MODES) {
      expect(option.modeTags.length).toBeGreaterThanOrEqual(2)
      expect(option.mode).toBeGreaterThan(0)
    }
  })
})

describe('areas', () => {
  it('derives stable ids from room names, independent of order', () => {
    const a = buildAreas(['Kitchen', 'Hall'])
    const b = buildAreas(['Hall', 'Kitchen'])
    expect(a.find(x => x.room === 'Kitchen')!.areaId).toBe(b.find(x => x.room === 'Kitchen')!.areaId)
    expect(areaIdForRoom('Kitchen')).toBeGreaterThan(0)
    expect(areaIdForRoom('Kitchen')).toBeLessThanOrEqual(0x7FFFFFFF)
  })

  it('keeps ids unique even for duplicate names', () => {
    const ids = buildAreas(['Bedroom', 'Bedroom']).map(a => a.areaId)
    expect(new Set(ids).size).toBe(2)
  })

  it('exposes a single Everywhere area when there are no rooms', () => {
    expect(buildAreas([])).toEqual([EVERYWHERE])
    expect(roomsForSelection([EVERYWHERE.areaId], [EVERYWHERE])).toBeUndefined()
  })

  it.each([
    ['Kitchen', CommonAreaNamespaceTag.Kitchen.tag],
    ['Living Room', CommonAreaNamespaceTag.LivingRoom.tag],
    ['Downstairs Toilet', CommonAreaNamespaceTag.Toilet.tag],
    ['Guest Bedroom', CommonAreaNamespaceTag.GuestBedroom.tag],
    ['Master Bedroom', CommonAreaNamespaceTag.PrimaryBedroom.tag],
    ['Zork', null],
  ])('area type for %s', (room, tag) => {
    expect(areaTypeForRoom(room)).toBe(tag)
  })

  it('builds the ServiceArea shape matter.js needs', () => {
    expect(toSupportedAreas(buildAreas(['Kitchen']))[0]).toMatchObject({
      mapId: null,
      areaInfo: {
        locationInfo: { locationName: 'Kitchen', floorNumber: null },
        landmarkInfo: null,
      },
    })
  })
})

describe('diff', () => {
  it('pushes everything known on the first poll', () => {
    const patches = diff(undefined, DOCKED)
    expect(patches.map(p => `${p.cluster}.${p.attribute}`)).toEqual([
      'rvcRunMode.currentMode',
      'rvcCleanMode.currentMode',
      'rvcOperationalState.operationalState',
      'rvcOperationalState.operationalError',
      'powerSource.batPercentRemaining',
      'powerSource.batChargeLevel',
      'powerSource.batChargeState',
    ])
  })

  it('pushes only what changed, state before error', () => {
    const patches = diff(RUNNING, toMatter({
      DockedStatus: 0,
      Operating_Mode: 2,
      Battery_Capacity: 80,
      Power_Mode: 0,
      Error_Code: 6,
    }))
    expect(patches.map(p => p.attribute)).toEqual(['operationalState', 'operationalError'])
  })

  it('pushes nothing when nothing changed', () => {
    expect(diff(DOCKED, { ...DOCKED })).toEqual([])
  })

  it('never pushes an unknown clean mode', () => {
    const noMode: MatterState = { ...DOCKED, cleanMode: undefined }
    expect(diff(undefined, noMode).map(p => p.cluster)).not.toContain('rvcCleanMode')
  })
})

describe('mission', () => {
  const run = (states: MatterState[], start = NO_MISSION) => {
    let mission = start
    const completions = []
    let t = 0
    for (const state of states) {
      const r = trackMission(mission, state, t)
      mission = r.mission
      if (r.completion) {
        completions.push(r.completion)
      }
      t += 60_000
    }
    return { mission, completions }
  }

  it('emits one completion when a clean ends on the dock, with paused time', () => {
    const { completions } = run([
      DOCKED,
      RUNNING,
      PAUSED,
      RUNNING,
      RETURNING,
      DOCKED,
    ])
    expect(completions).toEqual([
      { completionErrorCode: E.NoError, totalOperationalTime: 240, pausedTime: 60 },
    ])
  })

  it('reports an error seen during the mission even though Shark clears it on docking', () => {
    const faulted = toMatter({ DockedStatus: 0, Operating_Mode: 0, Error_Code: 1 })
    expect(run([RUNNING, faulted, RETURNING, DOCKED]).completions[0].completionErrorCode).toBe(E.WheelsJammed)
  })

  it('stays quiet when matterbridge already emitted for a controller start + Idle', () => {
    let mission = noteCommand(NO_MISSION, { kind: 'runMode', mode: RUN_MODE.cleaning })
    mission = trackMission(mission, RUNNING, 0).mission
    mission = noteCommand(mission, { kind: 'runMode', mode: RUN_MODE.idle })
    expect(run([RETURNING, DOCKED], mission).completions).toEqual([])
  })

  it('still emits when a controller-started clean ends any other way', () => {
    const mission = noteCommand(NO_MISSION, { kind: 'runMode', mode: RUN_MODE.cleaning })
    expect(run([RUNNING, RETURNING, DOCKED], mission).completions).toHaveLength(1)
  })

  it('does not treat a dock-to-dock poll as a mission', () => {
    expect(run([
      DOCKED,
      DOCKED,
      toMatter({ DockedStatus: 1, Charging_Status: 1 }),
    ]).completions).toEqual([])
  })
})

describe('nextDelay', () => {
  const intervals = { idleMs: 30_000, activeMs: 10_000 }

  it('polls faster while active', () => {
    expect(nextDelay(DOCKED, { kind: 'ok' }, intervals)).toBe(30_000)
    expect(nextDelay(RUNNING, { kind: 'ok' }, intervals)).toBe(10_000)
    expect(nextDelay(RETURNING, { kind: 'ok' }, intervals)).toBe(10_000)
    expect(nextDelay(undefined, { kind: 'ok' }, intervals)).toBe(30_000)
  })

  it('backs off exponentially, capped', () => {
    expect(nextDelay(RUNNING, { kind: 'rateLimited', consecutive: 1 }, intervals)).toBe(60_000)
    expect(nextDelay(RUNNING, { kind: 'rateLimited', consecutive: 2 }, intervals)).toBe(120_000)
    expect(nextDelay(RUNNING, { kind: 'rateLimited', consecutive: 20 }, intervals)).toBe(15 * 60_000)
    expect(nextDelay(RUNNING, { kind: 'error', consecutive: 1 }, intervals)).toBe(15_000)
    expect(nextDelay(RUNNING, { kind: 'error', consecutive: 20 }, intervals)).toBe(10 * 60_000)
  })

  it('treats self-emptying as active', () => {
    expect(nextDelay({ ...DOCKED, operationalState: S.EmptyingDustBin }, { kind: 'ok' }, intervals)).toBe(10_000)
  })
})

describe('areas from MARD rooms', () => {
  it('keys ids on the robot id and labels with the app name', () => {
    const [dining] = buildAreas([
      { id: 'AZ_1', name: 'Dining Room' },
    ])
    expect(dining).toEqual({
      areaId: areaIdForRoom('AZ_1'),
      room: 'AZ_1',
      label: 'Dining Room',
    })
    expect(toSupportedAreas([dining])[0].areaInfo.locationInfo).toMatchObject({
      locationName: 'Dining Room',
      areaType: CommonAreaNamespaceTag.Dining.tag,
    })
  })

  it('keeps an area id when the room is renamed', () => {
    expect(buildAreas([
      { id: 'AZ_1', name: 'Dining' },
    ])[0].areaId).toBe(buildAreas([
      { id: 'AZ_1', name: 'Dining Room' },
    ])[0].areaId)
  })
})
