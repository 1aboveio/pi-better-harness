#!/usr/bin/env bash
set -euo pipefail
# Archive members follow the build's public file modes. The parent fixture remains private.
umask 022
side=$1
prepared=$2
unpacked=$3
[[ "$side" == baseline || "$side" == candidate ]]
if [[ "$side" == candidate ]]; then node scripts/sync-operation-coordinator.mjs; fi
node scripts/sync-runtime-client.mjs
if [[ "$side" == candidate ]]; then npm run pretest -w pi-better-server; fi
npm run build:installer -w pi-better-server
if [[ "$side" == baseline ]]; then npm run build:doctor -w pi-better-server; fi
npm run build:web -w pi-better-harness
if [[ "$side" == candidate ]]; then
  node scripts/generate-harness-changelog.mjs
  node scripts/sync-shared-log-utils.mjs
fi
node --input-type=module - "${prepared}/pack-harness" <<'NODE'
import { cpSync } from 'node:fs';
import { basename } from 'node:path';
import { stageHarnessDependencies } from './scripts/stage-harness-dependencies.mjs';

const harnessRoot = process.argv[2];
cpSync('packages/pi-better-harness', harnessRoot, { recursive: true, filter: path => basename(path) !== 'node_modules' });
stageHarnessDependencies({ harnessRoot, ignoreScripts: true });
NODE
# npm ci can chmod workspace bin targets. Both retained packs used Git's 0644 mode here.
chmod a-x packages/pi-better-server/src/cli.ts "$prepared/pack-harness/bin/pi-better-doctor.mjs"
npm pack --json --ignore-scripts --pack-destination "$prepared/tarballs" \
  "$PWD/packages/pi-better-server" "$prepared/pack-harness" > "$prepared/pack.json"
for item in pi-better-server:0.16.0 pi-better-harness:0.73.0; do
  name=${item%:*}
  mkdir -p "$unpacked/$name"
  tar -xzf "$prepared/tarballs/$name-${item#*:}.tgz" -C "$unpacked/$name"
done
