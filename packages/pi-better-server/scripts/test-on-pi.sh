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
install_options=(--no-audit --no-fund)
if [[ ${PI_COMPAT_CI:-} == 1 ]]; then
  install_options+=(--prefer-offline)
fi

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
  npm install --save-exact "${install_options[@]}" \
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
install_closure() (
  cd "$PREFIX/packages/$1"
  shift
  npm install --omit=dev --ignore-scripts --legacy-peer-deps --package-lock=false "${install_options[@]}" "$@"
)
install_closure pi-better-server
providers=(pi-better-subagents pi-better-background-tasks pi-better-sandbox pi-better-goal)
install_provider() {
  case "$1" in
    pi-better-subagents|pi-better-background-tasks) install_closure "$1" --no-save ../pi-better-server ;;
    *) install_closure "$1" ;;
  esac
}
if [[ ${PI_COMPAT_CI:-} == 1 ]]; then
  # The providers read the completed Server install and write separate trees.
  pids=()
  for provider in "${providers[@]}"; do
    install_provider "$provider" > "$PREFIX/$provider-install.log" 2>&1 &
    pids+=("$!")
  done
  status=0
  for i in "${!providers[@]}"; do
    provider=${providers[i]}
    if wait "${pids[i]}"; then
      tail -n 3 "$PREFIX/$provider-install.log"
    else
      failed=$?
      if [[ $status == 0 ]]; then status=$failed; fi
      printf 'Install failed for %s (exit %s). Log: %s\n' "$provider" "$failed" "$PREFIX/$provider-install.log" >&2
      tail -n 60 "$PREFIX/$provider-install.log" >&2
    fi
  done
  if [[ $status != 0 ]]; then exit "$status"; fi
else
  for provider in "${providers[@]}"; do install_provider "$provider"; done
fi

cd "$PREFIX/packages/pi-better-server"
installed="$(node -p "require('$PREFIX/node_modules/@earendil-works/pi-coding-agent/package.json').version")"
echo "testing against pi-coding-agent $installed"
tests=("${@:3}")
if [ "${#tests[@]}" -eq 0 ]; then tests=(test/*.test.ts); fi
if [ -n "${TEST_SHARD:-}" ]; then
  tests=("--test-shard=$TEST_SHARD" "${tests[@]}")
fi
concurrency=4
if [[ ${TEST_PARTITION:-} == standalone ]]; then concurrency=1; fi
PI_RUNTIME_PACK_WORKSPACE="$ROOT_DIR" node --import tsx --import ../../scripts/isolate-registry.mjs --test --test-concurrency="$concurrency" "${tests[@]}"
