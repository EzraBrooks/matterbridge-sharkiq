#!/usr/bin/env node
// Dump every property each Shark vacuum on the account reports, from each API
// it is on, as JSON fixtures for tests.
//
//   npm run build
//   node scripts/dump.mjs [--eu] [--dir .tokens] [--out test/fixtures] [--label docked]
//
// Signs in interactively the first time (tokens are kept in --dir, which is
// gitignored). Run it with the robots in different states (docked, cleaning,
// paused, returning, self-emptying, mop plate on/off, an error) and use
// --label to name each capture. Serial numbers are redacted; review the files
// before committing them anyway.

/* eslint-disable antfu/no-import-dist -- runs against the built plugin, no TS runner needed */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'

import { generateURL, getAuth0Data, getAuthData } from '../dist/config.js'
import { exchangeOAuthCodeForAuthTokens, parseCallback } from '../dist/login.js'
import { get_ayla_api, get_devices, sign_in } from '../dist/sharkiq-js/ayla_api.js'
import { global_vars } from '../dist/sharkiq-js/const.js'
import { create_shark_vacuum, update } from '../dist/sharkiq-js/sharkiq.js'
import { available, create_skegox_api, getPropertyValues, init, listDevices } from '../dist/sharkiq-js/skegox_api.js'

const { values: args } = parseArgs({
  options: {
    eu: { type: 'boolean', default: false },
    dir: { type: 'string', default: '.tokens' },
    out: { type: 'string', default: 'test/fixtures' },
    label: { type: 'string', default: 'capture' },
  },
})
const europe = args.eu
const auth_file = join(args.dir, global_vars.FILE)
const auth0_file = join(args.dir, global_vars.AUTH0_FILE)
const oauth_file = join(args.dir, global_vars.OAUTH.FILE)
const log = {
  debug: () => {},
  info: console.log,
  warn: console.warn,
  error: console.error,
}

const REDACT = new Set([
  'Device_Serial_Num',
  'Battery_Serial_Num',
  'Mac_Address',
  'MAC_Address',
  'SSID',
  'Wifi_SSID',
])
function redact(props) {
  return Object.fromEntries(Object.entries(props).map(([k, v]) => [
    k,
    REDACT.has(k)
      ? '<redacted>'
      : v,
  ]))
}
const shortDsn = dsn => `${dsn.slice(0, 4)}…${dsn.slice(-3)}`

async function signInIfNeeded() {
  if (await getAuthData(auth_file).then(() => true, () => false)) {
    return
  }
  await mkdir(args.dir, { recursive: true })
  console.log(`\nOpen this URL on a device WITHOUT the SharkClean app and sign in:\n\n${await generateURL(oauth_file, europe)}\n`)
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const pasted = await rl.question('Paste the com.sharkninja.shark:// URL it redirects to: ')
  rl.close()
  const { code, state } = parseCallback(pasted)
  await exchangeOAuthCodeForAuthTokens(auth_file, oauth_file, code, europe, undefined, undefined, log, state)
  console.log(`Signed in; tokens saved in ${args.dir}.`)
}

await signInIfNeeded()
const ayla_api = get_ayla_api(auth_file, log, europe)
await sign_in(ayla_api)
const vacuums = await get_devices(ayla_api, false)
const skegox = await getAuth0Data(auth0_file).then(() => create_skegox_api(log, auth0_file, europe), () => null)
if (skegox) {
  await init(skegox)
  for (const entry of listDevices(skegox)) {
    if (!vacuums.some(v => v._dsn.toUpperCase() === entry.dsn)) {
      vacuums.push(create_shark_vacuum(ayla_api, {
        dsn: entry.dsn,
        key: '',
        oem_model: entry.model,
        product_name: entry.name,
      }, log, europe))
    }
  }
}
await mkdir(args.out, { recursive: true })
for (const vacuum of vacuums) {
  const onSkegox = skegox && available(skegox, vacuum._dsn)
  vacuum.newApiOnly = Boolean(onSkegox) && !vacuum._key
  const sources = {}
  if (onSkegox) {
    sources.skegox = await getPropertyValues(skegox, vacuum._dsn).catch(e => ({
      error: String(e),
    }))
  }
  if (!vacuum.newApiOnly) {
    // A full read goes to Ayla; with the newer API linked, its live state is overlaid.
    await update(vacuum)
    sources.ayla = Object.fromEntries(Object.entries(vacuum.properties_full).map(([k, v]) => [k, v?.property?.value ?? v]))
  }
  vacuum.skegox = onSkegox ? skegox : null
  await update(vacuum, ['Operating_Mode'])
  sources.merged = { ...vacuum.property_values }
  const capture = {
    capturedAt: new Date().toISOString(),
    label: args.label,
    region: europe ? 'eu' : 'us',
    vacuum: {
      name: vacuum._name,
      dsn: shortDsn(vacuum._dsn),
      model: vacuum._oem_model_number,
      onAyla: Boolean(vacuum._key),
      onSkegox: Boolean(onSkegox),
    },
    ...Object.fromEntries(Object.entries(sources).map(([k, v]) => [
      k,
      redact(v),
    ])),
  }
  const model = (vacuum._oem_model_number || 'unknown').replace(/\W+/g, '_')
  const file = join(args.out, `${model}-${vacuum._dsn.slice(-3)}-${args.label}.json`)
  await writeFile(file, `${JSON.stringify(capture, null, 2)}\n`)
  const keys = Object.keys(sources.merged)
  console.log(`${vacuum._name} (${shortDsn(vacuum._dsn)}): ${keys.length} properties -> ${file}`)
  console.log(`  APIs: ${[vacuum._key && 'Ayla', onSkegox && 'SharkNinja'].filter(Boolean).join(', ')}`)
  for (const key of [
    'Operating_Mode',
    'DockedStatus',
    'Charging_Status',
    'Evacuating',
    'MopPlateAttached',
    'WaterTankInstalled',
    'Robot_Room_List',
    'AreasToClean_V2',
    'AreasToClean_V3',
    'Error_Code',
    'Power_Mode',
  ]) {
    console.log(`  ${key}: ${JSON.stringify(sources.merged[key])}`)
  }
}
