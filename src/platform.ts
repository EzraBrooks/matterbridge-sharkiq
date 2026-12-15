import type { PlatformConfig, PlatformMatterbridge, PlatformSchema } from 'matterbridge'
import type { AnsiLogger } from 'matterbridge/logger'

import type { AylaApi } from './sharkiq-js/ayla_api.js'
import type { SharkIqVacuum } from './sharkiq-js/sharkiq.js'
import type { SkegoxApi } from './sharkiq-js/skegox_api.js'

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { MatterbridgeDynamicPlatform } from 'matterbridge'

import { generateURL, getAuthData, removeFile } from './config.js'
import { withLoginUrl, withoutLoginUrl } from './configSchema.js'
import { exchangeOAuthCodeForAuthTokens, parseCallback } from './login.js'
import { get_ayla_api, get_devices, sign_in } from './sharkiq-js/ayla_api.js'
import { global_vars } from './sharkiq-js/const.js'
import { Properties } from './sharkiq-js/properties.js'
import { _update_metadata, create_shark_vacuum, get_property_value, ROOM_CLEAN_PRESETS, update } from './sharkiq-js/sharkiq.js'
import { create_skegox_api, init, listDevices } from './sharkiq-js/skegox_api.js'

export interface SharkIQPlatformConfig extends PlatformConfig {
  europe?: boolean
  /** DSNs to expose; empty exposes every vacuum on the account. */
  vacuums?: string[]
  invertDockedStatus?: boolean
  /** Milliseconds between polls. */
  dockedUpdateInterval?: number
  /** Expose each vacuum as its own Matter node instead of bridging it. */
  externalAccessory?: boolean
  matrixClean?: boolean
}

// Tokens are kept in a directory of their own inside Matterbridge's plugin directory.
const PLUGIN_DIR = 'matterbridge-sharkiq'

// SharkIQPlatform Main Class
export abstract class SharkIQPlatform extends MatterbridgeDynamicPlatform {
  declare config: SharkIQPlatformConfig
  protected readonly storagePath: string

  // Device vacuums object array
  public vacuumDevices: SharkIqVacuum[] = []

  constructor(
    matterbridge: PlatformMatterbridge,
    log: AnsiLogger,
    config: PlatformConfig,
  ) {
    super(matterbridge, log, config)
    if (!this.verifyMatterbridgeVersion('3.11.0')) {
      throw new Error(`matterbridge-sharkiq requires matterbridge 3.11.0 or later (found ${this.matterbridge.matterbridgeVersion}).`)
    }
    this.storagePath = join(this.matterbridge.matterbridgePluginDirectory, PLUGIN_DIR)
    this.log.debug('Finished initializing platform:', this.config.name)
  }

  // Stop polling on the way out, so the timers do not keep calling the cloud -
  // or hold the process open - after Matterbridge has said stop
  override async onShutdown(reason?: string): Promise<void> {
    await super.onShutdown(reason)
    this.shutdownPolling()
    if (this.config.unregisterOnShutdown) {
      await this.unregisterAllDevices()
    }
  }

