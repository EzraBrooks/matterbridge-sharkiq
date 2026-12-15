// Builds a real SharkVacuum endpoint on a matter.js server node, so
// conformance errors (bad tags, labels on standard ids, missing attributes)
// that would roll back registration in production fail here instead.

import type { MatterCommand } from '../src/pipeline/toShark.js'

import { RvcCleanMode, RvcOperationalState, RvcRunMode, ServiceArea } from 'matterbridge/matter/clusters'
import { addBridgedDevice, createServerNode, createTestEnvironment, destroyTestEnvironment, flushServerNode, setupTest } from 'matterbridge/test-utils/vitest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { buildAreas } from '../src/pipeline/areas.js'
import { MOP_CLEAN_MODE, RUN_MODE } from '../src/pipeline/modes.js'
import { toMatter } from '../src/pipeline/toMatter.js'
import { SharkVacuum } from '../src/vacuumDevice.js'

const AREAS = buildAreas(['Kitchen', 'Living Room', 'Downstairs Toilet'])
const dispatched: MatterCommand[] = []

let device: SharkVacuum
let mopper: SharkVacuum

beforeAll(async () => {
  await setupTest('SharkVacuumDevice', false)
  await createTestEnvironment('strict')
  const [, aggregator] = await createServerNode(8571)
  device = new SharkVacuum({
    identity: {
      name: 'Upstairs Shark',
      dsn: 'AC000W000000001',
      model: 'RV2800',
      firmware: '3.2.1',
    },
    areas: AREAS,
    initial: toMatter({
      DockedStatus: 1,
      Operating_Mode: 0,
      Charging_Status: 1,
      Battery_Capacity: 64,
      Power_Mode: 0,
    }),
    serverMode: false,
    dispatch: command => dispatched.push(command),
  })
  expect(await addBridgedDevice(aggregator, device)).toBe(true)
  mopper = new SharkVacuum({
    identity: { name: 'Mop Shark', dsn: 'AC000W000000002', model: 'RV2930' },
    areas: buildAreas([
      { id: 'AZ_1', name: 'Dining Room' },
    ]),
    serverMode: false,
    mopCapable: true,
    dispatch: command => dispatched.push(command),
  })
  expect(await addBridgedDevice(aggregator, mopper)).toBe(true)
})

afterAll(async () => {
  await flushServerNode()
  await destroyTestEnvironment()
})

describe('sharkVacuum', () => {
  it('starts with the polled state', () => {
    expect(device.getAttribute(RvcOperationalState.Cluster, 'operationalState')).toBe(RvcOperationalState.OperationalState.Charging)
    expect(device.getAttribute(RvcRunMode.Cluster, 'currentMode')).toBe(RUN_MODE.idle)
    expect(device.getAttribute(RvcCleanMode.Cluster, 'currentMode')).toBe(2)
    expect(device.getAttribute(ServiceArea.Cluster, 'supportedAreas')).toHaveLength(3)
  })

  it('turns Matter commands into MatterCommands', async () => {
    dispatched.length = 0
    const kitchen = AREAS[0].areaId
    await device.invokeBehaviorCommand('serviceArea', 'selectAreas', {
      newAreas: [kitchen],
    })
    await device.invokeBehaviorCommand('rvcRunMode', 'RvcRunMode.changeToMode', { newMode: RUN_MODE.cleaning })
    await device.invokeBehaviorCommand('rvcCleanMode', 'RvcCleanMode.changeToMode', { newMode: 3 })
    await device.invokeBehaviorCommand('rvcOperationalState', 'RvcOperationalState.pause')
    await device.invokeBehaviorCommand('rvcOperationalState', 'RvcOperationalState.resume')
    await device.invokeBehaviorCommand('rvcOperationalState', 'RvcOperationalState.goHome')
    expect(dispatched).toEqual([
      {
        kind: 'selectAreas',
        areas: [kitchen],
      },
      { kind: 'runMode', mode: RUN_MODE.cleaning },
      { kind: 'cleanMode', mode: 3 },
      { kind: 'pause' },
      { kind: 'resume' },
      { kind: 'goHome' },
    ])
    expect(device.getAttribute(ServiceArea.Cluster, 'selectedAreas')).toEqual([kitchen])
  })

  it('accepts a clean mode change while cleaning (DirectModeChange)', async () => {
    await device.invokeBehaviorCommand('rvcRunMode', 'RvcRunMode.changeToMode', { newMode: RUN_MODE.cleaning })
    await device.invokeBehaviorCommand('rvcCleanMode', 'RvcCleanMode.changeToMode', { newMode: 1 })
    expect(device.getAttribute(RvcCleanMode.Cluster, 'currentMode')).toBe(1)
  })

  it('accepts the attribute writes the poller makes, including EmptyingDustBin', async () => {
    expect(await device.setAttribute('rvcOperationalState', 'operationalState', RvcOperationalState.OperationalState.EmptyingDustBin)).toBe(true)
    expect(await device.setAttribute('powerSource', 'batPercentRemaining', 128)).toBe(true)
    expect(await device.setAttribute('rvcOperationalState', 'operationalError', { errorStateId: RvcOperationalState.ErrorState.BrushJammed, errorStateDetails: 'Brushroll stuck' })).toBe(true)
    expect(device.getAttribute(RvcOperationalState.Cluster, 'operationalState')).toBe(RvcOperationalState.OperationalState.Error)
  })
})

describe('sharkVacuum on a mop-capable model', () => {
  it('offers the mop modes and accepts selecting one', async () => {
    expect(mopper.getAttribute(RvcCleanMode.Cluster, 'supportedModes')?.map((m: { label: string }) => m.label))
      .toEqual([
        'Eco',
        'Normal',
        'Max',
        'Mop',
        'Vacuum then Mop',
      ])
    // Apple Home only offers [Vacuum, Mop] as a selectable "Vacuum & Mop".
    const combo = mopper.getAttribute(RvcCleanMode.Cluster, 'supportedModes')
      ?.find((m: RvcCleanMode.ModeOption) => m.mode === MOP_CLEAN_MODE.vacuumAndMop)
    expect(combo?.modeTags.map((t: RvcCleanMode.ModeTagStruct) => t.value).sort()).toEqual([RvcCleanMode.ModeTag.Vacuum, RvcCleanMode.ModeTag.Mop].sort())
    await mopper.invokeBehaviorCommand('rvcCleanMode', 'RvcCleanMode.changeToMode', { newMode: MOP_CLEAN_MODE.mop })
    expect(mopper.getAttribute(RvcCleanMode.Cluster, 'currentMode')).toBe(MOP_CLEAN_MODE.mop)
  })
})
