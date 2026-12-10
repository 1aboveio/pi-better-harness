#!/usr/bin/env bash
set -euo pipefail
umask 077
fixture=$1
staging=$2
evidence=$3
node_archive=$4
server="$fixture/npm/node_modules/pi-better-server"
mkdir "$staging"
staging=$(realpath "$staging")
work="$staging/work"
install_root="$staging/runtime"
mkdir "$work" "$install_root"
tar -xzf "$node_archive" -C "$work"
mv "$work/node-v24.14.1-linux-x64" "$work/node"
node_exec="$work/node/bin/node"
[[ $(sha256sum "$node_exec" | cut -d ' ' -f 1) == bf9112eb83a827dc9f9c8d19bb7bddcbf00f7b2fedae18fdcaee05406981f20a ]]
[[ $("$node_exec" -p '`${process.platform}-${process.arch}:${process.versions.node}`') == linux-x64:24.14.1 ]]
cp "$server/scripts/private-runtime/"{installer,format}.ts "$work/"
node -e 'const fs = require("node:fs"); const [out, ...parts] = process.argv.slice(1); fs.writeFileSync(out, Buffer.concat(parts.map(path => fs.readFileSync(path))));' \
  "$work/artifact.gz" "$server/runtime-artifacts/linux-x64.build.gz" "$server/runtime-artifacts/source.gz"
archive_sha=$(jq -er '.provenance.linuxPin.sha256' "$fixture/prepared.json")
build=$(jq -er '.provenance.linuxPin.build.contentId' "$fixture/prepared.json")
[[ $(sha256sum "$work/artifact.gz" | cut -d ' ' -f 1) == "$archive_sha" ]]
# Use the shipped installer. Its locked dependency install and seal occur before timing.
timeout --kill-after=10s 330s "$node_exec" "$work/installer.ts" "$work" "$install_root" "$archive_sha" online "$build" --caller-cleans > "$evidence/staging.json"
manifest="$install_root/releases/$build/runtime.json"
timeout --kill-after=10s 60s "$node_exec" "$work/installer.ts" "$work" "$install_root" "$archive_sha" reuse-only "$build" --caller-cleans > "$evidence/reuse-check.json"
jq -ne --slurpfile staged "$evidence/staging.json" --slurpfile reused "$evidence/reuse-check.json" \
  --slurpfile manifest "$manifest" --slurpfile expected "$fixture/prepared.json" '
  ($staged | length) == 1 and $staged == $reused and $staged == $manifest
  and $manifest[0].build == $expected[0].provenance.linuxPin.build' > "$evidence/manifest-verification.json"
[[ ! -e "$work/installer.pid" && ! -e "$install_root/locks/$build" ]]
printf '%s\n' "$manifest" > "$evidence/manifest-path.txt"
