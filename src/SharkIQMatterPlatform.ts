import type { RvcOperationalState, RvcRunMode, ServiceArea } from 'matterbridge/matter/clusters'

import type { SharkIqVacuum } from './sharkiq-js/sharkiq.js'

import { MatterbridgeRvcCleanModeServer, MatterbridgeRvcOperationalStateServer, RoboticVacuumCleaner } from 'matterbridge/devices'
import { CommonAreaNamespaceTag } from 'matterbridge/matter'
import { RvcCleanMode } from 'matterbridge/matter/clusters'

import { TIMEOUTS } from './constants.js'
import { createPromiseRejectionHandler } from './errorHandling.js'
import { SharkIQPlatform } from './platform.js'
import { _update_metadata, areaIdsToRoomNames, battery, buildServiceAreaCluster, cancel_clean, clean_rooms, cleanTypeForMode, fault, find_device, get_property_value, get_room_list, get_room_names, is_paused, isKnownCleanMode, isMopCleanMode, load_room_map, MATTER_CLEAN_MODES, MATTER_ERROR_STATE, MATTER_MOP_CLEAN_MODES, MATTER_OPERATIONAL_STATE, matterCleanMode, matterOperationalError, matterPowerSourceState, matterRunState, mop_plate_attached, operating_mode, OperatingModes, PAUSED_OPERATING_MODE, power_mode, Properties, readCleaningParameters, set_operating_mode, set_property_value, update, water_tank } from './sharkiq-js/sharkiq.js'
import { safeTimerMs } from './utils.js'

/**
 * How long to wait after a command before re-reading the vacuum (#88).
 *
 * Long enough for the cloud to have taken the command — measured at about a
 * second on a real vacuum — and short enough that Home is not left showing the
 * old state. The periodic poll still runs regardless.
 */
const COMMAND_SETTLE_DELAY = 3000

/**
 * How long after a command the periodic poll stays out of the way. A poll
 * landing before the cloud has taken the command read the old state and
 * undid the change Matterbridge had already shown - a start flashed back to
 * idle, a return to the dock back to running - until the next read. The
 * refresh after {@link COMMAND_SETTLE_DELAY} reports the outcome instead.
 */
const COMMAND_QUIET_PERIOD = COMMAND_SETTLE_DELAY + 2000

/**
 * The commands that change the vacuum's Operating_Mode. After one, the state
 * Matterbridge showed straight away is kept until the vacuum reports a
 * different Operating_Mode, for at most {@link COMMAND_HOLD_LIMIT}. The RV2930
 * reported its old Operating_Mode for ~10 s after a start, so a read after
 * 3 s showed it docked and idle between two "running" states.
 */
const MODE_COMMANDS = new Set([
  'rvcRunMode.changeToMode',
  'rvcOperationalState.pause',
  'rvcOperationalState.resume',
  'rvcOperationalState.goHome',
])
const COMMAND_HOLD_LIMIT = 20000

/** Whether the vacuum has yet to take a mode command sent at `pending.at`. */
export function awaitingModeChange(pending: { at: number, modeBefore: unknown } | undefined, mode: unknown, now: number): boolean {
  return pending !== undefined && now - pending.at < COMMAND_HOLD_LIMIT && mode === pending.modeBefore
}

/**
 * Whether an attribute already holds a value. Structs (operationalError) are
 * compared field by field: the stored copy is a different object every read.
 */
function holds(current: unknown, value: unknown): boolean {
  if (typeof value === 'object' && value !== null && typeof current === 'object' && current !== null) {
    return Object.entries(value).every(([key, field]) => (current as Record<string, unknown>)[key] === field)
  }
  return current === value
}

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')

const AREA_ALIASES: Record<string, keyof typeof CommonAreaNamespaceTag> = {
  living: 'LivingRoom',
  dining: 'Dining',
  diningroom: 'Dining',
  masterbedroom: 'PrimaryBedroom',
  masterbathroom: 'PrimaryBathroom',
  bath: 'Bathroom',
  wc: 'Toilet',
  hall: 'Hallway',
  laundry: 'LaundryRoom',
  utility: 'UtilityRoom',
  tvroom: 'MediaTvRoom',
  playroom: 'PlayRoom',
  entry: 'Entryway',
  stairs: 'Staircase',
}

