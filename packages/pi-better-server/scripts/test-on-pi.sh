#!/usr/bin/env bash
# Run this package's test suite against a given Pi version without touching the repo's lockfile.
#
#   scripts/test-on-pi.sh 1.0.0 [PREFIX] [TESTS...]    (default PREFIX: <package>/.pi-compat/<version>)
#
# Installs @earendil-works/pi-coding-agent@VERSION and pi-ai@VERSION into PREFIX,
# copies the package next to them, and runs `node --test` there so every import
# resolves to that Pi and not to the workspace's.
set -euo pipefail

PI_VERSION="${1:?usage: test-on-pi.sh <pi-version> [prefix]}"
PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT_DIR="$(cd "$PKG_DIR/../.." && pwd)"
PREFIX="${2:-$PKG_DIR/.pi-compat/$PI_VERSION}"

node "$ROOT_DIR/scripts/sync-shared-ssh-core.mjs"
node "$ROOT_DIR/scripts/sync-runtime-client.mjs"

rm -rf "$PREFIX"
mkdir -p "$PREFIX/packages/pi-better-server" "$PREFIX/scripts/test-support"
printf '{ "name": "pi-compat", "private": true }\n' > "$PREFIX/package.json"
(
  cd "$PREFIX"
  # Older Pi releases use caret ranges between SDK packages. Pin the whole
  # Pi family so a later release cannot enter an earlier compatibility lane.
  npm pkg set \
    "overrides.@earendil-works/pi-ai=$PI_VERSION" \
    "overrides.@earendil-works/pi-agent-core=$PI_VERSION" \
    "overrides.@earendil-works/pi-tui=$PI_VERSION" \
    "overrides.@earendil-works/pi-schema=$PI_VERSION" \
    "overrides.@earendil-works/pi-mcp=$PI_VERSION" \
    "overrides.@earendil-works/pi-codemode=$PI_VERSION" \
    "overrides.@earendil-works/pi-telemetry=$PI_VERSION"
  npm install --save-exact --no-audit --no-fund \
    "@earendil-works/pi-coding-agent@$PI_VERSION" "@earendil-works/pi-ai@$PI_VERSION" \
    tsx@^4.22.3 typescript@^6.0.0 @types/node@^25.0.0 proper-lockfile@^4.1.2
  PI_SDK_VERSION="$PI_VERSION" node <<'NODE'
const { packages } = require("./package-lock.json");
const expected = process.env.PI_SDK_VERSION;
for (const [path, pkg] of Object.entries(packages)) {
  if (/(?:^|\/)node_modules\/@earendil-works\/pi-[^/]+$/.test(path) && pkg.version !== expected) {
    throw new Error(`Compatibility fixture resolved ${path} at ${pkg.version}, expected ${expected}`);
  }
}
NODE
)

cp "$ROOT_DIR/scripts/isolate-registry.mjs" "$PREFIX/scripts/"
cp "$ROOT_DIR/scripts/test-support/remove-owned-fixture.mjs" "$PREFIX/scripts/test-support/"
cp -R "$PKG_DIR/bin" "$PKG_DIR/runtime-artifacts" "$PKG_DIR/src" "$PKG_DIR/test" "$PKG_DIR/scripts" "$PKG_DIR/package.json" "$PKG_DIR/tsconfig.json" "$PREFIX/packages/pi-better-server/"
[ -d "$PKG_DIR/codex-plugin" ] && cp -R "$PKG_DIR/codex-plugin" "$PREFIX/packages/pi-better-server/"
# Activity and permission regressions load the real sibling providers against this SDK.
node "$PKG_DIR/scripts/copy-pi-test-providers.mjs" "$ROOT_DIR" "$PREFIX"
# Install the consumer's declared runtime closure, not just the host's transitives.
# Its host-provided peers must keep resolving to the requested Pi above.
(cd "$PREFIX/packages/pi-better-server" && npm install --omit=dev --ignore-scripts --legacy-peer-deps --package-lock=false --no-audit --no-fund)
(cd "$PREFIX/packages/pi-better-subagents" && npm install --no-save ../pi-better-server --omit=dev --ignore-scripts --legacy-peer-deps --package-lock=false --no-audit --no-fund)
(cd "$PREFIX/packages/pi-better-background-tasks" && npm install --no-save ../pi-better-server --omit=dev --ignore-scripts --legacy-peer-deps --package-lock=false --no-audit --no-fund)
(cd "$PREFIX/packages/pi-better-sandbox" && npm install --omit=dev --ignore-scripts --legacy-peer-deps --package-lock=false --no-audit --no-fund)
(cd "$PREFIX/packages/pi-better-goal" && npm install --omit=dev --ignore-scripts --legacy-peer-deps --package-lock=false --no-audit --no-fund)

cd "$PREFIX/packages/pi-better-server"
installed="$(node -p "require('$PREFIX/node_modules/@earendil-works/pi-coding-agent/package.json').version")"
echo "testing against pi-coding-agent $installed"
tests=("${@:3}")
if [ "${#tests[@]}" -eq 0 ]; then tests=(test/*.test.ts); fi
if [ -n "${TEST_SHARD:-}" ]; then
  tests=("--test-shard=$TEST_SHARD" "${tests[@]}")
fi
PI_RUNTIME_PACK_WORKSPACE="$ROOT_DIR" node --import tsx --import ../../scripts/isolate-registry.mjs --test --test-concurrency=4 "${tests[@]}"
