// Which Matter attributes changed between two states. Pure.

import type { MatterState } from './toMatter.js'

export interface AttributePatch {
  cluster: 'rvcRunMode' | 'rvcCleanMode' | 'rvcOperationalState' | 'powerSource'
  attribute: string
  value: unknown
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Patches to move the endpoint from `prev` (what we last pushed; undefined on
 * the first poll) to `next`. Ordering matters: operationalState is written
 * before operationalError because matter.js forces the state to Error when an
 * error is set, and we want the error write to have the last word.
 */
export function diff(prev: MatterState | undefined, next: MatterState): AttributePatch[] {
  const patches: AttributePatch[] = []
  const push = (cluster: AttributePatch['cluster'], attribute: string, before: unknown, after: unknown) => {
    if (after !== undefined && (prev === undefined || !sameJson(before, after))) {
      patches.push({ cluster, attribute, value: after })
    }
  }
  push('rvcRunMode', 'currentMode', prev?.runMode, next.runMode)
  push('rvcCleanMode', 'currentMode', prev?.cleanMode, next.cleanMode)
  push('rvcOperationalState', 'operationalState', prev?.operationalState, next.operationalState)
  push('rvcOperationalState', 'operationalError', prev?.operationalError, next.operationalError)
  push('powerSource', 'batPercentRemaining', prev?.batPercentRemaining, next.batPercentRemaining)
  push('powerSource', 'batChargeLevel', prev?.batChargeLevel, next.batChargeLevel)
  push('powerSource', 'batChargeState', prev?.batChargeState, next.batChargeState)
  return patches
}
