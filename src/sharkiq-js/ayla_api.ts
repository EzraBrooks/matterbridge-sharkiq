// Modified for matterbridge-sharkiq: the AylaApi class is now a plain record
// with module functions, and its unused sign-out methods are removed.

import type { AuthData } from '../type.js'
import type { DeviceDct, Log, SharkIqVacuum } from './sharkiq.js'

import { getAuthData, setAuthData } from '../config.js'
import { TIMEOUTS } from '../constants.js'
import { addSeconds, isValidDate, safeJsonParse, subtractSeconds } from '../utils.js'
import { global_vars } from './const.js'
import { Properties } from './properties.js'
import { _update_metadata, create_shark_vacuum, get_property_value, update as update_vacuum } from './sharkiq.js'

interface APIResponse {
  status: number
  response: string
  ok: boolean
}

// New AylaApi object
function get_ayla_api(auth_file_path: string, log: Log, europe = false): AylaApi {
  if (europe) {
    return create_ayla_api(auth_file_path, global_vars.EU_SHARK_APP_ID, global_vars.EU_SHARK_APP_SECRET, log, europe)
  } else {
    return create_ayla_api(auth_file_path, global_vars.SHARK_APP_ID, global_vars.SHARK_APP_SECRET, log, europe)
  }
}

interface AylaApi {
  _auth_file_path: string
  _access_token: string | null
  _refresh_token: string | null
  _auth_expiration: Date | null
  _is_authed: boolean
  _app_id: string
  _app_secret: string
  log: Log
  europe: boolean
}

// Simple Ayla Networks API wrapper
function create_ayla_api(auth_file_path: string, app_id: string, app_secret: string, log: Log, europe = false): AylaApi {
  const ayla_api = {} as AylaApi
  ayla_api._auth_file_path = auth_file_path
  ayla_api._access_token = null
  ayla_api._refresh_token = null
  ayla_api._auth_expiration = null
  ayla_api._is_authed = false
  ayla_api._app_id = app_id
  ayla_api._app_secret = app_secret
  ayla_api.log = log
  ayla_api.europe = europe
  return ayla_api
}

// Get exit error message
function exit_error_message(): string {
  return 'SharkIQ will not continue. If the issue persists, open an issue.'
}

// Make API Request
async function makeRequest(ayla_api: AylaApi, method: string, url: string, data: object | null, auth_header: string | null): Promise<APIResponse> {
  const reqData: RequestInit = {}
  const headers: Record<string, string> = {}
  reqData.method = method
  if (auth_header) {
    headers.Authorization = auth_header
  }
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json;charset=UTF-8'
  }
  if (data !== null) {
    reqData.body = JSON.stringify(data)
  }
  reqData.headers = headers
  try {
    const response = await fetch(url, reqData)
    const statusCode = response.status
    const responseText = await response.text()
    return {
      status: statusCode,
      response: responseText,
      ok: response.ok,
    }
  } catch (error) {
    ayla_api.log.error('Request failed:', error)
    return {
      status: 500,
      response: '',
      ok: false,
    }
  }
}

function _set_credentials(ayla_api: AylaApi, login_result: AuthData): void {
  // Update credentials for cache
  ayla_api._access_token = login_result.access_token
  ayla_api._refresh_token = login_result.refresh_token
  const _auth_expiration = new Date(login_result.expiration)
  ayla_api._auth_expiration = isValidDate(_auth_expiration)
    ? _auth_expiration
    : null
  ayla_api._is_authed = true
}

// Sign in with auth file
async function sign_in(ayla_api: AylaApi): Promise<boolean> {
  ayla_api.log.debug('Signing in.')
  try {
    const authData = await getAuthData(ayla_api._auth_file_path)
    _set_credentials(ayla_api, authData)
    return true
  } catch (error) {
    ayla_api.log.error(`${error}`)
    return false
  }
}

