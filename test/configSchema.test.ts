import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { LOGIN_URL_FIELD, withLoginUrl, withoutLoginUrl } from '../src/configSchema.js'

const schema = JSON.parse(readFileSync(new URL('../matterbridge-sharkiq.schema.json', import.meta.url), 'utf8'))
const URL_ = `https://login.sharkninja.com/authorize?${'x'.repeat(600)}`

describe('withLoginUrl', () => {
  it('adds a field holding the URL right after the generate button', () => {
    const next = withLoginUrl(schema, URL_)
    const keys = Object.keys(next.properties as object)
    expect(keys[keys.indexOf('generateLoginUrl') + 1]).toBe(LOGIN_URL_FIELD)
    expect((next.properties as any)[LOGIN_URL_FIELD]).toMatchObject({ 'type': 'string', 'default': URL_, 'ui:widget': 'textarea' })
  })

  it('replaces an earlier URL instead of adding a second field', () => {
    const next = withLoginUrl(withLoginUrl(schema, 'https://old'), URL_)
    const keys = Object.keys(next.properties as object)
    expect(keys.filter(k => k === LOGIN_URL_FIELD)).toHaveLength(1)
    expect((next.properties as any)[LOGIN_URL_FIELD].default).toBe(URL_)
  })

  it('does not modify the schema it was given', () => {
    const before = JSON.stringify(schema)
    withLoginUrl(schema, URL_)
    expect(JSON.stringify(schema)).toBe(before)
  })
})

describe('withoutLoginUrl', () => {
  it('removes the field and keeps everything else', () => {
    expect(withoutLoginUrl(withLoginUrl(schema, URL_))).toEqual(schema)
  })
})