  // Start plugin and attempt to login
  override async onStart(reason?: string): Promise<void> {
    const log = this.log
    const config = this.config
    log.info(`Starting (${reason ?? 'no reason given'}); tokens are stored in ${this.storagePath}.`)
    await this.ready
    await this.clearSelect()

    const configuredDsns = Array.isArray(config.vacuums)
      ? (config.vacuums as unknown[]).filter((dsn): dsn is string => typeof dsn === 'string' && dsn.trim() !== '')
      : []
    // With no DSNs configured, add every vacuum on the account. This is the
    // documented single-vacuum workaround for the DSN-matching problem, and it
    // needs no config at all (#64, #68).
    const addAll = configuredDsns.length === 0

    await this.login().then(async (devices) => {
      const discovered = devices.map(device => String(device._dsn))
      log.info(`Found ${devices.length} vacuum(s) on your account: ${discovered.join(', ') || 'none'}`)

      if (addAll) {
        log.info('No vacuum DSNs configured, adding all vacuums found on your account.')
        this.vacuumDevices.push(...devices)
      } else {
        // Normalise the configured DSNs so a copy/paste from the Shark app with a
        // different case or a stray space still matches what the account returns.
        // DSNs are unique regardless of case, so this is safe (#64, #70).
        const wanted = new Set(configuredDsns.map(dsn => dsn.trim().toUpperCase()))
        for (let i = 0; i < devices.length; i++) {
          if (wanted.has(String(devices[i]._dsn).trim().toUpperCase())) {
            this.vacuumDevices.push(devices[i])
          }
        }
        if (this.vacuumDevices.length === 0) {
          log.warn(`None of the DSNs provided matched the vacuum(s) on your account. Configured: [${configuredDsns.join(', ')}], discovered: [${discovered.join(', ')}]. Leave the DSN list empty to add every vacuum on your account.`)
        }
      }
      // An empty list is not proof the account has no vacuums. Every fetch
      // failure inside the Ayla client is swallowed and returned as an empty
      // array, so the internet being down at startup must not be mistaken
      // for "the owner deleted their vacuum".
      if (devices.length === 0) {
        log.warn('No vacuums came back from the SharkNinja account this time, so the existing devices have been left alone.')
        return
      }

      await this.discoverDevices()
    }).catch((error) => {
      log.error('Error with login.')
      log.error(error)
    })
  }

  // Attempt to login and fetch devices.
  login = async (): Promise<SharkIqVacuum[]> => {
    const europe = this.config.europe || false
    const storagePath = this.storagePath
    const auth_file = join(storagePath, global_vars.FILE)

    try {
      await getAuthData(auth_file).catch(() => Promise.reject(new Error('Not signed in to SharkNinja. In the plugin settings, use "Generate login URL", sign in, then paste the callback URL into "Sign in" and restart.')))
      const ayla_api = get_ayla_api(auth_file, this.log, europe)
      await sign_in(ayla_api)
      let devices = await get_devices(ayla_api)
      const skegox = await this.enableSkegox(devices, storagePath, europe)
      // Newer vacuums are dropping off the Ayla account altogether: the
      // SharkClean app still shows them because it uses the newer API, while
      // the list this plugin builds accessories from comes back empty (#91).
      if (devices.length === 0 && skegox) {
        devices = await this.adoptNewApiVacuums(ayla_api, skegox, europe)
      }
      // Room cleans default to the app's plain "Clean". Matrix Clean is the
      // app's second button for a room - two passes, different mode key (#41).
      const roomCleanPreset = this.config.matrixClean ? ROOM_CLEAN_PRESETS.matrix : ROOM_CLEAN_PRESETS.standard
      devices.forEach((device) => {
        device.roomCleanOptions = { ...roomCleanPreset }
      })
      this.log.debug(`Room cleans will use ${this.config.matrixClean ? 'Matrix Clean' : 'a standard clean'}.`)
      return devices
    } catch (error) {
      return Promise.reject(error)
    }
  }

  // Connect to the newer SharkNinja device API and link each vacuum to it.
  // Newer vacuums only act on commands sent through this API, so commands are
  // routed there first when the vacuum is known to it (#68). Needs the Auth0
  // token set that is stored at sign-in - without it the plugin keeps
  // working through the Ayla API alone.
  enableSkegox = async (devices: SharkIqVacuum[], storagePath: string, europe: boolean): Promise<SkegoxApi | null> => {
    const auth0_file = join(storagePath, global_vars.AUTH0_FILE)
    try {
      const skegox = create_skegox_api(this.log, auth0_file, europe)
      const mapped = await init(skegox)
      if (mapped > 0) {
        devices.forEach((device) => {
          device.skegox = skegox
        })
        this.log.info(`Connected to the new SharkNinja API (${mapped} vacuum(s) linked) - commands will be sent there first.`)
        return skegox
      }
      this.log.info('No vacuums found on the new SharkNinja API - commands will use the Ayla API.')
      return null
    } catch (error) {
      this.log.info(`Could not connect to the new SharkNinja API - commands will use the Ayla API. If a vacuum ignores start/stop commands, sign in again from the plugin settings to enable the new API. (${error})`)
      return null
    }
  }

