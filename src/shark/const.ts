// Derived from homebridge-sharkiq (https://github.com/homebridge-plugins/homebridge-sharkiq),
// Copyright Bubba8291 and contributors, Apache-2.0. Modified for matterbridge-sharkiq:
// restructured into per-region endpoint records.

export type Region = 'us' | 'eu'

export interface RegionEndpoints {
  /** Ayla Networks IoT platform, which older Shark vacuums (and the account) live on. */
  ayla: {
    deviceUrl: string
    loginUrl: string
    appId: string
    appSecret: string
  }
  /** SharkNinja's Auth0 tenant. */
  auth0: {
    clientId: string
    authUrl: string
    tokenUrl: string
    redirectUri: string
    auth0Client: string
    scopes: string
  }
  /**
   * The newer SharkNinja device API used by the current SharkClean app. Newer
   * vacuums only act on commands sent here - the Ayla API accepts them but the
   * vacuum ignores them. Endpoint and key values are from the MIT-licensed
   * shark2mqtt project (github.com/CamSoper/shark2mqtt).
   */
  skegox: {
    baseUrl: string
    apiKey: string
  }
}

const AUTH0_CLIENT = 'eyJ2ZXJzaW9uIjoiMi42LjAiLCJuYW1lIjoiQXV0aDAuc3dpZnQiLCJlbnI6eyJpVCI6IjE3LjYiLCJzd2lmdCI6IjUueCJ9fQ=='
const SCOPES = 'openid profile email offline_access read:users read:current_user read:user_idp_tokens'

export const REGIONS: Record<Region, RegionEndpoints> = {
  us: {
    ayla: {
      deviceUrl: 'https://ads-field-39a9391a.aylanetworks.com',
      loginUrl: 'https://user-field-39a9391a.aylanetworks.com',
      appId: 'ios_shark_prod-3A-id',
      appSecret: 'ios_shark_prod-74tFWGNg34LQCmR0m45SsThqrqs',
    },
    auth0: {
      clientId: 'wsguxrqm77mq4LtrTrwg8ZJUxmSrexGi',
      authUrl: 'https://login.sharkninja.com/authorize',
      tokenUrl: 'https://login.sharkninja.com/oauth/token',
      redirectUri: 'com.sharkninja.shark://login.sharkninja.com/ios/com.sharkninja.shark/callback',
      auth0Client: AUTH0_CLIENT,
      scopes: SCOPES,
    },
    skegox: {
      baseUrl: 'https://stakra.slatra.thor.skegox.com',
      apiKey: 'QQdbSrgicK2PxvACI1a2P5AN2xgO78Lw1VvnYczb',
    },
  },
  eu: {
    ayla: {
      deviceUrl: 'https://ads-eu.aylanetworks.com',
      loginUrl: 'https://user-field-eu.aylanetworks.com',
      appId: 'android_shark_prod-lg-id',
      appSecret: 'android_shark_prod-xuf9mlHOo0p3Ty5bboFROSyRBlE',
    },
    auth0: {
      clientId: 'rKDx9O18dBrY3eoJMTkRiBZHDvd9Mx1I',
      authUrl: 'https://logineu.sharkninja.com/authorize',
      tokenUrl: 'https://logineu.sharkninja.com/oauth/token',
      // Must point at the EU host - using the US one is rejected by SharkNinja
      // with "the provided redirect_uri is not in the list of allowed callback
      // URLs" as soon as the login page loads (upstream #85)
      redirectUri: 'com.sharkninja.shark://logineu.sharkninja.com/ios/com.sharkninja.shark/callback',
      auth0Client: AUTH0_CLIENT,
      scopes: SCOPES,
    },
    skegox: {
      baseUrl: 'https://stakra.rannsaka.thor.skegox.com',
      apiKey: 'T5m8d45crZDV9I5aCEZr4n2gSqJW64r2RNXqqhh1',
    },
  },
}

/**
 * Token file names. Identical to homebridge-sharkiq's, so a user migrating
 * from Homebridge can copy their files across instead of signing in again.
 */
export const TOKEN_FILES = {
  ayla: '.sharkiq.json',
  auth0: '.sharkiq_auth0.json',
  pkce: '.sharkiq_oauth.json',
} as const
