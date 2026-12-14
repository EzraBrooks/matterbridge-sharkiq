// Pipeline 2: Matter commands -> Shark property writes. Pure.

import type { SharkProps } from '../shark/properties.js'
import type { RoomCleanOptions } from '../shark/rooms.js'
import type { AreaDef } from './areas.js'
import type { MatterState } from './toMatter.js'

import { RvcOperationalState } from 'matterbridge/matter/clusters'

import { OperatingModes, Properties } from '../shark/properties.js'
import { areaFilterWrite } from '../shark/rooms.js'
import { roomsForSelection } from './areas.js'
import { powerForCleanMode, RUN_MODE } from './modes.js'

export type MatterCommand
  = | { kind: 'runMode', mode: number }
    | { kind: 'cleanMode', mode: number }
    | { kind: 'pause' }
    | { kind: 'resume' }
    | { kind: 'goHome' }
    | { kind: 'identify' }
    | { kind: 'selectAreas', areas: number[] }

export interface SharkWrite {
  name: string
  value: unknown
}

export interface CommandContext {
  /** Latest polled properties. */
  props: SharkProps
  /** Latest polled Matter state, if any. */
  state?: MatterState
  /** ServiceArea.selectedAreas as currently on the endpoint. */
  selectedAreas: readonly number[]
  areas: AreaDef[]
  /** Map id the area ids belong to, for the area filter. */
  mapId: string
  roomCleanOptions?: RoomCleanOptions
}

const setMode = (mode: number): SharkWrite => ({ name: Properties.OPERATING_MODE, value: mode })

/** Start a clean: restricted to the selected rooms when there is a real selection. */
function startClean(ctx: CommandContext): SharkWrite[] {
  if (ctx.state?.operationalState === RvcOperationalState.OperationalState.Paused) {
    return [
      setMode(OperatingModes.START),
    ]
  }
  const rooms = roomsForSelection(ctx.selectedAreas, ctx.areas)
  return rooms === undefined
    // Whole home: START alone, like the robot's button and the app.
    ? [
        setMode(OperatingModes.START),
      ]
    : [
        areaFilterWrite(ctx.props, ctx.mapId, rooms, ctx.roomCleanOptions),
        setMode(OperatingModes.START),
      ]
}

export function toShark(command: MatterCommand, ctx: CommandContext): SharkWrite[] {
  switch (command.kind) {
    case 'runMode':
      if (command.mode === RUN_MODE.cleaning) {
        return startClean(ctx)
      }
      return command.mode === RUN_MODE.idle
        ? [
            setMode(OperatingModes.RETURN),
          ]
        : []
    case 'cleanMode': {
      const power = powerForCleanMode(command.mode)
      return power === undefined
        ? []
        : [
            { name: Properties.POWER_MODE, value: power },
          ]
    }
    case 'pause':
      // Shark pauses with STOP; PAUSE is ignored (upstream #88).
      return [
        setMode(OperatingModes.STOP),
      ]
    case 'resume':
      return startClean(ctx)
    case 'goHome':
      return [
        setMode(OperatingModes.RETURN),
      ]
    case 'identify':
      // Unconfirmed on hardware upstream; to be verified.
      return [
        { name: Properties.FIND_DEVICE, value: 1 },
      ]
    case 'selectAreas':
      // Selection lives on the endpoint and is read when a clean starts.
      return []
  }
}

/**
 * iOS sends selectAreas([]) for "all rooms" and then shows only the first
 * room ticked unless selectedAreas lists them all (found in matterbridge-roomba).
 * Returns the ids to write back after matterbridge has stored the empty
 * selection, or undefined when nothing needs doing.
 */
export function selectAreasWriteBack(command: MatterCommand, areas: AreaDef[]): number[] | undefined {
  return command.kind === 'selectAreas' && command.areas.length === 0 && areas.length > 1
    ? areas.map(area => area.areaId)
    : undefined
}