/** Area tag names, longest first so "guestbedroom" beats "bedroom". */
const AREA_TAGS = (Object.keys(CommonAreaNamespaceTag) as Array<keyof typeof CommonAreaNamespaceTag>)
  .filter(key => !key.startsWith('Reserved'))
  .sort((a, b) => b.length - a.length)

/**
 * Best-effort Matter area type for a room name, so controllers can show an
 * icon: an exact alias first, then the longest tag name contained in the
 * room name ("Downstairs Toilet" -> Toilet). Null when nothing fits.
 */
export function areaTypeForRoom(room: string): number | null {
  const name = normalize(room)
  const alias = AREA_ALIASES[name]
  if (alias) {
    return CommonAreaNamespaceTag[alias].tag
  }
  const key = AREA_TAGS.find(tag => name.includes(normalize(tag)))
    ?? Object.entries(AREA_ALIASES).sort(([a], [b]) => b.length - a.length).find(([alias]) => name.includes(alias))?.[1]
  return key ? CommonAreaNamespaceTag[key].tag : null
}

/**
 * A `RoboticVacuumCleaner` whose suction can change mid-clean.
 *
 * The vacuum takes a suction change while cleaning, but without the
 * DirectModeChange feature Matterbridge rejects a clean mode change with
 * InvalidInMode whenever the run mode is not Idle - after the handler has
 * already sent it, so the vacuum changed and the controller reported a
 * failure. The constructor installs the clean mode server itself and
 * matter.js will not swap it afterwards, hence the override.
 */
class SharkVacuumCleaner extends RoboticVacuumCleaner {
  override createDefaultRvcCleanModeClusterServer(currentMode?: number, supportedModes?: RvcCleanMode.ModeOption[]): this {
    this.behaviors.require(MatterbridgeRvcCleanModeServer.with(RvcCleanMode.Feature.DirectModeChange), {
      supportedModes: supportedModes ?? [],
      currentMode: currentMode ?? 0,
    })
    return this
  }
}

/**
 * Build the Matter `RoboticVacuumCleaner` endpoint for a vacuum.
 *
 * `serverMode` gives the vacuum its own Matter node and pairing code instead
 * of bridging it through Matterbridge.
 */
export function createMatterAccessory(vacuumDevice: SharkIqVacuum, serverMode: boolean): RoboticVacuumCleaner {
  // ServiceArea: room selection, from the vacuum's own map (#41). Matterbridge
  // always declares the cluster, so a vacuum that reports no room list gets an
  // empty area list rather than Matterbridge's example rooms.
  const serviceArea = buildServiceAreaCluster(get_room_list(vacuumDevice), get_room_names(vacuumDevice))
  // Mop-capable models also get the Mop and Vacuum then Mop modes.
  const cleanModes = [
    ...MATTER_CLEAN_MODES,
    ...(readCleaningParameters(get_property_value(vacuumDevice, Properties.CLEANING_PARAMETERS)).mopCapable
      ? MATTER_MOP_CLEAN_MODES
      : []),
  ].map(mode => ({
    ...mode,
    modeTags: [...mode.modeTags],
  })) as RvcCleanMode.ModeOption[]
  const matterAccessory = new SharkVacuumCleaner(vacuumDevice._name.toString(), vacuumDevice._dsn, {
    mode: serverMode ? 'server' : undefined,
    supportedRunModes: [
      {
        label: 'Idle',
        mode: 0,
        modeTags: [
          { value: 16384 },
        ],
      },
      {
        label: 'Cleaning',
        mode: 1,
        modeTags: [
          { value: 16385 },
        ],
      },
    ] as RvcRunMode.ModeOption[],
    currentRunMode: 0,
    // Suction level. Previously only reachable on HAP, where it is a fan
    // speed slider - Matter users had no way to change it at all (#88).
    supportedCleanModes: cleanModes,
    currentCleanMode: power_mode(vacuumDevice) ?? 0,
    // An icon for each area, from its name
    supportedAreas: serviceArea.supportedAreas.map(area => ({
      ...area,
      areaInfo: {
        ...area.areaInfo,
        locationInfo: {
          ...area.areaInfo.locationInfo,
          areaType: areaTypeForRoom(area.areaInfo.locationInfo.locationName),
        },
      },
    })) as ServiceArea.Area[],
    selectedAreas: serviceArea.selectedAreas,
    currentArea: null,
    supportedMaps: serviceArea.supportedMaps,
    // operationalStateLabel is only permitted on manufacturer-specific
    // states (IDs 128-191). Matter.js rejects it on the standard states
    // below (0-66) as a conformance error and rolls back the whole
    // registration (#83), so only the IDs are supplied. The list must
    // still include the Error state (id 3) or the server also rolls back
    // (#79).
    operationalStateList: [
      { operationalStateId: 0 },
      { operationalStateId: 1 },
      { operationalStateId: 2 },
      { operationalStateId: 3 },
      { operationalStateId: 64 },
      { operationalStateId: 65 },
      { operationalStateId: 66 },
      // EmptyingDustBin and CleaningMop (Matter 1.4), for self-emptying and
      // pad-washing docks.
      { operationalStateId: 67 },
      { operationalStateId: 68 },
    ],
    operationalState: 66 as RvcOperationalState.OperationalState,
  })
  const model = vacuumDevice._vac_model_number || 'Unknown'
  // Test vendor id 0xFFF1: Shark has not certified this device.
  matterAccessory.createDefaultBasicInformationClusterServer(vacuumDevice._name.toString(), vacuumDevice._dsn, 0xFFF1, 'Shark', 0x8000, model, 1, '1.0.0', 1, '1.0.0')
  if (!serverMode) {
    matterAccessory.createDefaultBridgedDeviceBasicInformationClusterServer(vacuumDevice._name.toString(), vacuumDevice._dsn, 0xFFF1, 'Shark', model, 1, '1.0.0')
  }
  return matterAccessory
}

