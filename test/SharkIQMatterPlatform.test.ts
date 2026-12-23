// Builds the real RoboticVacuumCleaner endpoint on a matter.js server node in
// strict mode, so conformance errors (bad tags, labels on standard ids,
// missing attributes) that would roll back registration in production fail
// here instead.

import type { RoboticVacuumCleaner } from 'matterbridge/devices'

import { CommonAreaNamespaceTag } from 'matterbridge/matter'
import { PowerSource, RvcCleanMode, RvcOperationalState, RvcRunMode, ServiceArea } from 'matterbridge/matter/clusters'
import { addBridgedDevice, createServerNode, createTestEnvironment, destroyTestEnvironment, flushServerNode, setupTest } from 'matterbridge/test-utils/vitest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { create_shark_vacuum, matterPowerSourceState, readVacuumBattery } from '../src/sharkiq-js/sharkiq.js'
import { areaTypeForRoom, createMatterAccessory } from '../src/SharkIQMatterPlatform.js'

let vacuums = 0

function vacuumWith(property_values: Record<string, unknown>) {
  vacuums += 1
  const vacuum = create_shark_vacuum({} as any, {
    dsn: `AC000W00000000${vacuums}`,
    key: '',
    oem_model: 'RV2800',
    product_name: 'Upstairs Shark',
  }, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  })
  vacuum._vac_model_number = 'RV2800'
  vacuum.property_values = property_values
  return vacuum
}

let device: RoboticVacuumCleaner

beforeAll(async () => {
  await setupTest('SharkIQMatterPlatform', false)
  await createTestEnvironment('strict')
  const [, aggregator] = await createServerNode(8571)
  device = createMatterAccessory(vacuumWith({
    Robot_Room_List: 'map1:Kitchen:Living Room:Downstairs Toilet',
    Power_Mode: 2,
  }), false)
  expect(await addBridgedDevice(aggregator, device)).toBe(true)
})

afterAll(async () => {
  await flushServerNode()
  await destroyTestEnvironment()
})

describe('createMatterAccessory', () => {
  it('declares the vacuum as upstream did', () => {
    expect(device.getAttribute(RvcRunMode.Cluster, 'currentMode')).toBe(0)
    expect(device.getAttribute(RvcCleanMode.Cluster, 'currentMode')).toBe(2)
    expect(device.getAttribute(RvcOperationalState.Cluster, 'operationalState')).toBe(RvcOperationalState.OperationalState.Docked)
    expect(device.getAttribute(ServiceArea.Cluster, 'supportedAreas')?.map((area: ServiceArea.Area) => area.areaInfo?.locationInfo?.locationName))
      .toEqual(['Kitchen', 'Living Room', 'Downstairs Toilet'])
  })

  it('labels areas with the room names from the app', async () => {
    const [, aggregator] = await createServerNode(8573)
    const vacuum = vacuumWith({ Robot_Room_List: '577D3F37:AZ_1:AZ_3' })
    vacuum.room_map = {
      identifier: '577D3F37',
      rooms: ['AZ_1', 'AZ_3'],
      names: ['Dining Room', 'Kitchen'],
    }
    const named = createMatterAccessory(vacuum, false)
    expect(await addBridgedDevice(aggregator, named)).toBe(true)
    expect(named.getAttribute(ServiceArea.Cluster, 'supportedAreas')?.map((area: ServiceArea.Area) => area.areaInfo?.locationInfo?.locationName))
      .toEqual(['Dining Room', 'Kitchen'])
  })

  it('offers the mop modes on a mop-capable model', async () => {
    const [, aggregator] = await createServerNode(8574)
    const mop = createMatterAccessory(vacuumWith({ CleaningParameters: '{"Wet":0,"Dry":1,"Deep":0}', Power_Mode: 0 }), false)
    expect(await addBridgedDevice(aggregator, mop)).toBe(true)
    expect(mop.getAttribute(RvcCleanMode.Cluster, 'supportedModes')?.map((mode: RvcCleanMode.ModeOption) => mode.label))
      .toEqual([
        'Eco',
        'Normal',
        'Max',
        'Mop',
        'Vacuum then Mop',
      ])
    await mop.invokeBehaviorCommand('rvcCleanMode', 'RvcCleanMode.changeToMode', { newMode: 4 })
    expect(mop.getAttribute(RvcCleanMode.Cluster, 'currentMode')).toBe(4)
  })

  it('accepts a suction change while cleaning (DirectModeChange)', async () => {
    await device.invokeBehaviorCommand('rvcRunMode', 'RvcRunMode.changeToMode', { newMode: 1 })
    await device.invokeBehaviorCommand('rvcCleanMode', 'RvcCleanMode.changeToMode', { newMode: 1 })
    expect(device.getAttribute(RvcCleanMode.Cluster, 'currentMode')).toBe(1)
    await device.invokeBehaviorCommand('rvcRunMode', 'RvcRunMode.changeToMode', { newMode: 0 })
  })

  it('builds a vacuum with no room list', async () => {
    const [, aggregator] = await createServerNode(8572)
    const bare = createMatterAccessory(vacuumWith({}), false)
    expect(await addBridgedDevice(aggregator, bare)).toBe(true)
    expect(bare.getAttribute(ServiceArea.Cluster, 'supportedAreas')).toEqual([])
  })

  it('accepts the attribute writes the poller makes', async () => {
    const power = matterPowerSourceState(readVacuumBattery(64, 1))
    for (const [attribute, value] of Object.entries(power)) {
      if (device.hasAttributeServer('powerSource', attribute) && device.getAttribute('powerSource', attribute) !== value) {
        expect(await device.setAttribute('powerSource', attribute, value as any), attribute).toBe(true)
      }
    }
    expect(device.getAttribute(PowerSource.Cluster, 'batPercentRemaining')).toBe(128)
    expect(await device.setAttribute('rvcRunMode', 'currentMode', 1)).toBe(true)
    expect(await device.setAttribute('rvcOperationalState', 'operationalState', RvcOperationalState.OperationalState.Running)).toBe(true)
    expect(await device.setAttribute('rvcOperationalState', 'operationalError', { errorStateId: RvcOperationalState.ErrorState.BrushJammed })).toBe(true)
    expect(device.getAttribute(RvcOperationalState.Cluster, 'operationalState')).toBe(RvcOperationalState.OperationalState.Error)
  })
})

describe('areaTypeForRoom', () => {
  it.each([
    ['Kitchen', CommonAreaNamespaceTag.Kitchen.tag],
    ['Living Room 1', CommonAreaNamespaceTag.LivingRoom.tag],
    ['Downstairs Toilet', CommonAreaNamespaceTag.Toilet.tag],
    ['Dining Room', CommonAreaNamespaceTag.Dining.tag],
    ['Laundry Room', CommonAreaNamespaceTag.LaundryRoom.tag],
    ['Guest Bedroom', CommonAreaNamespaceTag.GuestBedroom.tag],
    ['Hall', CommonAreaNamespaceTag.Hallway.tag],
  ])('%s', (room, tag) => {
    expect(areaTypeForRoom(room)).toBe(tag)
  })

  it('leaves names it does not recognise without a type', () => {
    expect(areaTypeForRoom('Room 7')).toBeNull()
  })
})
