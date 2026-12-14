import type { CommandContext, MatterCommand } from '../../src/pipeline/toShark.js'

import { RvcOperationalState } from 'matterbridge/matter/clusters'
import { describe, expect, it } from 'vitest'

import { buildAreas } from '../../src/pipeline/areas.js'
import { RUN_MODE } from '../../src/pipeline/modes.js'
import { toMatter } from '../../src/pipeline/toMatter.js'
import { selectAreasWriteBack, toShark } from '../../src/pipeline/toShark.js'
import { encodeRoomListV3 } from '../../src/shark/rooms.js'

const ROOMS = ['Kitchen', 'Hall', 'Bedroom']
const AREAS = buildAreas(ROOMS)
const id = (room: string) => AREAS.find(a => a.room === room)!.areaId
const DOCKED_PROPS = {
  DockedStatus: 1,
  Operating_Mode: 0,
  Robot_Room_List: `MAP1:${ROOMS.join(':')}`,
  AreasToClean_V3: '',
}

function ctx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    props: DOCKED_PROPS,
    state: toMatter(DOCKED_PROPS),
    selectedAreas: [],
    areas: AREAS,
    mapId: 'MAP1',
    ...overrides,
  }
}

const START = { name: 'Operating_Mode', value: 2 }

describe('toShark', () => {
  it('starts a whole-home clean with START alone when nothing is selected', () => {
    expect(toShark({ kind: 'runMode', mode: RUN_MODE.cleaning }, ctx())).toEqual([START])
  })

  it('writes the area filter before START for a room selection', () => {
    expect(toShark({ kind: 'runMode', mode: RUN_MODE.cleaning }, ctx({
      selectedAreas: [
        id('Hall'),
        id('Kitchen'),
      ],
    }))).toEqual([
      {
        name: 'AreasToClean_V3',
        value: encodeRoomListV3(['Hall', 'Kitchen'], 'MAP1'),
      },
      START,
    ])
  })

  it('treats "every room selected" as whole-home (the iOS write-back case)', () => {
    expect(toShark({ kind: 'runMode', mode: RUN_MODE.cleaning }, ctx({
      selectedAreas: AREAS.map(a => a.areaId),
    }))).toEqual([START])
  })

  it('ignores unknown area ids', () => {
    expect(toShark({ kind: 'runMode', mode: RUN_MODE.cleaning }, ctx({
      selectedAreas: [12345],
    }))).toEqual([START])
  })

  it('resumes a paused clean without rewriting the area filter', () => {
    const paused = toMatter({ ...DOCKED_PROPS, DockedStatus: 0 })
    expect(paused.operationalState).toBe(RvcOperationalState.OperationalState.Paused)
    expect(toShark({ kind: 'resume' }, ctx({
      state: paused,
      selectedAreas: [
        id('Hall'),
      ],
    }))).toEqual([START])
    expect(toShark({ kind: 'runMode', mode: RUN_MODE.cleaning }, ctx({
      state: paused,
      selectedAreas: [
        id('Hall'),
      ],
    }))).toEqual([START])
  })

  it.each([
    [
      { kind: 'runMode', mode: RUN_MODE.idle } as MatterCommand,
      [
        { name: 'Operating_Mode', value: 3 },
      ],
    ],
    [
      { kind: 'goHome' } as MatterCommand,
      [
        { name: 'Operating_Mode', value: 3 },
      ],
    ],
    [
      { kind: 'pause' } as MatterCommand,
      [
        { name: 'Operating_Mode', value: 0 },
      ],
    ],
    [
      { kind: 'cleanMode', mode: 1 } as MatterCommand,
      [
        { name: 'Power_Mode', value: 1 },
      ],
    ],
    [
      { kind: 'cleanMode', mode: 3 } as MatterCommand,
      [
        { name: 'Power_Mode', value: 2 },
      ],
    ],
    [
      { kind: 'cleanMode', mode: 99 } as MatterCommand,
      [],
    ],
    [
      { kind: 'identify' } as MatterCommand,
      [
        { name: 'Find_Device', value: 1 },
      ],
    ],
    [
      {
        kind: 'selectAreas',
        areas: [1],
      } as MatterCommand,
      [],
    ],
  ])('%o', (command, writes) => {
    expect(toShark(command, ctx())).toEqual(writes)
  })
})

describe('selectAreasWriteBack', () => {
  it('writes every area back after an empty selection', () => {
    expect(selectAreasWriteBack({ kind: 'selectAreas', areas: [] }, AREAS)).toEqual(AREAS.map(a => a.areaId))
  })

  it('does nothing for a real selection, other commands, or a single area', () => {
    expect(selectAreasWriteBack({
      kind: 'selectAreas',
      areas: [
        id('Hall'),
      ],
    }, AREAS)).toBeUndefined()
    expect(selectAreasWriteBack({ kind: 'pause' }, AREAS)).toBeUndefined()
    expect(selectAreasWriteBack({ kind: 'selectAreas', areas: [] }, buildAreas([]))).toBeUndefined()
  })
})