/**
 * SharkIQMatterPlatform
 *
 * Registers each robot vacuum as a native Matter `RoboticVacuumCleaner`
 * endpoint. State is kept up-to-date by periodic polling that writes the
 * endpoint's attributes directly.
 */
export class SharkIQMatterPlatform extends SharkIQPlatform {
  // Registered Matter endpoints, by DSN
  public readonly matterAccessories: Map<string, RoboticVacuumCleaner> = new Map()

  /**
   * A function per vacuum that re-reads the cloud and pushes the result into
   * Matter. Registered by the polling loop, and called by the command handlers
   * so a command is reflected in Home straight away instead of waiting for the
   * next poll — up to a 30 second wait, which reads as an unresponsive
   * accessory even though the vacuum obeyed within a second (#88).
   */
  private readonly matterPollTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly matterRefreshers: Map<string, () => Promise<void>> = new Map()
  // When each vacuum last received a command, by DSN
  private readonly lastCommandAt = new Map<string, number>()
  // Operating_Mode when a mode command arrived, until the vacuum reports another, by DSN
  private readonly pendingModeChange = new Map<string, { at: number, modeBefore: unknown }>()
  // Vacuums a poll has seen cleaning, whose mission has not ended yet
  private readonly missionsInProgress = new Set<string>()

  protected override shutdownPolling(): void {
    this.matterPollTimers.forEach(timer => clearTimeout(timer))
    this.matterPollTimers.clear()
  }

  /**
   * Matterbridge holds attribute writes until the devices are configured, so
   * polling starts here rather than at registration.
   */
  override async onConfigure(): Promise<void> {
    await super.onConfigure()
    this.vacuumDevices
      .filter(vacuumDevice => this.matterAccessories.has(vacuumDevice._dsn))
      .forEach(vacuumDevice => this._startVacuumPolling(vacuumDevice._dsn, vacuumDevice))
  }

  /**
   * Register vacuums as Matter `RoboticVacuumCleaner` devices.
   */
  protected async discoverDevices(): Promise<void> {
    await this._registerMatterDevices()
  }

