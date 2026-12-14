import type { SharkClient, SharkVacuumRef } from '../src/shark/client.js'
import type { EndpointPort } from '../src/vacuum.js'

import { RvcOperationalState } from 'matterbridge/matter/clusters'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildAreas } from '../src/pipeline/areas.js'
import { RUN_MODE } from '../src/pipeline/modes.js'
import { toMatter } from '../src/pipeline/toMatter.js'
import { SharkHttpError } from '../src/shark/http.js'
import { createVacuumController } from '../src/vacuum.js'
import { fakeLog } from './helpers.js'

const VACUUM: SharkVacuumRef = {
  dsn: 'D1',
  name: 'Shark',
  model: 'RV',
  onAyla: true,
}
const DOCKED = {
  DockedStatus: 1,
  Operating_Mode: 0,
  Battery_Capacity: 100,
  Power_Mode: 0,
}
const RUNNING = {
  DockedStatus: 0,
  Operating_Mode: 2,
  Battery_Capacity: 90,
  Power_Mode: 0,
}
const intervals = { idleMs: 30_000, activeMs: 10_000 }

function setup(initialProps: Record<string, unknown> = DOCKED) {
  let cloud: Record<string, unknown> = { ...initialProps }
  const client = {
    hasCredentials: vi.fn(async () => true),
    listVacuums: vi.fn(async () => [VACUUM]),
    getRoomMap: vi.fn(async () => undefined),
    getProperties: vi.fn(async () => ({ ...cloud })),
    setProperty: vi.fn(async (_v: SharkVacuumRef, name: string, value: unknown) => {
      cloud = { ...cloud, [name]: value }
    }),
  } satisfies SharkClient
  const attributes = new Map<string, unknown>()
  const endpoint = {
    setAttribute: vi.fn(async (cluster: string, attribute: string, value: unknown) => {
      attributes.set(`${cluster}.${attribute}`, value)
      return true
    }),
    getAttribute: vi.fn((cluster: string, attribute: string) => attributes.get(`${cluster}.${attribute}`)),
    triggerEvent: vi.fn(async () => true),
  } satisfies EndpointPort
  const log = fakeLog()
  const controller = createVacuumController({
    client,
    vacuum: VACUUM,
    endpoint,
    log,
    areas: buildAreas(['Kitchen', 'Hall']),
    mapId: 'M',
    intervals,
    initialProps,
    initialState: toMatter(initialProps),
  })
  return {
    client,
    endpoint,
    attributes,
    log,
    controller,
    setCloud: (p: Record<string, unknown>) => { cloud = p },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('createVacuumController', () => {
  it('pushes the initial state on start, then polls on the idle interval', async () => {
    const { controller, attributes, client } = setup()
    controller.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(attributes.get('rvcOperationalState.operationalState')).toBe(RvcOperationalState.OperationalState.Docked)
    expect(client.getProperties).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(client.getProperties).toHaveBeenCalledTimes(1)
    await controller.stop()
  })

  it('only writes attributes that changed', async () => {
    const { controller, endpoint, setCloud } = setup()
    controller.start()
    await vi.advanceTimersByTimeAsync(0)
    endpoint.setAttribute.mockClear()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(endpoint.setAttribute).not.toHaveBeenCalled()
    setCloud({ ...DOCKED, Battery_Capacity: 99 })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(endpoint.setAttribute.mock.calls.map(c => c[1])).toEqual(['batPercentRemaining', 'batChargeState'])
    await controller.stop()
  })

  it('sends a command in order, then polls soon after', async () => {
    // An older (V2 area filter) robot: the filter, then START.
    const { controller, client, attributes } = setup({ ...DOCKED, Robot_Room_List: 'M:Kitchen:Hall' })
    controller.start()
    await vi.advanceTimersByTimeAsync(0)
    const kitchen = buildAreas(['Kitchen', 'Hall'])[0].areaId
    attributes.set('serviceArea.selectedAreas', [kitchen])
    controller.dispatch({ kind: 'runMode', mode: RUN_MODE.cleaning })
    await vi.advanceTimersByTimeAsync(0)
    expect(client.setProperty.mock.calls.map(c => c[1])).toEqual(['AreasToClean_V2', 'Operating_Mode'])
    await vi.advanceTimersByTimeAsync(3000)
    expect(client.getProperties).toHaveBeenCalledTimes(1)
    await controller.stop()
  })

  it('logs and survives a failed command', async () => {
    const { controller, client, log } = setup()
    client.setProperty.mockRejectedValueOnce(new SharkHttpError(500, 'boom'))
    controller.start()
    controller.dispatch({ kind: 'goHome' })
    await vi.advanceTimersByTimeAsync(0)
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('goHome failed'))
    await controller.stop()
  })

  it('backs off on rate limiting and recovers', async () => {
    const { controller, client, log } = setup()
    client.getProperties.mockRejectedValueOnce(new SharkHttpError(429, 'slow down'))
    controller.start()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(log.warn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(59_000)
    expect(client.getProperties).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(client.getProperties).toHaveBeenCalledTimes(2)
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('reachable again'))
    await controller.stop()
  })

  it('emits operationCompletion when a clean ends on the dock', async () => {
    const { controller, endpoint, setCloud } = setup(RUNNING)
    controller.start()
    await vi.advanceTimersByTimeAsync(0)
    setCloud(DOCKED)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(endpoint.triggerEvent).toHaveBeenCalledWith('rvcOperationalState', 'operationCompletion', expect.objectContaining({ completionErrorCode: 0 }))
    await controller.stop()
  })

  it('writes every area back after selectAreas([])', async () => {
    const { controller, endpoint } = setup()
    controller.dispatch({ kind: 'selectAreas', areas: [] })
    await vi.advanceTimersByTimeAsync(250)
    expect(endpoint.setAttribute).toHaveBeenCalledWith('serviceArea', 'selectedAreas', buildAreas(['Kitchen', 'Hall']).map(a => a.areaId))
  })

  it('stops polling after stop()', async () => {
    const { controller, client } = setup()
    controller.start()
    await controller.stop()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(client.getProperties).not.toHaveBeenCalled()
  })
})
