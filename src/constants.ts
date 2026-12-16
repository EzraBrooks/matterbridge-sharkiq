/**
 * Application constants for homebridge-sharkiq
 */

export const VACUUM_SPEEDS = {
  OFF: 0,
  ECO: 30,
  NORMAL: 60,
  MAX: 90,
} as const

export const TIMEOUTS = {
  LOGIN_DELAY: 1000,
  CAPTCHA_DELAY: 5000,
  PAUSED_UPDATE_DELAY: 100,
  // Between polls while the vacuum sits on its dock or idle; the schema's default too
  DEFAULT_DOCKED_UPDATE_INTERVAL: 30000,
  // Between polls while it is out cleaning or on its way home
  ACTIVE_UPDATE_INTERVAL: 5000,
  TOKEN_EXPIRATION_BUFFER: 600,
} as const
