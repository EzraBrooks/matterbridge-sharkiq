import type { PlatformConfig, PlatformMatterbridge, PlatformSchema } from 'matterbridge'
import type { AnsiLogger } from 'matterbridge/logger'

import type { SharkClient, SharkVacuumRef } from './shark/client.js'
import type { Region } from './shark/const.js'
import type { VacuumController } from './vacuum.js'

import { join } from 'node:path'

import { MatterbridgeDynamicPlatform } from 'matterbridge'

import { withLoginUrl, withoutLoginUrl } from './configSchema.js'
import { buildAreas } from './pipeline/areas.js'
import { toMatter } from './pipeline/toMatter.js'
import { buildAuthorizeUrl, createPkce, exchangeCode, parseCallback } from './shark/auth.js'
import { createSharkClient } from './shark/client.js'
import { Properties } from './shark/properties.js'
import { isVacuum, readCleaningParameters, readFirmwareVersion, readModelAndSerial } from './shark/readers.js'
import { parseRoomList, ROOM_CLEAN_PRESETS } from './shark/rooms.js'
import { clearAllTokens, clearPkce, readPkce, writeAuth0Tokens, writeAylaTokens, writePkce } from './shark/tokens.js'
import { createVacuumController } from './vacuum.js'
import { SharkVacuum } from './vacuumDevice.js'

export interface SharkPlatformConfig extends PlatformConfig {
  europe?: boolean
  /** DSNs to expose; empty exposes every vacuum on the account. */
  vacuums?: string[]
  /** Seconds between polls while idle on the dock. */
  pollIntervalIdle?: number
  /** Seconds between polls while cleaning or returning. */
  pollIntervalActive?: number
  /** Expose each vacuum as its own Matter node (recommended for Apple Home). */
  serverMode?: boolean
  /** Use the app's two-pass "Matrix Clean" for room cleans. */
  matrixRoomClean?: boolean
}

const PLUGIN_DIR = 'matterbridge-sharkiq'
const STARTUP_ATTEMPTS = 3
const STARTUP_RETRY_MS = 10_000

function seconds(value: unknown, fallback: number, min: number) {
  return Math.max(min, typeof value === 'number' && Number.isFinite(value)
    ? value
    : fallback) * 1000
}

export class SharkPlatform extends MatterbridgeDynamicPlatform {
  declare config: SharkPlatformConfig
  private readonly storageDir: string
  private readonly region: Region
  private readonly client: SharkClient
  private controllers: VacuumController[] = []
  private readonly abort = new AbortController()

  constructor(matterbridge: PlatformMatterbridge, log: AnsiLogger, config: PlatformConfig) {
    super(matterbridge, log, config)
    if (!this.verifyMatterbridgeVersion('3.11.0')) {
      throw new Error(`matterbridge-sharkiq requires matterbridge 3.11.0 or later (found ${this.matterbridge.matterbridgeVersion}).`)
    }
    this.storageDir = join(this.matterbridge.matterbridgePluginDirectory, PLUGIN_DIR)
    this.region = this.config.europe ? 'eu' : 'us'
    this.client = createSharkClient({ region: this.region, storageDir: this.storageDir, log: this.log })
  }

  override async onStart(reason?: string): Promise<void> {
    this.log.info(`Starting (${reason ?? 'no reason given'}); tokens are stored in ${this.storageDir}.`)
    await this.ready
    await this.clearSelect()

    if (!await this.client.hasCredentials()) {
      this.log.warn('Not signed in to SharkNinja. In the plugin settings, use "Generate login URL", sign in, then paste the callback URL into "Sign in" and restart.')
      return
    }

    const vacuums = await this.listVacuumsWithRetry()
    const allow = (this.config.vacuums ?? []).map(dsn => dsn.trim().toUpperCase()).filter(Boolean)
    for (const vacuum of vacuums) {
      if (allow.length > 0 && !allow.includes(vacuum.dsn)) {
        this.log.info(`Skipping ${vacuum.name} (${vacuum.dsn}): not in the "vacuums" list.`)
        continue
      }
      try {
        await this.addVacuum(vacuum)
      } catch (error) {
        this.log.error(`Could not add ${vacuum.name} (${vacuum.dsn}): ${error}`)
      }
    }
  }

  override async onConfigure(): Promise<void> {
    await super.onConfigure()
    for (const controller of this.controllers) {
      controller.start()
    }
  }

  override async onShutdown(reason?: string): Promise<void> {
    await super.onShutdown(reason)
    this.abort.abort()
    await Promise.allSettled(this.controllers.map(controller => controller.stop()))
    this.controllers = []
    if (this.config.unregisterOnShutdown) {
      await this.unregisterAllDevices()
    }
  }

  private async updateSchema(edit: (schema: PlatformSchema) => PlatformSchema): Promise<void> {
    const schema = await this.getSchema()
    if (schema) {
      this.setSchema(edit(schema))
    }
  }

