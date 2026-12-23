// Holding Matterbridge's immediate state until the vacuum takes a command.

import { describe, expect, it } from 'vitest'

import { awaitingModeChange } from '../src/SharkIQMatterPlatform.js'

describe('awaitingModeChange', () => {
  const sent = { at: 1_000, modeBefore: 3 }

  // The RV2930 still reported RETURN (3) ~10 s after a start.
  it('waits while the vacuum still reports the mode it had before the command', () => {
    expect(awaitingModeChange(sent, 3, 4_000)).toBe(true)
    expect(awaitingModeChange(sent, 3, 15_000)).toBe(true)
  })

  it('stops waiting once the vacuum reports another mode', () => {
    expect(awaitingModeChange(sent, 8, 4_000)).toBe(false)
  })

  it('gives up after 20 s, so a command the vacuum ignored is corrected', () => {
    expect(awaitingModeChange(sent, 3, 21_001)).toBe(false)
  })

  it('does not wait with no command outstanding', () => {
    expect(awaitingModeChange(undefined, 3, 4_000)).toBe(false)
  })
})
