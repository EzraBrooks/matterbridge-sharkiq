# matterbridge-sharkiq

A [Matterbridge](https://github.com/Luligu/matterbridge) plugin that exposes Shark robot vacuums as Matter robotic vacuum cleaners. You can then control them from Apple Home, Google Home, Home Assistant or any other Matter controller.

It talks to SharkNinja's cloud. That means the older Ayla Networks service, plus SharkNinja's newer API, which recent models require. The Shark cloud client is derived from [homebridge-sharkiq](https://github.com/homebridge-plugins/homebridge-sharkiq) by Bubba8291; see [NOTICE](NOTICE).

> **Status: early development.** Start, pause, resume, return to dock, suction and room cleans have been driven through the plugin on an RV2820 (whole-home and room cleans); it has not yet been paired with a Matter controller. See [Known limitations](#known-limitations).

## Features

| Matter | Shark |
|---|---|
| Run mode **Idle / Cleaning** | Start (whole home or selected rooms), return to dock |
| Clean mode **Eco / Normal / Max** | Suction power |
| Pause / Resume / Go home | Pause, resume, return to dock |
| Operational state | Running, Paused, Stopped, Docked, Error |
| Errors | Shark error codes mapped to Matter errors (wheels or brush jammed, stuck, sensor obscured, bin missing, water tank empty, …) |
| Service areas | Rooms from your SharkClean map, for room cleaning |
| Battery | Percentage, charge level, charging state |
| Identify | Plays the find-my-robot sound |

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

1. If your account is in the UK or Europe, enable **SharkClean European Server** and save.
2. Click **Generate login URL**, then reload the page and reopen the plugin settings. The URL is in the **Login URL** field.
3. Open that URL **on a device that does not have the SharkClean app installed**, and sign in. If the app is installed, it intercepts the redirect and uses up the one-time code (you'll see a "Linking Error").
4. The browser ends on a page it cannot open, with an address beginning `com.sharkninja.shark://`. Copy that whole address, or just its `code=` value.
5. Paste it into **Sign in** and click the button. Then restart Matterbridge.

Tokens are stored in `~/Matterbridge/matterbridge-sharkiq/` and refresh automatically. The file names match homebridge-sharkiq's, so if you are migrating you can copy `.sharkiq.json` and `.sharkiq_auth0.json` there instead of signing in again.

## Configuration

| Option | Default | |
|---|---|---|
| `europe` | `false` | Use SharkNinja's UK/EU servers. |
| `vacuums` | `[]` | Serial numbers (DSNs) to expose. Empty exposes all of them. DSNs are logged at startup. |
| `externalAccessory` | `true` | Make each vacuum its own Matter device with its own pairing code. Apple Home and Google Home handle bridged vacuums poorly. |
| `dockedUpdateInterval` | `30000` | Milliseconds between status polls. |
| `invertDockedStatus` | `false` | For vacuums that report the dock the wrong way round. |
| `matrixClean` | `false` | Use the app's two-pass "Matrix Clean" for room cleans. |

Shark's cloud has no push updates, so the state in your Matter controller can be up to one poll interval behind. A poll also runs a few seconds after every command.

## Known limitations

These are inherited from homebridge-sharkiq and will be fixed separately:

- Vacuums on SharkNinja's newer API report the dock as `true`/`false`, which is not recognised, so a docked vacuum shows as Stopped.
- The room list used to build the areas can differ from the one used when a room clean starts (older vs newer API), and areas are numbered by position, so a room clean can target the wrong room.
- Matterbridge rejects a suction change while cleaning, although the vacuum applies it.
- Room cleaning requires a vacuum that reports a room list (`Robot_Room_List`). Many models don't.
- Identify (`Find_Device`) is accepted by the cloud, but nobody has confirmed the vacuum beeps.
- Mop-specific cleaning modes are not exposed yet. The water tank is only reported as an error.

## Development

```sh
npm install        # matterbridge is a devDependency for types and tests (npm >= 11)
npm test
npm run lint
npm run build
```

The plugin is a port of homebridge-sharkiq that keeps upstream's code in place. `src/SharkIQMatterPlatform.ts` is upstream's Homebridge Matter platform, ported to Matterbridge's `RoboticVacuumCleaner`; `src/platform.ts` handles sign-in and discovery; `src/sharkiq-js/` is upstream's Shark cloud client.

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
