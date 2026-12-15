// The Matter endpoint for one Shark vacuum. This is the only class in the
// plugin besides the platform matterbridge requires: it declares the device's
// fixed shape and turns incoming Matter commands into MatterCommand values.
// It holds no state and makes no decisions.

import type { AreaDef } from './pipeline/areas.js'
import type { MatterState } from './pipeline/toMatter.js'
import type { MatterCommand } from './pipeline/toShark.js'

import { MatterbridgeRvcCleanModeServer, RoboticVacuumCleaner } from 'matterbridge/devices'
import { RvcCleanMode } from 'matterbridge/matter/clusters'

import { toSupportedAreas } from './pipeline/areas.js'
import { DEFAULT_CLEAN_MODE, OPERATIONAL_STATES, RUN_MODE, RUN_MODES, supportedCleanModes } from './pipeline/modes.js'

export interface SharkVacuumIdentity {
  name: string
  /** Ayla DSN: stable, used as the Matter serial number and unique id seed. */
  dsn: string
  model: string
  firmware?: string
}

export interface SharkVacuumOptions {
  identity: SharkVacuumIdentity
  areas: AreaDef[]
  /** State from the first poll, so the endpoint starts out truthful. */
  initial?: MatterState
  /** Server mode (own Matter node and QR code) rather than bridged. */
  serverMode: boolean
  /** Mop-capable model: adds the Mop and Vacuum then Mop clean modes. */
  mopCapable?: boolean
  dispatch: (command: MatterCommand) => void
}

const PLUGIN_VERSION_NUMBER = 1

export class SharkVacuum extends RoboticVacuumCleaner {
  constructor({ identity, areas, initial, serverMode, mopCapable = false, dispatch }: SharkVacuumOptions) {
    super(identity.name, identity.dsn, {
      mode: serverMode ? 'server' : undefined,
      currentRunMode: initial?.runMode ?? RUN_MODE.idle,
      supportedRunModes: RUN_MODES,
      currentCleanMode: initial?.cleanMode ?? DEFAULT_CLEAN_MODE,
      supportedCleanModes: supportedCleanModes(mopCapable),
      operationalState: initial?.operationalState,
      operationalStateList: OPERATIONAL_STATES,
      supportedAreas: toSupportedAreas(areas),
      selectedAreas: [],
      currentArea: null,
      supportedMaps: [],
    })

    const productName = `Shark ${identity.model || 'Robot Vacuum'}`.slice(0, 32)
    const firmware = (identity.firmware ?? '1.0.0').slice(0, 64)
    // Test vendor id 0xFFF1: Shark has not certified this device, and using
    // their real vendor id would misrepresent it.
    this.createDefaultBasicInformationClusterServer(
      identity.name,
      identity.dsn,
      0xFFF1,
      'SharkNinja',
      0x8000,
      productName,
      PLUGIN_VERSION_NUMBER,
      firmware,
      1,
      '1.0.0',
    )
    if (!serverMode) {
      this.createDefaultBridgedDeviceBasicInformationClusterServer(identity.name, identity.dsn, 0xFFF1, 'SharkNinja', productName, PLUGIN_VERSION_NUMBER, firmware)
    }

    this.addCommandHandler('Identify.identify', () => dispatch({ kind: 'identify' }))
    this.addCommandHandler('RvcRunMode.changeToMode', ({ request }) => dispatch({ kind: 'runMode', mode: request.newMode }))
    this.addCommandHandler('RvcCleanMode.changeToMode', ({ request }) => dispatch({ kind: 'cleanMode', mode: request.newMode }))
    this.addCommandHandler('RvcOperationalState.pause', () => dispatch({ kind: 'pause' }))
    this.addCommandHandler('RvcOperationalState.resume', () => dispatch({ kind: 'resume' }))
    this.addCommandHandler('RvcOperationalState.goHome', () => dispatch({ kind: 'goHome' }))
    this.addCommandHandler('ServiceArea.selectAreas', ({ request }) => dispatch({
      kind: 'selectAreas',
      areas: [...request.newAreas],
    }))
  }

  /**
   * Shark accepts a suction change mid-clean, so allow clean mode changes
   * while running. Without DirectModeChange matterbridge rejects them with
   * InvalidInMode whenever the run mode is not Idle.
   */
  override createDefaultRvcCleanModeClusterServer(currentMode?: number, supportedModes?: RvcCleanMode.ModeOption[]): this {
    this.behaviors.require(MatterbridgeRvcCleanModeServer.with(RvcCleanMode.Feature.DirectModeChange), {
      supportedModes: supportedModes ?? [],
      currentMode: currentMode ?? DEFAULT_CLEAN_MODE,
    })
    return this
  }
}
