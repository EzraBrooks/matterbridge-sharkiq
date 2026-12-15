# CLAUDE.md

## Commands

- `npm test`: runs vitest over `test/**/*.test.ts`. `test/SharkIQMatterPlatform.test.ts` builds the endpoint on a real matter.js server node in strict validation mode.
- `npm run lint`: runs `@antfu/eslint-config`, failing on any warning. Run `npm run lint:fix` first; it reformats aggressively.
- `npm run typecheck` / `npm run build`: the build uses `tsconfig.build.json`, which covers `src` only.
- `node scripts/dump.mjs`: dumps live properties from real vacuums. Build first.
- Use npm ≥ 11 for installs; npm 10.9 crashes resolving vitest 5's peer graph.

## Architecture

This is a port of homebridge-sharkiq, kept where upstream has it so the port diffs as edits against upstream. Keep upstream's code, naming and comments; change only what Matterbridge needs, so `git diff -w` against upstream stays small. Improvements go in their own commits on top.

- `src/platform.ts`: `SharkIQPlatform`, the abstract base platform (`MatterbridgeDynamicPlatform`). Sign-in buttons (`onAction`), login, DSN filtering, linking the newer SharkNinja API.
- `src/SharkIQMatterPlatform.ts`: `SharkIQMatterPlatform`, the platform Matterbridge loads. `createMatterAccessory` builds the `RoboticVacuumCleaner` endpoint; `_buildMatterHandlers` is upstream's command handling; `_startVacuumPolling` is upstream's poll loop, writing attributes through `updateAccessoryState`. Polling starts in `onConfigure`.
- The Shark cloud client: `src/sharkiq-js/` (`ayla_api.ts`, `skegox_api.ts`, `sharkiq.ts`, `properties.ts`, `const.ts`), `src/login.ts`, `src/config.ts`, `src/type.ts`, `src/utils.ts`.
  - Upstream's classes are plain records (`AylaApi`, `SkegoxApi`, `SharkIqVacuum`) with module functions taking the record first.
  - `sharkiq.ts` also holds upstream's pure readers and Matter mappings (`readVacuumFault`, `matterOperationalError`, `readVacuumBattery`, `matterPowerSourceState`, `MATTER_CLEAN_MODES`, `buildServiceAreaCluster`, room encoders).
  - Nothing in the client imports matterbridge.
- Upstream's tests live next to the code (`src/**/*.test.ts`); new tests are in `test/`.

## Matterbridge / Matter gotchas

- Matterbridge rejects any plugin whose package.json names `matterbridge`, `@matter*` or `@matterbridge*` in any dependency field. The packed manifest is stripped by `scripts/pack-manifest.mjs`. Never add these as dependencies or peerDependencies.

- Matterbridge runs the plugin's command handler *before* its own built-in logic and ignores its return value. Handlers must queue work rather than await the cloud.
- Matterbridge applies run-mode and operational-state changes optimistically. The next poll corrects them.
- Never set `errorStateLabel` or `operationalStateLabel` on standard ids; matter.js rejects registration.
- Never `triggerEvent('operationalError')`; setting the attribute emits it.
- Every clean mode needs the Vacuum tag plus a descriptive tag, or Apple Home hides it.
- `batPercentRemaining` is in half-percent units (200 = 100%).

## Conventions

- ESM with `.js` import suffixes.
- Files ported from homebridge-sharkiq keep a header saying so (Apache-2.0 §4b). Keep `NOTICE` current.
- Schema (`matterbridge-sharkiq.schema.json`) ↔ `SharkIQPlatformConfig` in `src/platform.ts` must stay in sync. Action buttons use `buttonText` / `buttonField` and are handled in `onAction`.
