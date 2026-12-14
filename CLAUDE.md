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

## Matterbridge / Matter gotchas

- Matterbridge runs the plugin's command handler *before* its own built-in logic and ignores its return value. Handlers must queue work rather than await the cloud.
- Matterbridge applies run-mode and operational-state changes optimistically. The next poll corrects them.
- Never set `errorStateLabel` or `operationalStateLabel` on standard ids; matter.js rejects registration.
- Never `triggerEvent('operationalError')`; setting the attribute emits it.
- Every clean mode needs the Vacuum tag plus a descriptive tag, or Apple Home hides it.
- `batPercentRemaining` is in half-percent units (200 = 100%).

## Conventions

- ESM with `.js` import suffixes.
- Files ported from homebridge-sharkiq keep a header saying so (Apache-2.0 §4b). Keep `NOTICE` current.
- Schema (`matterbridge-sharkiq.schema.json`) ↔ `SharkPlatformConfig` in `src/platform.ts` must stay in sync. Action buttons use `buttonText` / `buttonField` and are handled in `onAction`.
