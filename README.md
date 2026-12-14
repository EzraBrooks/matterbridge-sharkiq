# matterbridge-sharkiq

A [Matterbridge](https://github.com/Luligu/matterbridge) plugin that exposes Shark robot vacuums as Matter robotic vacuum cleaners. You can then control them from Apple Home, Google Home, Home Assistant or any other Matter controller.

It talks to SharkNinja's cloud. That means the older Ayla Networks service, plus SharkNinja's newer API, which recent models require. The Shark cloud client is derived from [homebridge-sharkiq](https://github.com/homebridge-plugins/homebridge-sharkiq) by Bubba8291; see [NOTICE](NOTICE).

> **Status: early development.** Not yet verified on hardware; see [Known limitations](#known-limitations).

## Features

| Matter | Shark |
|---|---|
| Run mode **Idle / Cleaning** | Start (whole home or selected rooms), return to dock |
| Clean mode **Eco / Normal / Max** | Suction power; can be changed mid-clean |
| Clean mode **Mop / Vacuum & Mop** | On mop-capable models; applies to the next clean (whole home or rooms) |
| Pause / Resume / Go home | Pause, resume, return to dock |
| Operational state | Running, Paused, Seeking charger, Charging, Docked, **Emptying dust bin** (self-emptying docks), Error |
| Errors | Shark error codes mapped to Matter errors (wheels or brush jammed, stuck, sensor obscured, bin missing, water tank empty, …) |
| Service areas | Rooms from your SharkClean map, with the names you gave them, for room cleaning |
| Battery | Percentage, charge level, charging state |
| Identify | Plays the find-my-robot sound |
| Completion event | "Cleaning finished" notification (Apple Home on iOS 18.4+) |

## Requirements

- Matterbridge 3.11 or later, on Node.js 22, 24 or 26.
- A Shark robot vacuum set up in the SharkClean app.

## Installation

Install `matterbridge-sharkiq` from the Matterbridge frontend, or run:

```sh
npm install -g matterbridge-sharkiq
matterbridge -add matterbridge-sharkiq
```

## Signing in

SharkNinja only supports a browser sign-in, so this takes two steps in the plugin's settings in the Matterbridge frontend:

1. If your account is in the UK or Europe, enable **UK / Europe account** and save.
2. Click **Generate login URL**. The URL is written to the Matterbridge log.
3. Open that URL **on a device that does not have the SharkClean app installed**, and sign in. If the app is installed, it intercepts the redirect and uses up the one-time code (you'll see a "Linking Error").
4. The browser ends on a page it cannot open, with an address beginning `com.sharkninja.shark://`. Copy that whole address, or just its `code=` value.
5. Paste it into **Sign in** and click the button. Then restart Matterbridge.

Tokens are stored in `~/Matterbridge/matterbridge-sharkiq/` and refresh automatically. The file names match homebridge-sharkiq's, so if you are migrating you can copy `.sharkiq.json` and `.sharkiq_auth0.json` there instead of signing in again.

## Configuration

| Option | Default | |
|---|---|---|
| `europe` | `false` | Use SharkNinja's UK/EU servers. |
| `vacuums` | `[]` | Serial numbers (DSNs) to expose. Empty exposes all of them. DSNs are logged at startup. |
| `serverMode` | `true` | Make each vacuum its own Matter device with its own pairing code. Apple Home and Google Home handle bridged vacuums poorly. |
| `pollIntervalIdle` | `30` | Seconds between status polls while docked. |
| `pollIntervalActive` | `10` | Seconds between status polls while cleaning, returning or self-emptying. |
| `matrixRoomClean` | `false` | Use the app's two-pass "Matrix Clean" for room cleans. |

Shark's cloud has no push updates, so the state in your Matter controller can be up to one poll interval behind. A poll also runs a few seconds after every command. If SharkNinja rate-limits the plugin, it backs off automatically.

## Tested hardware

| Model | Firmware generation | Verified |
|---|---|---|
| RV2820VEUS (self-emptying) | Older (no `sys_st`) | Start, pause, resume, dock, suction, room clean, state |
| RV2930XEUS (self-emptying, mop) | Newer (`sys_st`) | Start, pause, resume, dock, mop, vacuum & mop, wet room clean, mid-mission bin emptying, state |

Both test robots read live state from SharkNinja's newer API; their Ayla data was months stale.

## Known limitations

- **Battery level is unreliable.** The newer API's `Battery_Capacity` telemetry read 100% for an entire 50-minute clean on the test robots.
- **Eco vs Normal is unconfirmed.** `Power_Mode` 0 and 1 are both accepted. Upstream homebridge-sharkiq says 0 is Normal; shark2mqtt says 0 is Eco. This plugin follows upstream until someone checks against the SharkClean app.
- Newer firmware sometimes reports only its mission-start state until something changes. A clean the plugin didn't start can briefly show as docked.
- Robots without a MARD map file or `Robot_Room_List` expose a single "Everywhere" area.
- Identify (`Find_Device`) is accepted by the API but whether the robot plays a sound hasn't been confirmed.

## Development

```sh
npm install        # matterbridge is a devDependency for types and tests (npm >= 11)
npm test
npm run lint
npm run build
```

The design is two pure pipelines, plus the minimum of classes Matterbridge requires:

- **State:** `client.getProperties` → `toMatter` → `diff` → `endpoint.setAttribute` (`src/pipeline/toMatter.ts`, `src/pipeline/diff.ts`)
- **Commands:** Matter command → `MatterCommand` → `toShark` → `client.setProperty` (`src/pipeline/toShark.ts`)

`src/vacuum.ts` sequences the I/O for one vacuum. `src/vacuumDevice.ts` (the endpoint) and `src/platform.ts` (the Matterbridge platform) are the only classes.

To capture real property dumps as test fixtures:

```sh
npm run build
node scripts/dump.mjs --label docked     # signs in interactively the first time
```

`matterbridge` is a devDependency only, for types and tests. Matterbridge refuses to load a plugin whose `package.json` lists `matterbridge` (or any `@matter`/`@matterbridge` package) in **any** dependency field, peer and dev included. So `npm pack` strips those entries from the packed manifest (`scripts/pack-manifest.mjs`, run as `prepack`/`postpack`). At runtime the plugin uses the host's matterbridge.

To try a local build in Matterbridge, install the packed tarball rather than adding the repo directory, because the repo's own `package.json` still lists the devDependency.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

This project is not affiliated with SharkNinja.
