// Mission tracking for the RvcOperationalState operationCompletion event. Pure.
//
// Apple Home (iOS 18.4+) posts a "cleaning finished" notification from
// operationCompletion. matterbridge already emits it itself when a controller
// starts a clean with RvcRunMode Cleaning and later stops it with RvcRunMode
// Idle. Every other way a mission ends (it finishes, goHome, the SharkClean
// app, the robot's own button) is only visible to us through polling, so we
// emit for those - and stay quiet for the one matterbridge handles, to avoid
// a duplicate notification.

import type { MatterState } from './toMatter.js'
import type { MatterCommand } from './toShark.js'

import { RvcOperationalState } from 'matterbridge/matter/clusters'

import { RUN_MODE } from './modes.js'

const { OperationalState, ErrorState } = RvcOperationalState

export interface Mission {
  active: boolean
  startedAt?: number
  pausedMs: number
  pausedSince?: number
  /** Worst error seen during the mission; Shark clears its error on docking. */
  errorStateId: number
  /** A controller started this mission with RvcRunMode Cleaning. */
  startedByController: boolean
  /** matterbridge has already emitted (or will emit) the completion event. */
  completionEmitted: boolean
}

export const NO_MISSION: Mission = {
  active: false,
  pausedMs: 0,
  errorStateId: ErrorState.NoError,
  startedByController: false,
  completionEmitted: false,
}

export interface Completion {
  completionErrorCode: number
  totalOperationalTime: number
  pausedTime: number
}

/**
 * States that end a mission. Not SeekingCharger or EmptyingDustBin: robots
 * with evacuate-and-resume go home mid-mission to empty the bin and then
 * carry on (observed on the RV2930), and a completion event there would be a
 * false "cleaning finished" notification.
 */
const ENDED = new Set<number>([
  OperationalState.Docked,
  OperationalState.Charging,
  OperationalState.Stopped,
])

/** Record what a controller asked for, before the robot reflects it. */
export function noteCommand(mission: Mission, command: MatterCommand): Mission {
  if (command.kind !== 'runMode') {
    return mission
  }
  if (command.mode === RUN_MODE.cleaning) {
    return {
      ...mission,
      startedByController: mission.active ? mission.startedByController : true,
    }
  }
  if (command.mode === RUN_MODE.idle && mission.startedByController) {
    return { ...mission, completionEmitted: true }
  }
  return mission
}

/** Advance the mission from a freshly polled state; `completion` is set when it just ended. */
export function trackMission(mission: Mission, state: MatterState, now: number): { mission: Mission, completion?: Completion } {
  const op = state.operationalState
  if (!mission.active) {
    if (op === OperationalState.Running) {
      return {
        mission: {
          ...NO_MISSION,
          active: true,
          startedAt: now,
          startedByController: mission.startedByController,
        },
      }
    }
    return {
      mission: { ...NO_MISSION, startedByController: mission.startedByController },
    }
  }

  let next: Mission = { ...mission }
  if (state.operationalError.errorStateId !== ErrorState.NoError) {
    next.errorStateId = state.operationalError.errorStateId
  }
  if (op === OperationalState.Paused && next.pausedSince === undefined) {
    next.pausedSince = now
  } else if (op !== OperationalState.Paused && next.pausedSince !== undefined) {
    next.pausedMs += now - next.pausedSince
    next.pausedSince = undefined
  }

  if (!ENDED.has(op)) {
    return { mission: next }
  }

  const pausedMs = next.pausedMs + (next.pausedSince === undefined
    ? 0
    : now - next.pausedSince)
  const completion: Completion | undefined = next.completionEmitted
    ? undefined
    : {
        completionErrorCode: next.errorStateId,
        totalOperationalTime: Math.round((now - (next.startedAt ?? now)) / 1000),
        pausedTime: Math.round(pausedMs / 1000),
      }
  next = { ...NO_MISSION }
  return { mission: next, completion }
}