  /**
   * Register all discovered vacuum devices with Matterbridge.
   *
   * For each vacuum:
   * - Builds a `RoboticVacuumCleaner` endpoint and wires its command handlers.
   * - Registers it; polling starts in `onConfigure`.
   */
  private async _registerMatterDevices(): Promise<void> {
    const serverMode = this.config.externalAccessory !== false

    for (const vacuumDevice of this.vacuumDevices) {
      const uuid = vacuumDevice._dsn

      // Read the live state before building the device. The vacuums were
      // listed from the Ayla API, whose copy is months stale for vacuums that
      // have moved to the newer SharkNinja API: building from it gave the
      // areas a different room list from the one room cleans later used, so a
      // room clean could start in the wrong room.
      await update(vacuumDevice, [])
      _update_metadata(vacuumDevice)
      const roomMap = await load_room_map(vacuumDevice)
      this.log.info(`${vacuumDevice._name}: ${roomMap.rooms.length > 0
        ? `rooms ${roomMap.names.join(', ')}`
        : 'no room list reported; room cleaning unavailable'}.`)

      const matterAccessory = createMatterAccessory(vacuumDevice, serverMode)
      // Matterbridge runs a handler before applying the command itself and
      // does not wait for it, so the cloud request is started and left to run.
      for (const [cluster, commands] of Object.entries(this._buildMatterHandlers(uuid, vacuumDevice))) {
        for (const [command, handler] of Object.entries(commands)) {
          matterAccessory.addCommandHandler(`${cluster[0].toUpperCase()}${cluster.slice(1)}.${command}` as any, ({ request }) => {
            this.lastCommandAt.set(uuid, Date.now())
            if (MODE_COMMANDS.has(`${cluster}.${command}`)) {
              this.pendingModeChange.set(uuid, {
                at: Date.now(),
                modeBefore: operating_mode(vacuumDevice),
              })
            }
            void handler(request ?? {})
          })
        }
      }

      try {
        this.setSelectDevice(vacuumDevice._dsn, vacuumDevice._name, undefined, 'hub')
        await this.registerDevice(matterAccessory)
        this.matterAccessories.set(uuid, matterAccessory)
        this.log.info(`Registered Matter device for vacuum: ${vacuumDevice._name.toString()} (${vacuumDevice._dsn})`)
      } catch (error) {
        this.log.error(`Failed to register ${vacuumDevice._name} (${vacuumDevice._dsn}): ${error}`)
      }
    }
  }

