import { describe, expect, it } from 'vitest'

import { areaFilterWrite, chooseAreaFilterProperty, encodeRoomListV2, encodeRoomListV3, parseRoomList, ROOM_CLEAN_PRESETS } from '../../src/shark/rooms.js'

describe('parseRoomList', () => {
  it('splits the map id from the rooms', () => {
    expect(parseRoomList('6ABE3ECC:Kitchen:Dining Room')).toEqual({
      mapId: '6ABE3ECC',
      rooms: ['Kitchen', 'Dining Room'],
    })
  })

  it('treats missing, empty and non-string values as no rooms', () => {
    for (const raw of [undefined, null, '', 42]) {
      expect(parseRoomList(raw)).toEqual({ mapId: '', rooms: [] })
    }
  })

  it('distinguishes a map with no rooms', () => {
    expect(parseRoomList('6ABE3ECC')).toEqual({ mapId: '6ABE3ECC', rooms: [] })
  })
})

// Pinned byte for byte from captures on an RV2800AF-UK (upstream #41).
describe('encodeRoomListV3', () => {
  const STANDARD = '{"areas_to_clean":{"UserRoom":["Kitchen"]},"clean_count":1,"floor_id":"6ABE3ECC","cleantype":"dry"}'
  const MATRIX = '{"areas_to_clean":{"UltraClean":["Kitchen"]},"clean_count":2,"floor_id":"6ABE3ECC","cleantype":"dry"}'

  it('reproduces the app\'s plain "Clean" payload', () => {
    expect(encodeRoomListV3(['Kitchen'], '6ABE3ECC')).toBe(STANDARD)
  })

  it('reproduces the app\'s "Matrix Clean" payload', () => {
    expect(encodeRoomListV3(['Kitchen'], '6ABE3ECC', ROOM_CLEAN_PRESETS.matrix)).toBe(MATRIX)
  })

  it('keeps room names verbatim', () => {
    expect(JSON.parse(encodeRoomListV3(['Dining Room', 'Downstairs Toilet'], 'X')).areas_to_clean.UserRoom)
      .toEqual(['Dining Room', 'Downstairs Toilet'])
  })
})

// Vectors computed with homebridge-sharkiq's original _encode_room_list.
describe('encodeRoomListV2', () => {
  it('matches the upstream encoder', () => {
    expect(encodeRoomListV2(['Kitchen'], '6ABE3ECC')).toBe('gAELygITCgdLaXRjaGVuGgg2QUJFM0VDQw==')
    expect(encodeRoomListV2(['Kitchen', 'Dining Room'], '6ABE3ECC')).toBe('gAELygIgCgdLaXRjaGVuCgtEaW5pbmcgUm9vbRoINkFCRTNFQ0M=')
  })

  it('uses the whole-home placeholder for no rooms', () => {
    expect(encodeRoomListV2([], 'X')).toBe('*')
  })
})

describe('chooseAreaFilterProperty', () => {
  it('uses V3 whenever the vacuum reports it, even empty', () => {
    expect(chooseAreaFilterProperty({ AreasToClean_V2: '*', AreasToClean_V3: '' })).toBe('AreasToClean_V3')
  })

  it('falls back to V2', () => {
    expect(chooseAreaFilterProperty({})).toBe('AreasToClean_V2')
  })
})

describe('areaFilterWrite', () => {
  it('encodes for the property the vacuum listens to, with its map id', () => {
    const props = { Robot_Room_List: '6ABE3ECC:Kitchen:Hall', AreasToClean_V3: '' }
    expect(areaFilterWrite(props, ['Kitchen'])).toEqual({
      name: 'AreasToClean_V3',
      value: encodeRoomListV3(['Kitchen'], '6ABE3ECC'),
    })
  })
})
