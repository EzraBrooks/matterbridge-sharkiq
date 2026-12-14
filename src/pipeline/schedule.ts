// Poll scheduling. Pure.

import type { MatterState } from './toMatter.js'

import { RvcOperationalState } from 'matterbridge/matter/clusters'

const { OperationalState } = RvcOperationalState

export interface PollIntervals {
  /** While idle on the dock. */
  idleMs: number
  /** While cleaning, returning or self-emptying. */
  activeMs: number
}

export type PollOutcome
  = | { kind: 'ok' }
    | { kind: 'rateLimited', consecutive: number }
    | { kind: 'error', consecutive: number }

const ACTIVE = new Set<number>([
  OperationalState.Running,
  OperationalState.Paused,
  OperationalState.SeekingCharger,
  OperationalState.EmptyingDustBin,
  OperationalState.CleaningMop,
])

const MAX_RATE_LIMIT_BACKOFF_MS = 15 * 60_000
const MAX_ERROR_BACKOFF_MS = 10 * 60_000

export function nextDelay(state: MatterState | undefined, outcome: PollOutcome, intervals: PollIntervals): number {
  switch (outcome.kind) {
    case 'ok':
      return state !== undefined && ACTIVE.has(state.operationalState)
        ? intervals.activeMs
        : intervals.idleMs
    case 'rateLimited':
      return Math.min(Math.max(intervals.idleMs, 60_000) * 2 ** (outcome.consecutive - 1), MAX_RATE_LIMIT_BACKOFF_MS)
    case 'error':
      return Math.min(Math.max(intervals.activeMs, 15_000) * 2 ** (outcome.consecutive - 1), MAX_ERROR_BACKOFF_MS)
  }
}

/** Poll this soon after sending a command; the cloud takes ~1s to reflect it. */
export const COMMAND_SETTLE_MS = 3000
