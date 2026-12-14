// Runs the two pipelines for one vacuum:
//
//   poll:    client.getProperties -> toMatter -> diff -> endpoint.setAttribute
//   command: MatterCommand -> toShark -> client.setProperty (serialized) -> poll soon
//
// All decisions live in the pure pipeline modules; this file only sequences
// I/O. Its state is a handful of closure variables.

import type { AreaDef } from './pipeline/areas.js'
import type { Mission } from './pipeline/mission.js'
import type { PollIntervals, PollOutcome } from './pipeline/schedule.js'
import type { MatterState } from './pipeline/toMatter.js'
import type { MatterCommand } from './pipeline/toShark.js'
import type { SharkClient, SharkVacuumRef } from './shark/client.js'
import type { Log } from './shark/http.js'
import type { SharkProps } from './shark/properties.js'
import type { RoomCleanOptions } from './shark/rooms.js'

import { diff } from './pipeline/diff.js'
import { NO_MISSION, noteCommand, trackMission } from './pipeline/mission.js'
import { COMMAND_SETTLE_MS, nextDelay } from './pipeline/schedule.js'
import { toMatter } from './pipeline/toMatter.js'
import { selectAreasWriteBack, toShark } from './pipeline/toShark.js'
import { isRateLimited } from './shark/http.js'

/** The slice of MatterbridgeEndpoint this module uses. */
export interface EndpointPort {
  setAttribute: (cluster: string, attribute: string, value: any) => Promise<boolean>
  getAttribute: (cluster: string, attribute: string) => any
  triggerEvent: (cluster: string, event: string, payload: Record<string, any>) => Promise<boolean>
}

export interface VacuumControllerOptions {
  client: SharkClient
  vacuum: SharkVacuumRef
  endpoint: EndpointPort
  log: Log
  areas: AreaDef[]
  /** Map id the areas belong to. */
  mapId: string
  intervals: PollIntervals
  /** Properties from the initial (full) read. */
  initialProps: SharkProps
  /** State the endpoint was constructed with. */
  initialState: MatterState
  roomCleanOptions?: RoomCleanOptions
}

export interface VacuumController {
  dispatch: (command: MatterCommand) => void
  start: () => void
  stop: () => Promise<void>
}

export function createVacuumController(options: VacuumControllerOptions): VacuumController {
  const { client, vacuum, endpoint, log, areas, intervals } = options
  const label = `${vacuum.name} (${vacuum.dsn})`

  let props: SharkProps = options.initialProps
  let pushed: MatterState | undefined
  let mission: Mission = NO_MISSION
  let failures: { kind: 'rateLimited' | 'error', consecutive: number } | undefined
  let timer: NodeJS.Timeout | undefined
  let polling: Promise<void> | undefined
  let stopped = true
  let commands: Promise<void> = Promise.resolve()

  async function apply(next: MatterState): Promise<void> {
    for (const patch of diff(pushed, next)) {
      await endpoint.setAttribute(patch.cluster, patch.attribute, patch.value)
    }
    pushed = next
    const tracked = trackMission(mission, next, Date.now())
    mission = tracked.mission
    if (tracked.completion) {
      log.info(`${label}: clean finished after ${tracked.completion.totalOperationalTime}s.`)
      await endpoint.triggerEvent('rvcOperationalState', 'operationCompletion', { ...tracked.completion })
    }
  }

  async function poll(): Promise<void> {
    let outcome: PollOutcome = { kind: 'ok' }
    try {
      props = await client.getProperties(vacuum)
      await apply(toMatter(props))
      if (failures) {
        log.info(`${label}: reachable again.`)
      }
      failures = undefined
    } catch (error) {
      const kind = isRateLimited(error)
        ? 'rateLimited'
        : 'error'
      failures = {
        kind,
        consecutive: failures?.kind === kind
          ? failures.consecutive + 1
          : 1,
      }
      outcome = failures
      const message = `${label}: poll failed (${error}); retrying with backoff.`
      if (failures.consecutive === 1) {
        log.warn(message)
      } else {
        log.debug(message)
      }
    }
    schedule(nextDelay(pushed, outcome, intervals))
  }

  function schedule(delayMs: number): void {
    if (stopped) {
      return
    }
    clearTimeout(timer)
    timer = setTimeout(() => {
      polling = poll().finally(() => {
        polling = undefined
      })
    }, delayMs)
  }

  /** Poll soon (after a command), unless a poll is already in flight. */
  function pollSoon(): void {
    if (!polling) {
      schedule(COMMAND_SETTLE_MS)
    }
  }

  function dispatch(command: MatterCommand): void {
    mission = noteCommand(mission, command)
    const writes = toShark(command, {
      props,
      state: pushed,
      selectedAreas: endpoint.getAttribute('serviceArea', 'selectedAreas') ?? [],
      areas,
      mapId: options.mapId,
      cleanMode: endpoint.getAttribute('rvcCleanMode', 'currentMode'),
      roomCleanOptions: options.roomCleanOptions,
    })

    const writeBack = selectAreasWriteBack(command, areas)
    if (writeBack) {
      // matterbridge stores the (empty) selection after our handler returns.
      setTimeout(() => {
        endpoint.setAttribute('serviceArea', 'selectedAreas', writeBack)
          .catch(error => log.debug(`${label}: selectedAreas write-back failed: ${error}`))
      }, 250)
    }

    if (writes.length === 0) {
      return
    }
    log.info(`${label}: ${command.kind} -> ${writes.map(w => `${w.name}=${typeof w.value === 'string' && w.value.length > 40
      ? '…'
      : JSON.stringify(w.value)}`).join(', ')}`)
    // Serialize so multi-write commands (area filter, then START) never interleave.
    commands = commands.then(async () => {
      try {
        for (const write of writes) {
          await client.setProperty(vacuum, write.name, write.value)
        }
      } catch (error) {
        log.error(`${label}: ${command.kind} failed: ${error}`)
      }
      pollSoon()
    })
  }

  return {
    dispatch,

    start() {
      if (!stopped) {
        return
      }
      stopped = false
      // Push the initial state through the same path as every later poll.
      polling = apply(options.initialState)
        .catch(error => log.warn(`${label}: initial state push failed: ${error}`))
        .finally(() => {
          polling = undefined
          schedule(nextDelay(pushed, { kind: 'ok' }, intervals))
        })
    },

    async stop() {
      stopped = true
      clearTimeout(timer)
      await Promise.allSettled([polling, commands])
    },
  }
}
