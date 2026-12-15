// State readings against real property captures from two robots (see
// test/fixtures/*.json `_note` for provenance).

import { readFileSync } from 'node:fs'

import { describe, expect, it, vi } from 'vitest'

import { _update_metadata, create_shark_vacuum } from '../src/sharkiq-js/sharkiq.js'

function fixture(name: string): Record<string, unknown> {
  const props = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
  delete props._note
  return props
}

function vacuumWith(property_values: Record<string, unknown>) {
  const vacuum = create_shark_vacuum({} as any, {
    dsn: 'AC000W000000001',
    key: '',
    oem_model: '',
    product_name: 'Test Shark',
  }, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  })
  vacuum.property_values = property_values
  return vacuum
}

describe('_update_metadata', () => {
  it('reads the trimmed model number the newer API reports', () => {
    const vacuum = vacuumWith(fixture('rv2820-docked'))
    _update_metadata(vacuum)
    expect(vacuum._vac_model_number).toBe('RV2820VEUS')
  })
})