  override async onAction(action: string, value?: string): Promise<void> {
    try {
      switch (action) {
        case 'generateLoginUrl': {
          const pkce = createPkce()
          await writePkce(this.storageDir, pkce)
          const url = buildAuthorizeUrl(this.region, pkce)
          await this.updateSchema(schema => withLoginUrl(schema, url))
          // The UI's log view truncates long URLs; this full copy is for stdout / docker logs.
          this.log.notice(`Login URL generated. Reload the Matterbridge page and reopen the plugin settings to copy it from "Login URL". Full URL:\n${url}`)
          this.wssSendSnackbarMessage('Login URL generated: reload this page and reopen the plugin settings to copy it', 10, 'info')
          return
        }
        case 'signIn': {
          const pkce = await readPkce(this.storageDir)
          if (!pkce) {
            throw new Error('Generate a login URL first.')
          }
          const tokens = await exchangeCode(fetch, this.region, pkce, parseCallback(value ?? ''))
          await writeAuth0Tokens(this.storageDir, tokens.auth0)
          await writeAylaTokens(this.storageDir, tokens.ayla)
          await clearPkce(this.storageDir)
          await this.updateSchema(withoutLoginUrl)
          this.log.notice('Signed in to SharkNinja. Restart Matterbridge to add your vacuums.')
          this.wssSendSnackbarMessage('Signed in to SharkNinja - restart to add vacuums', 10, 'success')
          this.wssSendRestartRequired()
          return
        }
        case 'signOut':
          await clearAllTokens(this.storageDir)
          await this.updateSchema(withoutLoginUrl)
          this.log.notice('Signed out of SharkNinja; stored tokens deleted.')
          this.wssSendRestartRequired()
          return
        default:
          this.log.debug(`Unknown action ${action}`)
      }
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : String(error)
      this.log.error(`${action} failed: ${message}`)
      this.wssSendSnackbarMessage(message, 15, 'error')
    }
  }

  private async listVacuumsWithRetry(): Promise<SharkVacuumRef[]> {
    for (let attempt = 1; ; attempt++) {
      try {
        const vacuums = await this.client.listVacuums()
        this.log.info(`SharkNinja account lists ${vacuums.length} device(s): ${vacuums.map(v => `${v.name} (${v.dsn}${v.skegox ? ', new API' : ''}${v.onAyla ? ', Ayla' : ''})`).join('; ') || 'none'}`)
        return vacuums
      } catch (error) {
        if (attempt >= STARTUP_ATTEMPTS || this.abort.signal.aborted) {
          this.log.error(`Could not reach SharkNinja after ${attempt} attempts (${error}). Restart the plugin to try again.`)
          return []
        }
        this.log.warn(`Could not list vacuums (${error}); retrying in ${STARTUP_RETRY_MS / 1000}s.`)
        await new Promise(resolve => setTimeout(resolve, STARTUP_RETRY_MS))
      }
    }
  }

  private async addVacuum(vacuum: SharkVacuumRef): Promise<void> {
    const props = await this.client.getProperties(vacuum, { full: true })
    if (!isVacuum(props)) {
      this.log.info(`Ignoring ${vacuum.name} (${vacuum.dsn}): on the SharkNinja account but not a vacuum.`)
      return
    }
    this.log.debug(`${vacuum.dsn} properties: ${Object.keys(props).sort().join(', ')}`)

    const mard = await this.client.getRoomMap(vacuum).catch((error) => {
      this.log.debug(`${vacuum.name}: no MARD room file (${error}); falling back to Robot_Room_List.`)
      return undefined
    })
    const { mapId, rooms } = mard ?? parseRoomList(props[Properties.ROBOT_ROOM_LIST])
    const areas = buildAreas(rooms)
    this.log.info(`${vacuum.name}: ${rooms.length > 0
      ? `rooms ${rooms.map(room => room.name === room.id
        ? room.name
        : `${room.name} (${room.id})`).join(', ')}`
      : 'no room list reported; room cleaning unavailable'}.`)

    const initialState = toMatter(props)
    // Bound below once the controller exists; commands cannot arrive before
    // the device is registered and online.
    let controller: VacuumController | undefined
    const device = new SharkVacuum({
      identity: {
        name: vacuum.name,
        dsn: vacuum.dsn,
        model: readModelAndSerial(props).model ?? vacuum.model,
        firmware: readFirmwareVersion(props),
      },
      areas,
      initial: initialState,
      mopCapable: readCleaningParameters(props).mopCapable,
      serverMode: this.config.serverMode !== false,
      dispatch: command => controller?.dispatch(command),
    })

    controller = createVacuumController({
      client: this.client,
      vacuum,
      endpoint: device,
      log: this.log,
      areas,
      mapId,
      intervals: {
        idleMs: seconds(this.config.pollIntervalIdle, 30, 15),
        activeMs: seconds(this.config.pollIntervalActive, 10, 5),
      },
      initialProps: props,
      initialState,
      roomCleanOptions: this.config.matrixRoomClean ? ROOM_CLEAN_PRESETS.matrix : ROOM_CLEAN_PRESETS.standard,
    })

    this.setSelectDevice(vacuum.dsn, vacuum.name, undefined, 'hub')
    await this.registerDevice(device)
    this.controllers.push(controller)
  }
}
