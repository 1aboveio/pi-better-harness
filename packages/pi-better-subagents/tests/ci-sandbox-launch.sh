#!/usr/bin/env bash
# Run one managed launch shard from packages/pi-better-server in native sandbox CI.
set -euo pipefail
export LC_ALL=C
shopt -s nullglob

shard=$1
concurrency=$2
separate_file=${3:-}
files=()
index=0
for file in test/runtime-subagent-*.test.ts; do
  case "$file" in
    # Keep the installed-runtime recovery separate from the long handoff cases.
    test/runtime-subagent-park.test.ts|test/runtime-subagent-park-resume.test.ts) lane=1 ;;
    test/runtime-subagent-park-handoff.test.ts) lane=2 ;;
    *)
      lane=$((index % 2 + 1))
      index=$((index + 1))
      ;;
  esac
  if [[ "$shard" == "$lane" && "$file" != "$separate_file" ]]; then
    files+=("$file")
  fi
done

if [[ ${#files[@]} -eq 0 ]]; then
  echo "No managed launch tests for shard $shard in $PWD" >&2
  exit 1
fi
exec node --import tsx --import ../../scripts/isolate-registry.mjs --test --test-concurrency="$concurrency" "${files[@]}"