// Refresh auth token
async function refresh_auth(ayla_api: AylaApi): Promise<boolean> {
  ayla_api.log.debug('Refreshing auth token.')
  const refresh_data = {
    user: { refresh_token: ayla_api._refresh_token },
  }
  const url = `${ayla_api.europe ? global_vars.EU_LOGIN_URL : global_vars.LOGIN_URL}/users/refresh_token.json`
  try {
    const resp = await makeRequest(ayla_api, 'POST', url, refresh_data, null)

    // Use safe JSON parsing utility
    const parseResult = safeJsonParse(resp.response)
    if (!parseResult.success) {
      ayla_api.log.error('Error parsing JSON response when refreshing auth token')
      ayla_api.log.debug(`Parse Error: ${parseResult.error}`)
      return false
    }

    const jsonResponse = parseResult.data
    const status = resp.status
    if (status !== 200) {
      ayla_api.log.error(`API Error: Unable to refresh auth token. Status Code ${status}`)
      if (jsonResponse.error !== undefined) {
        ayla_api.log.error(`Message: ${JSON.stringify(jsonResponse.error)}`)
      }

      // Provide helpful guidance for UK/European users who might have wrong region setting
      if (status === 401 && !ayla_api.europe) {
        ayla_api.log.warn('If you are located in the UK or Europe, try setting "europe": true in your plugin configuration.')
        ayla_api.log.warn('SharkClean uses separate servers for US and European regions.')
      }

      return false
    }
    const dateNow = new Date()
    jsonResponse.expiration = addSeconds(dateNow, jsonResponse.expires_in)
    await setAuthData(ayla_api._auth_file_path, jsonResponse)
    _set_credentials(ayla_api, jsonResponse)
    return true
  } catch (error) {
    ayla_api.log.error('Error refreshing auth token:', error)
    ayla_api.log.debug('Promise Rejected with refreshin auth.')
    return false
  }
}

// Get when auth data expires
async function get_auth_expiration(ayla_api: AylaApi): Promise<Date | null> {
  if (!ayla_api._is_authed) {
    return null
  } else {
    if (ayla_api._auth_expiration === null) {
      await sign_in(ayla_api)
      return ayla_api._auth_expiration
    } else {
      return ayla_api._auth_expiration
    }
  }
}

// Check if the token expired
async function is_token_expired(ayla_api: AylaApi): Promise<boolean> {
  const auth_expiration = await get_auth_expiration(ayla_api)
  if (auth_expiration === null) {
    return true
  }
  const dateNow = new Date()
  return (dateNow > auth_expiration) === true
}

// Check if the current token is expiring soon
async function token_expiring_soon(ayla_api: AylaApi): Promise<boolean> {
  const auth_expiration = await get_auth_expiration(ayla_api)
  if (auth_expiration === null) {
    return true
  }
  const dateNow = new Date()
  return (dateNow > subtractSeconds(auth_expiration, TIMEOUTS.TOKEN_EXPIRATION_BUFFER)) === true
}

// Check if auth is valid and renew if expired.
async function verify_auth(ayla_api: AylaApi): Promise<boolean> {
  const token_expired = await is_token_expired(ayla_api)
  if (!ayla_api._access_token || !ayla_api._is_authed || token_expired) {
    ayla_api._is_authed = false
    return false
  } else if (await token_expiring_soon(ayla_api)) {
    try {
      const status = await refresh_auth(ayla_api)
      return status
    } catch {
      ayla_api.log.error('Unable to refresh auth token.')
      return false
    }
  } else {
    return true
  }
}

// Attempt to refresh the access token
async function attempt_refresh(ayla_api: AylaApi, attempt: number, isCritical = true): Promise<boolean> {
  if (attempt === 1) {
    if (isCritical) {
      ayla_api.log.error(exit_error_message())
    } else {
      ayla_api.log.debug('Multiple authentication failures occurred. Token refresh may be needed.')
    }
    return false
  }
  if (isCritical) {
    ayla_api.log.info('Attempting to refresh access token.')
  } else {
    ayla_api.log.debug('Attempting to refresh access token for failed operation.')
  }
  const status = await refresh_auth(ayla_api)
  if (!status) {
    if (isCritical) {
      ayla_api.log.error('Refreshing access token failed. Please check your auth file and delete it to recreate it if needed.')
      ayla_api.log.info('The auth file is located at:', ayla_api._auth_file_path)
      ayla_api.log.error(exit_error_message())
    } else {
      ayla_api.log.debug('Token refresh failed for non-critical operation. Core functionality should continue working.')
    }
    return false
  }
  return true
}

