import type { CommandContext, MatterCommand } from '../../src/pipeline/toShark.js'

import { RvcOperationalState } from 'matterbridge/matter/clusters'
import { describe, expect, it } from 'vitest'

import { buildAreas } from '../../src/pipeline/areas.js'
import { MOP_CLEAN_MODE, RUN_MODE } from '../../src/pipeline/modes.js'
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

  it('sends only the V3 area filter for a room selection (it starts the clean)', () => {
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

describe('toShark on older (V2) robots', () => {
  it('writes the V2 area filter, then START', () => {
    const props = { DockedStatus: 1, Operating_Mode: 0 }
    const writes = toShark({ kind: 'runMode', mode: RUN_MODE.cleaning }, ctx({
      props,
      selectedAreas: [
        id('Hall'),
      ],
    }))
    expect(writes.map(w => w.name)).toEqual(['AreasToClean_V2', 'Operating_Mode'])
  })
})

describe('toShark mop modes', () => {
  it('starts a whole-home mop or vacuum-and-mop with their operating modes', () => {
    expect(toShark({ kind: 'runMode', mode: RUN_MODE.cleaning }, ctx({ cleanMode: MOP_CLEAN_MODE.mop }))).toEqual([
      { name: 'Operating_Mode', value: 7 },
    ])
    expect(toShark({ kind: 'runMode', mode: RUN_MODE.cleaning }, ctx({ cleanMode: MOP_CLEAN_MODE.vacuumAndMop }))).toEqual([
      { name: 'Operating_Mode', value: 8 },
    ])
  })

  it('mops selected rooms with a wet area filter', () => {
    const [write] = toShark({ kind: 'runMode', mode: RUN_MODE.cleaning }, ctx({
      cleanMode: MOP_CLEAN_MODE.mop,
      selectedAreas: [
        id('Hall'),
      ],
    }))
    expect(JSON.parse(String(write.value))).toMatchObject({
      areas_to_clean: {
        UserRoom: ['Hall'],
      },
      cleantype: 'wet',
    })
  })

  it('stores mop modes on the endpoint instead of writing anything', () => {
    expect(toShark({ kind: 'cleanMode', mode: MOP_CLEAN_MODE.mop }, ctx())).toEqual([])
  })
})
