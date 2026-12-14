import { describe, expect, it } from 'vitest'

import { flattenAylaProperties } from '../../src/shark/ayla.js'
import { ERROR_MESSAGES } from '../../src/shark/properties.js'
import { isVacuum, readBattery, readFault, readFlag, readModelAndSerial, readOperatingMode, readWaterTank } from '../../src/shark/readers.js'
import { flattenSkegoxState, toSkegoxDevice, userIdFromIdToken } from '../../src/shark/skegox.js'
import { fakeJwt } from '../helpers.js'

describe('readFlag', () => {
  it('accepts every shape the APIs report a flag in', () => {
    for (const truthy of [true, 1, '1', 'true', 'True']) {
      expect(readFlag(truthy)).toBe(true)
    }
    for (const falsy of [false, 0, '0', 'false']) {
      expect(readFlag(falsy)).toBe(false)
    }
  })

  it('keeps "not reported" distinct from false', () => {
    for (const missing of [undefined, null, '']) {
      expect(readFlag(missing)).toBeUndefined()
    }
  })
})

describe('readBattery', () => {
  it('reads numbers and numeric strings, clamped', () => {
    expect(readBattery({ Battery_Capacity: 57, Charging_Status: 1 })).toEqual({ percent: 57, charging: true })
    expect(readBattery({ Battery_Capacity: '80' }).percent).toBe(80)
    expect(readBattery({ Battery_Capacity: 140 }).percent).toBe(100)
  })

  it('reports an unknown battery as undefined, not zero', () => {
    expect(readBattery({}).percent).toBeUndefined()
  })
})

describe('readFault', () => {
  it('reports nothing for code 0 or no code', () => {
    expect(readFault({ Error_Code: 0 })).toBeUndefined()
    expect(readFault({})).toBeUndefined()
  })

  it('uses the vacuum\'s own wording', () => {
    expect(readFault({ Error_Code: '4' })).toEqual({ code: 4, message: ERROR_MESSAGES[4] })
  })

  it('still reports an unknown code, with the numbers', () => {
    const fault = readFault({ Error_Code: 99, Extended_Error_Code: 12 })
    expect(fault).toMatchObject({ code: 99, extendedCode: 12 })
    expect(fault?.message).toContain('99')
  })
})

describe('readWaterTank', () => {
  it('only needs a refill when installed and empty', () => {
    expect(readWaterTank({ WaterTankInstalled: 1, Water_Tank_Empty: 1 }).needsRefill).toBe(true)
    expect(readWaterTank({ WaterTankInstalled: 0, Water_Tank_Empty: 1 }).needsRefill).toBe(false)
    expect(readWaterTank({}).needsRefill).toBe(false)
  })
})

describe('misc readers', () => {
  it('reads known operating modes only', () => {
    expect(readOperatingMode({ Operating_Mode: '3' })).toBe(3)
    expect(readOperatingMode({ Operating_Mode: 9 })).toBeUndefined()
  })

  it('identifies vacuums by Operating_Mode', () => {
    expect(isVacuum({ Operating_Mode: 0 })).toBe(true)
    expect(isVacuum({ Grill_Temp: 200 })).toBe(false)
  })

  it('splits model and serial', () => {
    expect(readModelAndSerial({ Device_Serial_Num: 'RV2800AF  ABC123' })).toEqual({ model: 'RV2800AF', serial: 'ABC123' })
    expect(readModelAndSerial({})).toEqual({})
  })
})

describe('flattenAylaProperties', () => {
  it('strips prefixes and prefers reported (GET_) over commanded (SET_) values', () => {
    expect(flattenAylaProperties([
      {
        property: { name: 'GET_Operating_Mode', value: 0 },
      },
      {
        property: { name: 'SET_Operating_Mode', value: 2 },
      },
      {
        property: { name: 'SET_Find_Device', value: 0 },
      },
      {
        property: { name: 'GET_Battery_Capacity', value: 90 },
      },
    ])).toEqual({ Operating_Mode: 0, Find_Device: 0, Battery_Capacity: 90 })
  })
})

describe('skegox helpers', () => {
  it('takes the user id from the JWT subject, minus the provider', () => {
    expect(userIdFromIdToken(fakeJwt('auth0|user123'))).toBe('user123')
    expect(userIdFromIdToken(fakeJwt('plain'))).toBe('plain')
  })

  it('links a device to its Ayla DSN through the battery serial', () => {
    expect(toSkegoxDevice({
      registry: { Battery_Serial_Num: 'ab12-dev9', Model_Number: 'RV2800' },
      connectivityStatus: { connected: true },
    }, 'dev9', 'hh1')).toEqual({
      dsn: 'AB12',
      deviceId: 'dev9',
      householdId: 'hh1',
      name: 'RV2800',
      model: 'RV2800',
      connected: true,
    })
    expect(toSkegoxDevice({ registry: {} }, 'dev9', 'hh1')).toBeUndefined()
  })

  it('names an unnamed device rather than leaving it blank (upstream #91)', () => {
    expect(toSkegoxDevice({
      registry: { Battery_Serial_Num: 'X-abcd1234' },
    }, 'abcd1234', 'h')?.name).toBe('Shark 1234')
  })

  it('merges telemetry with reported shadow values, unwrapping { value }', () => {
    expect(flattenSkegoxState({
      telemetry: { Battery_Capacity: 50 },
      shadow: {
        properties: {
          reported: {
            Operating_Mode: { value: 2 },
            DockedStatus: 0,
          },
        },
      },
    })).toEqual({ Battery_Capacity: 50, Operating_Mode: 2, DockedStatus: 0 })
  })
})
