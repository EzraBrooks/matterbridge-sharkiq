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

import { buildAuthorizeUrl, createPkce, exchangeCode, parseCallback } from '../dist/shark/auth.js'
import { aylaGetProperties } from '../dist/shark/ayla.js'
import { createSharkClient } from '../dist/shark/client.js'
import { skegoxGetProperties } from '../dist/shark/skegox.js'
import { readAuth0Tokens, readAylaTokens, writeAuth0Tokens, writeAylaTokens } from '../dist/shark/tokens.js'

const { values: args } = parseArgs({
  options: {
    eu: { type: 'boolean', default: false },
    dir: { type: 'string', default: '.tokens' },
    out: { type: 'string', default: 'test/fixtures' },
    label: { type: 'string', default: 'capture' },
  },
})
const region = args.eu ? 'eu' : 'us'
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
  if (await readAylaTokens(args.dir) || await readAuth0Tokens(args.dir)) {
    return
  }
  const pkce = createPkce()
  console.log(`\nOpen this URL on a device WITHOUT the SharkClean app and sign in:\n\n${buildAuthorizeUrl(region, pkce)}\n`)
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const pasted = await rl.question('Paste the com.sharkninja.shark:// URL it redirects to: ')
  rl.close()
  const tokens = await exchangeCode(fetch, region, pkce, parseCallback(pasted))
  await writeAuth0Tokens(args.dir, tokens.auth0)
  await writeAylaTokens(args.dir, tokens.ayla)
  console.log(`Signed in; tokens saved in ${args.dir}.`)
}

async function readEach(client, vacuum) {
  const auth0 = await readAuth0Tokens(args.dir)
  const ayla = await readAylaTokens(args.dir)
  const result = {}
  if (vacuum.skegox && auth0) {
    result.skegox = await skegoxGetProperties(fetch, region, auth0.id_token, vacuum.skegox).catch(e => ({
      error: String(e),
    }))
  }
  if (vacuum.onAyla && ayla) {
    result.ayla = await aylaGetProperties(fetch, region, ayla.access_token, vacuum.dsn).catch(e => ({
      error: String(e),
    }))
  }
  // Through the client too, so refresh/fallback paths get exercised.
  result.client = await client.getProperties(vacuum, { full: true }).catch(e => ({
    error: String(e),
  }))
  return result
}

await signInIfNeeded()
const client = createSharkClient({ region, storageDir: args.dir, log })
// Warm the client (refreshes tokens if needed) before the raw reads.
const vacuums = await client.listVacuums()
await mkdir(args.out, { recursive: true })
for (const vacuum of vacuums) {
  const sources = await readEach(client, vacuum)
  const capture = {
    capturedAt: new Date().toISOString(),
    label: args.label,
    region,
    vacuum: {
      ...vacuum,
      dsn: shortDsn(vacuum.dsn),
    },
    ...Object.fromEntries(Object.entries(sources).map(([k, v]) => [
      k,
      redact(v),
    ])),
  }
  const model = (vacuum.model || 'unknown').replace(/\W+/g, '_')
  const file = join(args.out, `${model}-${vacuum.dsn.slice(-3)}-${args.label}.json`)
  await writeFile(file, `${JSON.stringify(capture, null, 2)}\n`)
  const keys = Object.keys(sources.client ?? {})
  console.log(`${vacuum.name} (${shortDsn(vacuum.dsn)}): ${keys.length} properties -> ${file}`)
  console.log(`  APIs: ${[vacuum.onAyla && 'Ayla', vacuum.skegox && `SharkNinja (connected: ${vacuum.skegox.connected})`].filter(Boolean).join(', ')}`)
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
    console.log(`  ${key}: ${JSON.stringify(sources.client?.[key])}`)
  }
}
