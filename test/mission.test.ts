// The "cleaning finished" event (operationCompletion), on a real endpoint.

import type { RoboticVacuumCleaner } from 'matterbridge/devices'

import { AnsiLogger, LogLevel } from 'matterbridge/logger'
import { addBridgedDevice, createServerNode, createTestEnvironment, destroyTestEnvironment, flushServerNode, getMatterbridge, setupTest } from 'matterbridge/test-utils/vitest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { create_shark_vacuum, MATTER_OPERATIONAL_STATE as S } from '../src/sharkiq-js/sharkiq.js'
import { createMatterAccessory, SharkIQMatterPlatform } from '../src/SharkIQMatterPlatform.js'

const vacuum = create_shark_vacuum({} as any, {
  dsn: 'AC000W000000099',
  key: '',
  oem_model: 'RV2800',
  product_name: 'Mission Shark',
}, {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
})

let device: RoboticVacuumCleaner
let platform: SharkIQMatterPlatform
const completions: unknown[] = []

/** What a poll reports: the operational state and whether a clean is in progress. */
const poll = (operationalState: number, cleaning: boolean) => (platform as any).trackMission(vacuum._dsn, vacuum, operationalState, cleaning)

beforeAll(async () => {
  await setupTest('Mission', false)
  await createTestEnvironment('strict')
  const [, aggregator] = await createServerNode(8581)
  device = createMatterAccessory(vacuum, false)
  expect(await addBridgedDevice(aggregator, device)).toBe(true)
  platform = new SharkIQMatterPlatform(getMatterbridge(), new AnsiLogger({ logName: 'test', logLevel: LogLevel.WARN }), {
    name: 'matterbridge-sharkiq',
    type: 'DynamicPlatform',
    version: '0.0.0',
    debug: false,
    unregisterOnShutdown: false,
  })
  platform.matterAccessories.set(vacuum._dsn, device)
  ;(device as any).events.rvcOperationalState.operationCompletion.on((payload: unknown) => {
    completions.push(payload)
  })
})

afterAll(async () => {
  await flushServerNode()
  await destroyTestEnvironment()
})

describe('cleaning finished', () => {
  it('fires once when a clean seen by polling ends on the dock', async () => {
    completions.length = 0
    await poll(S.running, true)
    await poll(S.seekingCharger, false)
    expect(completions).toHaveLength(0)
    await poll(S.charging, false)
    await poll(S.charging, false)
    expect(completions).toHaveLength(1)
  })

  it('does not end a mission on a mid-mission trip to empty the bin', async () => {
    completions.length = 0
    await poll(S.running, true)
    await poll(S.seekingCharger, true)
    await poll(S.emptyingDustBin, true)
    await poll(S.running, true)
    expect(completions).toHaveLength(0)
    await poll(S.docked, false)
    expect(completions).toHaveLength(1)
  })

  it('does not end a clean no poll has seen yet', async () => {
    completions.length = 0
    // A controller starts a clean; the first poll still reads the robot docked.
    await device.invokeBehaviorCommand('rvcRunMode', 'RvcRunMode.changeToMode', { newMode: 1 })
    await poll(S.charging, false)
    expect(completions).toHaveLength(0)
    await poll(S.running, true)
    await poll(S.charging, false)
    expect(completions).toHaveLength(1)
  })

  it('does not repeat the event Matterbridge sent for the Idle run mode', async () => {
    completions.length = 0
    await device.invokeBehaviorCommand('rvcRunMode', 'RvcRunMode.changeToMode', { newMode: 1 })
    await poll(S.running, true)
    await device.invokeBehaviorCommand('rvcRunMode', 'RvcRunMode.changeToMode', { newMode: 0 })
    expect(completions).toHaveLength(1)
    await poll(S.seekingCharger, false)
    await poll(S.charging, false)
    expect(completions).toHaveLength(1)
  })
})

describe('a lasting fault', () => {
  const tankEmpty = { errorStateId: 68, errorStateDetails: 'Water tank is empty' }
  const noError = { errorStateId: 0 }
  const push = (operationalState: number, operationalError: { errorStateId: number }) => (platform as any).updateOperationalState(vacuum._dsn, operationalState, operationalError)
  const opState = () => device.getAttribute('rvcOperationalState', 'operationalState')

  it('stays in Error across polls instead of flipping back to Running', async () => {
    await push(S.running, noError)
    // Every change a controller is told about
    const seen: number[] = []
    const changed = (value: number) => {
      seen.push(value)
    }
    ;(device as any).events.rvcOperationalState.operationalState$Changed.on(changed)
    for (let i = 0; i < 3; i++) {
      await push(S.running, tankEmpty)
    }
    ;(device as any).events.rvcOperationalState.operationalState$Changed.off(changed)
    expect(seen).toEqual([S.error])
    expect(opState()).toBe(S.error)
    expect(device.getAttribute('rvcOperationalState', 'operationalError').errorStateId).toBe(68)
  })

  it('falls back to the true state once the fault clears', async () => {
    await push(S.running, tankEmpty)
    await push(S.running, noError)
    expect(opState()).toBe(S.running)
    expect(device.getAttribute('rvcOperationalState', 'operationalError').errorStateId).toBe(0)
  })
})