// Get auth header for requests
async function get_auth_header(ayla_api: AylaApi): Promise<string | null> {
  const check_auth = await verify_auth(ayla_api)
  if (check_auth) {
    return `auth_token ${ayla_api._access_token}`
  } else {
    return null
  }
}

// List device objects
async function list_devices(ayla_api: AylaApi, attempt = 0): Promise<DeviceDct[]> {
  const url = `${ayla_api.europe ? global_vars.EU_DEVICE_URL : global_vars.DEVICE_URL}/apiv1/devices.json`
  try {
    const auth_header = await get_auth_header(ayla_api)
    const resp = await makeRequest(ayla_api, 'GET', url, null, auth_header)
    if (resp.status === 401) {
      ayla_api.log.error('API Error: Unauthorized')

      // Provide helpful guidance for UK/European users who might have wrong region setting
      if (!ayla_api.europe) {
        ayla_api.log.warn('If you are located in the UK or Europe, try setting "europe": true in your plugin configuration.')
        ayla_api.log.warn('SharkClean uses separate servers for US and European regions.')
      }

      const status = await attempt_refresh(ayla_api, attempt)
      if (!status && attempt === 1) {
        return []
      } else {
        return await list_devices(ayla_api, attempt + 1)
      }
    }

    // Use safe JSON parsing utility
    const parseResult = safeJsonParse(resp.response)
    if (!parseResult.success) {
      ayla_api.log.error('Error parsing JSON response when listing devices')
      ayla_api.log.debug(`Parse Error: ${parseResult.error}`)
      return []
    }

    const devices = parseResult.data
    const d = devices.map((device: { device: DeviceDct }) => {
      return device.device
    })
    return d
  } catch {
    ayla_api.log.debug('Promise Rejected with list devices.')
    return Promise.reject(new Error('Error: Unable to list devices.'))
  }
}

// Get and return array of devices
async function get_devices(ayla_api: AylaApi, update = true): Promise<SharkIqVacuum[]> {
  try {
    const d = await list_devices(ayla_api)
    ayla_api.log.debug(`SharkNinja account lists ${d.length} device(s): ${
      d.map(device => `${device.product_name || 'unnamed'} (${device.dsn}, ${device.oem_model || 'no oem model'})`).join('; ') || 'none'
    }`)
    const devices = d.map((device: DeviceDct) => {
      return create_shark_vacuum(ayla_api, device, ayla_api.log, ayla_api.europe)
    })
    if (!update) {
      return devices
    }
    // A SharkNinja account holds every appliance the brand makes, not just
    // vacuums - a Ninja Woodfire grill turned up on one and was published to
    // HomeKit as a vacuum (#85). Operating_Mode is what every vacuum control
    // in this plugin reads and writes, so a device without it cannot be
    // driven as one whatever it is.
    const vacuums: SharkIqVacuum[] = []
    for (const device of devices) {
      await update_vacuum(device, [])
      _update_metadata(device)
      if (get_property_value(device, Properties.OPERATING_MODE) === undefined) {
        ayla_api.log.info(`Ignoring "${device._name}" (${device._dsn}) - it is on your SharkNinja account but is not a vacuum.`)
        continue
      }
      vacuums.push(device)
    }
    return vacuums
  } catch (error) {
    ayla_api.log.error(`${error}`)
    return Promise.reject(new Error('Error: Unable to get devices.'))
  }
}

export type { AylaApi }
export { attempt_refresh, create_ayla_api, get_auth_header, get_ayla_api, get_devices, list_devices, makeRequest, refresh_auth, sign_in }