  /**
   * Build Matter command handlers for an RVC accessory.
   *
   * Two clusters carry the control commands, and different controllers use
   * different ones:
   *
   * - `rvcRunMode.changeToMode` - switching between the Idle and Cleaning modes.
   * - `rvcOperationalState.pause` / `resume` / `goHome` - Apple Home's tile uses
   *   these. Its play button sends `resume`, its pause button `pause`, and the
   *   dock button `goHome`. Without handlers for them the plugin returned
   *   `UnsupportedCommand` and the vacuum never moved (#68).
   *
   * `resume` maps to a fresh start when the vacuum is docked or idle, and to a
   * plain resume-in-place when it is already paused mid-clean.
   */
  private _buildMatterHandlers(uuid: string, vacuumDevice: SharkIqVacuum): Record<string, Record<string, (request: any) => Promise<void>>> {
    // Anything that changes the vacuum calls this, so Home is told promptly
    // rather than up to a poll interval later (#88).
    const commandSent = () => this._refreshMatterStateAfterCommand(uuid)

    // Rooms the controller has selected, as area ids. Held here rather than read
    // back from the cluster so a clean uses whatever was chosen most recently,
    // and cleared once used so the next plain "start" is a whole-house clean
    // again rather than silently repeating the last room.
    let selectedAreaIds: number[] = []

    const startCleaning = () => {
      const rooms = areaIdsToRoomNames(selectedAreaIds, get_room_list(vacuumDevice) ?? [])
      selectedAreaIds = []
      if (rooms.length > 0) {
        this.log.info(`Matter asked for a clean of: ${rooms.join(', ')}`)
      }
      // The clean mode the controller has selected decides whether this clean
      // vacuums, mops, or does both.
      const cleanType = cleanTypeForMode(this.matterAccessories.get(uuid)?.getAttribute('rvcCleanMode', 'currentMode'))
      // An empty list means a whole-house clean. It must stay empty rather than
      // becoming an empty area filter - that is what stopped the vacuum leaving
      // the dock in #68.
      return clean_rooms(vacuumDevice, rooms, cleanType)
        .then(commandSent)
        .catch(createPromiseRejectionHandler(this.log, 'Matter start cleaning'))
    }
    const returnToDock = () => cancel_clean(vacuumDevice)
      .then(commandSent)
      .catch(createPromiseRejectionHandler(this.log, 'Matter return to dock'))

    return {
      rvcRunMode: {
        changeToMode: async ({ newMode }: { newMode: number }) => {
          if (newMode === 1) {
            await startCleaning()
          } else {
            await returnToDock()
          }
        },
      },
      rvcCleanMode: {
        changeToMode: async ({ newMode }: { newMode: number }) => {
          if (isMopCleanMode(newMode)) {
            // Nothing to write: the vacuum has no mop setting of its own.
            const label = MATTER_MOP_CLEAN_MODES.find(m => m.mode === newMode)?.label
            this.log.info(`Matter chose ${label} for the next clean.`)
            return
          }
          if (!isKnownCleanMode(newMode)) {
            this.log.warn(`Matter asked for clean mode ${newMode}, which this vacuum does not have - ignoring.`)
            return
          }
          const label = MATTER_CLEAN_MODES.find(m => m.mode === newMode)?.label ?? String(newMode)
          this.log.info(`Matter set the suction level to ${label}.`)
          await set_property_value(vacuumDevice, Properties.POWER_MODE, newMode)
            .then(commandSent)
            .catch(createPromiseRejectionHandler(this.log, 'Matter set clean mode'))
        },
      },
      serviceArea: {
        selectAreas: async ({ newAreas }: { newAreas: number[] }) => {
          const rooms = get_room_list(vacuumDevice) ?? []
          const names = areaIdsToRoomNames(newAreas ?? [], rooms)
          if ((newAreas ?? []).length > 0 && names.length === 0) {
            // Every id was unrecognised, most likely a stale selection from a
            // renamed or reordered map. Say so rather than quietly cleaning
            // the whole house when the user asked for one room.
            this.log.warn(`Matter selected area(s) ${(newAreas ?? []).join(', ')} which are not on this vacuum's map - ignoring the selection.`)
            selectedAreaIds = []
            return
          }
          selectedAreaIds = newAreas ?? []
          this.log.debug(`Matter selected area(s): ${names.join(', ') || 'none'}`)
        },
        skipArea: async () => {
          // Skipping the area in progress is not something the Shark API exposes.
          this.log.debug('Matter asked to skip the current area, which this vacuum does not support.')
        },
      },
      rvcOperationalState: {
        resume: async () => {
          // Resume in place if a clean is paused, otherwise start a fresh clean.
          // ⚠️ Paused is PAUSED_OPERATING_MODE (STOP), not OperatingModes.PAUSE -
          // testing for PAUSE here never matched, so a paused vacuum was sent a
          // whole fresh clean instead of being resumed (#88).
          if (is_paused(vacuumDevice)) {
            await set_operating_mode(vacuumDevice, OperatingModes.START)
              .then(commandSent)
              .catch(createPromiseRejectionHandler(this.log, 'Matter resume cleaning'))
          } else {
            await startCleaning()
          }
        },
        pause: async () => {
          // ⚠️ PAUSED_OPERATING_MODE, not OperatingModes.PAUSE - writing PAUSE
          // does nothing on this vacuum, so Home showed Paused while it carried
          // on cleaning (#88).
          await set_operating_mode(vacuumDevice, PAUSED_OPERATING_MODE)
            .then(commandSent)
            .catch(createPromiseRejectionHandler(this.log, 'Matter pause cleaning'))
        },
        goHome: async () => {
          await returnToDock()
        },
      },
      // "Play Sound to Locate" in Home. Without a handler the button appeared
      // but did nothing at all, since nothing was ever sent (#88).
      identify: {
        identify: async () => {
          this.log.info(`${vacuumDevice._name}: playing a sound to locate it`)
          await find_device(vacuumDevice)
            .then(commandSent)
            .catch(createPromiseRejectionHandler(this.log, 'Matter locate vacuum'))
        },
      },
    }
  }

  /**
   * Write a cluster's attributes on a registered endpoint, skipping those that
   * already hold the value and those the endpoint does not have.
   */
  private async updateAccessoryState(uuid: string, cluster: string, attributes: Record<string, unknown>): Promise<void> {
    const matterAccessory = this.matterAccessories.get(uuid)
    if (!matterAccessory) {
      return
    }
    for (const [attribute, value] of Object.entries(attributes)) {
      if (matterAccessory.hasAttributeServer(cluster, attribute) && !holds(matterAccessory.getAttribute(cluster, attribute), value)) {
        await matterAccessory.setAttribute(cluster, attribute, value as any, this.log)
      }
    }
  }

