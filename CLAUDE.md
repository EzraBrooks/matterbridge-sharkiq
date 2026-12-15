# CLAUDE.md

## Commands

- `npm test`: runs vitest over `test/**/*.test.ts`. `test/vacuumDevice.test.ts` builds a real matter.js server node in strict validation mode.
- `npm run lint`: runs `@antfu/eslint-config`, failing on any warning. Run `npm run lint:fix` first; it reformats aggressively.
- `npm run typecheck` / `npm run build`: the build uses `tsconfig.build.json`, which covers `src` only.
- `node scripts/dump.mjs`: dumps live properties from real vacuums. Build first.
- Use npm ≥ 11 for installs; npm 10.9 crashes resolving vitest 5's peer graph.

## Architecture

The design is two pure pipelines. Keep it that way:

- `src/pipeline/toMatter.ts`: `SharkProps` → `MatterState`. `diff.ts` turns a pair of states into attribute patches. `mission.ts` tracks the operationCompletion event, and `schedule.ts` sets poll delays.
- `src/pipeline/toShark.ts`: `MatterCommand` (a discriminated union) → `SharkWrite[]`.
- `src/vacuum.ts`: sequences I/O for one vacuum using closures. It contains no decisions.
- `src/vacuumDevice.ts`: `SharkVacuum extends RoboticVacuumCleaner`. It only declares the device and translates commands. `src/platform.ts` is the Matterbridge platform. These are the only classes, apart from Error subclasses; do not add EventEmitters.
- `src/shark/`: the Shark cloud client, ported from homebridge-sharkiq.
  - Stateless request functions: `ayla.ts`, `skegox.ts`, `auth.ts`.
  - Token caching, refresh and API routing: `client.ts`.
  - Pure parsers of raw properties: `readers.ts`, `rooms.ts`.
  - Nothing in `src/shark/` imports matterbridge.

## Shark API facts (verified on hardware, 2026-12-14)

- Both test robots have migrated off Ayla: their Ayla data is months stale. Read live state from the SharkNinja ("skegox") API only.
- Newer firmware (RV2930) reports `sys_st` in `Operating_Mode_Ex` (4 paused, 6 cleaning, 7 returning, 13 docked, 32 dock activity). Its `DockedStatus`/`Charging_Status` go stale for hours, and it reports `Operating_Mode` 6 during room cleans. Older firmware (RV2820) has no `sys_st` but keeps `DockedStatus` current.
- `Operating_Mode` 1 (PAUSE) is ignored; pause with 0 (STOP). Resume with 2. Mop models also take 7 (mop) and 8 (vacuum and mop); 8 is ignored while the robot is still docking.
- Writing `AreasToClean_V3` alone starts a room clean; its `cleantype` (`dry`/`wet`/`deep`) picks vacuum, mop or both. The robot resets it to `*` when the mission ends.
- `Power_Mode`: 0 Normal, 1 Eco, 2 Max. Both robots read 0 while the SharkClean app showed Normal (shark2mqtt's 0 = Eco is wrong).
- Bin emptying: trust `evacuate` > 0, not `Evacuating`. Robots with evacuate-and-resume go home mid-mission to empty, then continue.
- Room names come from the MARD property file (`property-files?properties=MARD`), not `Robot_Room_List`.
- `Battery_Capacity` telemetry on the newer API was stuck at 100% for a whole clean.
- Test fixtures in `test/fixtures/` are sanitized real captures; their `_note` gives provenance.

## Matterbridge / Matter gotchas

- Matterbridge rejects any plugin whose package.json names `matterbridge`, `@matter*` or `@matterbridge*` in any dependency field. The packed manifest is stripped by `scripts/pack-manifest.mjs`. Never add these as dependencies or peerDependencies.

- Matterbridge runs the plugin's command handler *before* its own built-in logic and ignores its return value. Handlers must queue work rather than await the cloud.
- Matterbridge applies run-mode and operational-state changes optimistically. The next poll corrects them.
- Never set `errorStateLabel` or `operationalStateLabel` on standard ids; matter.js rejects registration.
- Never `triggerEvent('operationalError')`; setting the attribute emits it.
- Every clean mode needs the Vacuum tag plus a descriptive tag, or Apple Home hides it.
- Apple Home groups clean modes by tag set and only selects [Vacuum, Mop] as "Vacuum & Mop". Adding `VacuumThenMop` makes the entry unselectable, so the Vacuum then Mop mode uses [Vacuum, Mop] with an accurate label.
- `batPercentRemaining` is in half-percent units (200 = 100%).

## Conventions

- ESM with `.js` import suffixes.
- Files ported from homebridge-sharkiq keep a header saying so (Apache-2.0 §4b). Keep `NOTICE` current.
- Schema (`matterbridge-sharkiq.schema.json`) ↔ `SharkPlatformConfig` in `src/platform.ts` must stay in sync. Action buttons use `buttonText` / `buttonField` and are handled in `onAction`.