  // Build vacuums from the newer SharkNinja API for an account the older Ayla
  // API lists nothing on. Everything these vacuums read and write goes to the
  // newer API, which is where their state lives (#91).
  adoptNewApiVacuums = async (ayla_api: AylaApi, skegox: SkegoxApi, europe: boolean): Promise<SharkIqVacuum[]> => {
    const adopted: SharkIqVacuum[] = []
    for (const entry of listDevices(skegox)) {
      const vacuum = create_shark_vacuum(ayla_api, {
        dsn: entry.dsn,
        // Ayla's device key and OEM model are unknown here, and nothing this
        // vacuum does needs them - every request goes to the newer API
        key: '',
        oem_model: entry.model,
        product_name: entry.name,
      }, this.log, europe)
      vacuum.skegox = skegox
      vacuum.newApiOnly = true
      await update(vacuum, [])
      _update_metadata(vacuum)
      // A SharkNinja account holds every appliance the brand makes, so the
      // same test the Ayla path uses decides what is a vacuum (#85)
      if (get_property_value(vacuum, Properties.OPERATING_MODE) === undefined) {
        this.log.info(`Ignoring "${entry.name}" (${entry.dsn}) - it is on the new SharkNinja API but is not a vacuum.`)
        continue
      }
      if (!vacuum._vac_model_number && entry.model) {
        vacuum._vac_model_number = entry.model
      }
      adopted.push(vacuum)
    }
    if (adopted.length > 0) {
      this.log.info(`Your account lists no vacuums on the older SharkNinja API, so ${adopted.length} vacuum(s) were taken from the newer one instead.`)
    }
    return adopted
  }

  // Stop every timer this platform started. Implemented by the Matter
  // platform, which owns the poll timers.
  protected abstract shutdownPolling(): void

  // Add vacuums to Matterbridge. Implemented by the Matter platform.
  protected abstract discoverDevices(): Promise<void>

  private async updateSchema(edit: (schema: PlatformSchema) => PlatformSchema): Promise<void> {
    const schema = await this.getSchema()
    if (schema) {
      this.setSchema(edit(schema))
    }
  }

  // Sign-in buttons in the plugin settings. Matterbridge has no custom UI
  // like Homebridge's OAuth Assistant, so the same flow runs from here.
  override async onAction(action: string, value?: string): Promise<void> {
    const europe = this.config.europe || false
    const auth_file = join(this.storagePath, global_vars.FILE)
    const oauth_file = join(this.storagePath, global_vars.OAUTH.FILE)
    try {
      switch (action) {
        case 'generateLoginUrl': {
          await mkdir(this.storagePath, { recursive: true })
          const url = await generateURL(oauth_file, europe)
          await this.updateSchema(schema => withLoginUrl(schema, url))
          // The UI's log view truncates long URLs; this full copy is for stdout / docker logs.
          this.log.notice(`Login URL generated. Reload the Matterbridge page and reopen the plugin settings to copy it from "Login URL". Full URL:\n${url}`)
          this.wssSendSnackbarMessage('Login URL generated: reload this page and reopen the plugin settings to copy it', 10, 'info')
          return
        }
        case 'signIn': {
          const { code, state } = parseCallback(value ?? '')
          await exchangeOAuthCodeForAuthTokens(auth_file, oauth_file, code, europe, undefined, undefined, this.log, state)
            .catch(error => Promise.reject(String(error).includes('Error reading OAuth data')
              ? new Error('Generate a login URL first.')
              : error))
          await this.updateSchema(withoutLoginUrl)
          this.log.notice('Signed in to SharkNinja. Restart Matterbridge to add your vacuums.')
          this.wssSendSnackbarMessage('Signed in to SharkNinja - restart to add vacuums', 10, 'success')
          this.wssSendRestartRequired()
          return
        }
        case 'signOut':
          await Promise.all([global_vars.FILE, global_vars.AUTH0_FILE, global_vars.OAUTH.FILE].map(name => removeFile(join(this.storagePath, name)).catch(() => undefined)))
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
}