  /**
   * "Cleaning finished": the operationCompletion event, which Apple Home (iOS
   * 18.4+) turns into a notification.
   *
   * Matterbridge begins an operation when a controller starts a clean, and
   * completes it - emitting the event - when a controller sets the Idle run
   * mode. Every other way a clean starts or ends (the SharkClean app, a
   * schedule, the robot's button, the robot finishing) is only visible to
   * polling, so the same two methods are called from here: an operation
   * already begun is not restarted, and one already completed emits nothing,
   * so the notification never comes twice.
   *
   * A clean ends once the robot is back on the dock (or stopped) with the
   * mission over. Trips home mid-mission to empty the bin or recharge, and
   * the pad wash after a mop, keep the Cleaning run mode and end nothing. Only
   * a clean a poll has actually seen counts, so a poll that lands before the
   * cloud has taken a start command cannot end it.
   */
  private async trackMission(uuid: string, vacuumDevice: SharkIqVacuum, operationalState: number, cleaning: boolean): Promise<void> {
    const matterAccessory = this.matterAccessories.get(uuid)
    if (!matterAccessory) {
      return
    }
    if (cleaning) {
      this.missionsInProgress.add(uuid)
      await matterAccessory.act(agent => agent.get(MatterbridgeRvcOperationalStateServer).beginOperation())
      return
    }
    const ended = [MATTER_OPERATIONAL_STATE.docked, MATTER_OPERATIONAL_STATE.charging, MATTER_OPERATIONAL_STATE.stopped] as number[]
    if (this.missionsInProgress.has(uuid) && ended.includes(operationalState)) {
      this.missionsInProgress.delete(uuid)
      this.log.info(`${vacuumDevice._name}: clean finished.`)
      await matterAccessory.act(agent => agent.get(MatterbridgeRvcOperationalStateServer).completeOperation())
    }
  }

  /**
   * Write the operational state and error.
   *
   * ⚠️ Order matters. matter.js forces the state to Error whenever an error is
   * set, and clears the error whenever the state moves away from Error.
   * Setting the state first and the error second lets a real fault take
   * precedence over "Docked", and lets a cleared fault fall back to the true
   * state.
   *
   * ⚠️ While a fault lasts, the state is left alone. Writing it every poll
   * cleared the error, which the next write set again: on a mop running dry
   * the state flipped between Error and Running every poll, and Apple Home
   * announced each return to Running as the clean starting.
   */
  private async updateOperationalState(uuid: string, operationalState: number, operationalError: { errorStateId: number, errorStateDetails?: string }): Promise<void> {
    if (operationalError.errorStateId === MATTER_ERROR_STATE.noError) {
      await this.updateAccessoryState(uuid, 'rvcOperationalState', { operationalState })
    }
    await this.updateAccessoryState(uuid, 'rvcOperationalState', { operationalError })
  }

