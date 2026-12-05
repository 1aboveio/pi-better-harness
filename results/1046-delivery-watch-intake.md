# #1046 delivery watcher intake verification

Base `e8ac3d0f`. Local validation used Node v24.21.0 and the workspace's lockfile-installed dependencies. No provider or queue commands ran. The integration test substitutes a local fixture for the external watcher and uses the real authenticated Background tool, supervised runner, terminal import, and SQLite review store.

## Final checks

- `node scripts/sync-runtime-domain.mjs` regenerated Background and coordinator runtime mirrors. The commit includes the Background mirrors. Run the same command after integrating the coordinator changes to refresh the generated store files.
- `node --import tsx --import ./scripts/isolate-registry.mjs --test packages/pi-better-server/test/{delivery-drift-intake,delivery-drift,ci-recovery,cancellation-budget}.test.ts packages/pi-better-harness/test/supervisor-settings.test.ts` passed 13 tests. This covers the two FMM #3074 snapshots, duplicate and materially changed evidence, progress, opted-out mode, exact recipient and head, legacy terminal behavior, and the existing CI recovery and coordinator connection budget. Final intake-only rerun passed both tests after adding the assignment and Goal identity checks.
- `npm run typecheck -w pi-better-server`, `npm run typecheck -w pi-better-harness`, and `npm run typecheck -w pi-better-background-tasks` passed.
- From `packages/pi-better-background-tasks`, `../../node_modules/.bin/vitest run src/delivery-observer.test.ts src/ci-observation.test.ts` passed six tests.
- `node --import tsx --test scripts/tool-schema-compat.test.mjs` passed three tests.

## First failures and fixes

- The first combined test run failed when the test launched another watch with the first wait still pending. The store returned `pending-wait-generation: This execution owner already has a pending wait`. The test now closes the exact wait after observing the terminal result. Original failure in `/tmp/pbh-1046-int-trigger-tests.log`. No cleanup errors followed that failure.
- The initial Server typecheck reported `TS1294` for parameter properties and Goal reported unknown `expandPromptTemplates`, `ui_prompt_start`, and `ui_prompt_end`. The intake uses an erasable structural type and a regular class field. Linking the workspace-specific Goal dependencies resolved the Goal diagnostics. Final output in `/tmp/pbh-1046-int-trigger-final-server-types.log`.
- Running the standalone schema test without `--import tsx` reported `ERR_MODULE_NOT_FOUND` for `managed-authority.js`. The test passed with the TypeScript loader. Original output in `/tmp/pbh-1046-int-trigger-schema.log`.

## Production gap

The installed watcher omits the correlated admission and final batch evidence from terminal stdout. Upstream `1aboveio/ai` owns the watcher and must emit the documented versioned proof. The Console and recipient must independently supply current provider and recipient context to `currentDeliveryDriftRevision` at confirmation and handoff. See `packages/pi-better-server/delivery-drift.md` for both contracts. Until the watcher provides the proof, the existing watch finishes normally and the daemon makes no production review from it.