  /**
   * Start a periodic polling loop that fetches live vacuum state from the Shark
   * cloud and pushes updates into Matter cluster attributes.
   */
  private _startVacuumPolling(uuid: string, vacuumDevice: SharkIqVacuum): void {
    // Clamped: this value is used as a timer delay in milliseconds, and past
    // 2147483647 a Node timer does not throw - it quietly becomes 1 ms, which
    // would poll the vacuum a thousand times a second.
    const dockedUpdateInterval = safeTimerMs(this.config.dockedUpdateInterval || TIMEOUTS.DEFAULT_DOCKED_UPDATE_INTERVAL)
    // Out cleaning or on its way home, poll quickly so Home follows along;
    // sitting on the dock, at the configured interval.
    let active = false
    const invertDockedStatus = this.config.invertDockedStatus || false

    const commandSince = (time: number) => (this.lastCommandAt.get(uuid) ?? 0) >= time
    const updateMatterState = async (periodic = false) => {
      const startedAt = Date.now()
      if (periodic && commandSince(startedAt - COMMAND_QUIET_PERIOD)) {
        return
      }
      try {
        await update(vacuumDevice, [
          Properties.DOCKED_STATUS,
          Properties.OPERATING_MODE,
          Properties.POWER_MODE,
          Properties.BATTERY_CAPACITY,
          Properties.CHARGING_STATUS,
          // ⚠️ An attribute that is never fetched stays at its default forever,
          // so anything pushed to Matter below has to be listed here too (#88).
          Properties.ERROR_CODE,
          Properties.EXTENDED_ERROR_CODE,
          Properties.WATER_TANK_INSTALLED,
          Properties.WATER_TANK_EMPTY,
          Properties.MOP_PLATE_ATTACHED,
        ])

        // A command arrived while this poll was in flight: what it read
        // predates the command, and the refresh after the command will report.
        if (periodic && commandSince(startedAt)) {
          return
        }
        // The vacuum has not taken the last mode command yet: keep showing
        // what Matterbridge showed for it.
        if (awaitingModeChange(this.pendingModeChange.get(uuid), operating_mode(vacuumDevice), Date.now())) {
          return
        }
        this.pendingModeChange.delete(uuid)
        const { operationalState, cleaning } = matterRunState(vacuumDevice, invertDockedStatus)

        const runMode = cleaning ? 1 : 0 // 1 = Cleaning, 0 = Idle
        active = cleaning || !([MATTER_OPERATIONAL_STATE.charging, MATTER_OPERATIONAL_STATE.docked] as number[]).includes(operationalState)

        // Faults and an empty water tank, as Matter's own error states (#88).
        const vacuumFault = fault(vacuumDevice)
        const waterTank = water_tank(vacuumDevice)
        const operationalError = matterOperationalError(vacuumFault, waterTank, operationalState === MATTER_OPERATIONAL_STATE.running)

        await this.updateAccessoryState(uuid, 'rvcRunMode', { currentMode: runMode })
        await this.updateOperationalState(uuid, operationalState, operationalError)

        // Battery and suction level, so Home reflects what the vacuum reports
        // rather than only what we last told it (#88).
        const vacuumBattery = battery(vacuumDevice)
        await this.updateAccessoryState(uuid, 'powerSource', matterPowerSourceState(vacuumBattery))
        const cleanMode = matterCleanMode(vacuumDevice, cleaning)
        if (cleanMode !== undefined) {
          await this.updateAccessoryState(uuid, 'rvcCleanMode', { currentMode: cleanMode })
        }

        await this.trackMission(uuid, vacuumDevice, operationalState, cleaning)

        if (vacuumFault) {
          this.log.warn(`${vacuumDevice._name}: ${vacuumFault.message}${vacuumFault.extendedCode
            ? ` (extended code ${vacuumFault.extendedCode})`
            : ''}`)
        }

        this.log.debug(`[Matter] Vacuum ${vacuumDevice._dsn}: runMode=${runMode}, operationalState=${operationalState}, `
          + `battery=${vacuumBattery.percent ?? 'unknown'}%${vacuumBattery.charging ? ' (charging)' : ''}, cleanMode=${cleanMode}, `
          + `errorState=${operationalError.errorStateId}`)
        this.log.debug(
          '[Matter] Error code:',
          vacuumFault?.code ?? 0,
          '| Water tank installed:',
          waterTank.installed ?? 'not reported',
          'empty:',
          waterTank.empty ?? 'not reported',
          '| Mop plate attached:',
          mop_plate_attached(vacuumDevice) ?? 'not reported',
        )
      } catch (error) {
        this.log.debug('Failed to update Matter vacuum state:', error)
      }
    }

    // Let the command handlers trigger this too, so Home hears about a command
    // as soon as the vacuum has acted on it rather than on the next poll (#88).
    this.matterRefreshers.set(uuid, updateMatterState)

    // Initial fetch, then periodic. The handle is kept so the timer can be
    // cleared on shutdown - it used to be discarded, so it kept firing against a
    // torn-down Matter server and held the process open.
    const schedule = () => {
      this.matterPollTimers.set(uuid, setTimeout(() => {
        void updateMatterState(true).finally(() => {
          if (this.matterPollTimers.has(uuid)) {
            schedule()
          }
        })
      }, active ? TIMEOUTS.ACTIVE_UPDATE_INTERVAL : dockedUpdateInterval))
    }
    void updateMatterState().finally(schedule)
  }

  /**
   * Re-read the vacuum and push the result into Matter, shortly after a command.
   *
   * ⚠️ The delay is deliberate and must not be removed. The cloud does not
   * report the new state instantly — on a real vacuum the command landed at
   * 9:17:53 and the vacuum only reported it back at 9:17:54 — so refreshing
   * immediately would re-publish the OLD state and undo the point of doing this.
   */
  private _refreshMatterStateAfterCommand(uuid: string): void {
    const refresh = this.matterRefreshers.get(uuid)
    if (!refresh) {
      return
    }
    setTimeout(() => {
      void refresh().catch(() => {
        // The periodic poll is the backstop, so a failed nudge is not worth a log line.
      }).finally(() => {
        // Still waiting for the vacuum to take the command: look again soon.
        if (this.pendingModeChange.has(uuid)) {
          this._refreshMatterStateAfterCommand(uuid)
        }
      })
    }, COMMAND_SETTLE_DELAY)
  }
}
