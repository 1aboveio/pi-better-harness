#!/usr/bin/env bash
set -euo pipefail
umask 077
pilot_case=${1:-}
case "$pilot_case" in
  direct-idle) mode=direct; scenario=idle; count=1; command_seconds=150 ;;
  warm-daemon-idle) mode=daemon; scenario=idle; count=1; command_seconds=150 ;;
  ordered-historical) mode=embedded; scenario=historical; count=17; command_seconds=215 ;;
  *) printf 'Expected direct-idle, warm-daemon-idle or ordered-historical\n' >&2; exit 2 ;;
esac
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted && $(uname -s) == Linux && $(uname -m) == x86_64 && $(id -u) -ne 0 ]]
[[ $(node -v) == v24.22.3 ]]
repo=$PWD
pilot="$repo/.github/1161-pilot"
root="$RUNNER_TEMP/1161-pilot"
evidence="$root/evidence"
mkdir "$root"
mkdir "$evidence" "$root/npm-tool" "$root/npm-bin" "$root/cache" "$root/home" "$root/tmp"
exec > >(tee "$evidence/pilot.log") 2>&1
export HOME="$root/home" TMPDIR="$root/tmp" npm_config_cache="$root/cache"
export npm_config_userconfig="$root/npmrc" npm_config_globalconfig="$root/global-npmrc"
export LC_ALL=C
node_bin=$(dirname "$(command -v node)")
export PATH="$node_bin:/usr/bin:/bin"
curl --fail --silent --show-error --proto '=https' --max-time 60 \
  https://registry.npmjs.org/npm/-/npm-11.19.1.tgz -o "$root/npm-tool.tgz"
npm_integrity='ztsxKxt/kkIaAs+2i0GU6I+DRmUdrNasxTZKJe9TCdSjKxlhah/4r/hl5ygMD6XAg1qZ9c2TNomR4qgOydp10g=='
actual=$(node -e 'console.log(require("node:crypto").createHash("sha512").update(require("node:fs").readFileSync(process.argv[1])).digest("base64"))' "$root/npm-tool.tgz")
[[ "$actual" == "$npm_integrity" ]]
tar -xzf "$root/npm-tool.tgz" -C "$root/npm-tool"
ln -s "$root/npm-tool/package/bin/npm-cli.js" "$root/npm-bin/npm"
export PATH="$root/npm-bin:$PATH"
[[ $(npm -v) == 11.19.1 ]]

baseline="$repo/pilot-baseline-source"
candidate="$repo/pilot-candidate-source"
runner=scripts/performance/measure-installed-runtime.mjs
runner_hash=224701e7e9b307a20c236397529dd5f8c6795f253df28afa0820966ed586be86
measured=01f92a0245ef1b0056bd35bc939a46e3f9e61ebf
[[ $(git -C "$baseline" rev-parse HEAD) == 6df5436f6fa91a8653bcd358beaa6f51cd48dd08 ]]
[[ $(git -C "$baseline" rev-parse 'HEAD^{tree}') == d8d3951d1854361bc5485ef8f60d0062f35df43c ]]
[[ $(git -C "$candidate" rev-parse HEAD) == 03e744aaea02d73e396ff93981ac5fb731e27dc6 ]]
[[ $(git -C "$candidate" rev-parse 'HEAD^{tree}') == 24f6fb7662662e85c0123fa0947a78054c93aa7c ]]
[[ $(sha256sum "$candidate/$runner" | cut -d ' ' -f 1) == "$runner_hash" ]]
git -C "$candidate" diff --quiet HEAD
git -C "$baseline" diff --quiet HEAD
if [[ "$scenario" == historical ]]; then
  # The archive contains the exact ordered driver and its two differing imports.
  cp "$pilot/historical/"{measure-installed-runtime,installed-runtime-probe}.mjs "$candidate/scripts/performance/"
  fake=packages/pi-better-server/test/fixtures/agent/extensions/fake.ts
  cp "$pilot/historical/fake.ts" "$candidate/$fake"
  (
    cd "$candidate"
    sha256sum -c <<'PINS'
88aa7bb6254e1ad881d615caeb365099d9d9ce1335700e4bab9947bba4982139  scripts/performance/measure-installed-runtime.mjs
9837895e3d63cb1362dde4ada133164bdeb94f4d021222c582be943937ba2057  scripts/performance/installed-runtime-probe.mjs
552afcf628570495d73829da849c79b8bc4939ce349da05e51dff9c686f30d53  packages/pi-better-server/test/fixtures/agent/extensions/fake.ts
PINS
  ) > "$evidence/ordered-toolchain.txt"
fi
# Install and measurement subprocesses get a small environment with no Actions or npm credentials.
isolated=(env -i "PATH=$PATH" "HOME=$HOME" "TMPDIR=$TMPDIR" LC_ALL=C "npm_config_cache=$npm_config_cache"
  "npm_config_userconfig=$npm_config_userconfig" "npm_config_globalconfig=$npm_config_globalconfig")
{
  printf 'Scope: GitHub-hosted Ubuntu x64, ordinary-user, %s Pi per side, %s\n' "$count" "$pilot_case"
  printf 'Pilot: %s  Candidate measured source: %s\n' "$(git rev-parse HEAD)" "$measured"
  id
  uname -a
  grep -E '^(ID|VERSION_ID|PRETTY_NAME)=' /etc/os-release
  node -v
  npm -v
  ps -p $$ -o pid=,ppid=,rss=,time=,comm=
  grep -E '^(Pss|Private_Clean|Private_Dirty):' "/proc/$$/smaps_rollup"
  git -C "$baseline" show -s --format='%H %T'
  git -C "$candidate" show -s --format='%H %T'
  sha256sum "$candidate/$runner" "$candidate/scripts/performance/installed-runtime-probe.mjs"
  printf 'Runner image: %s %s\n' "${ImageOS:-unknown}" "${ImageVersion:-unknown}"
} > "$evidence/host.txt"

# Both trials load the fake extension from the candidate checkout.
(
  cd "$candidate"
  "${isolated[@]}" npm ci --ignore-scripts --no-audit --no-fund --fetch-retries=1 --fetch-timeout=30000
) > "$evidence/driver-dependencies.log" 2>&1

for side in baseline candidate; do
  fixture="$root/prepared-$side"
  unpacked="$root/unpacked-$side"
  side_evidence="$evidence/$side"
  mkdir -p "$fixture/"{tarballs,pi,npm} "$side_evidence"
  cp "$pilot/pi/"package{,-lock}.json "$fixture/pi/"
  cp "$pilot/$side/"package{,-lock}.json "$fixture/npm/"
  cp "$pilot/$side/tarballs/"{pi-better-server-0.16.0,pi-better-harness-0.73.0}.tgz "$fixture/tarballs/"
  "${isolated[@]}" node "$pilot/verify.mjs" prepare "$side" "$fixture" "$unpacked"
  cp "$fixture/prepared.json" "$side_evidence/"
  cp "$fixture/npm/package-lock.json" "$side_evidence/installed-client-lock.json"
  (
    cd "$fixture/pi"
    "${isolated[@]}" npm ci --ignore-scripts --no-audit --no-fund --fetch-retries=1 --fetch-timeout=30000
  ) > "$side_evidence/pi-install.log" 2>&1
  (
    cd "$fixture/npm"
    "${isolated[@]}" npm ci --ignore-scripts --legacy-peer-deps --no-audit --no-fund --fetch-retries=1 --fetch-timeout=30000
  ) > "$side_evidence/client-cache-install.log" 2>&1
  node "$pilot/verify.mjs" installed "$fixture" > "$side_evidence/prepared-check.log" 2>&1
done

if [[ "$mode" == daemon ]]; then
  node_archive="$root/node-v24.14.1-linux-x64.tar.gz"
  curl --fail --silent --show-error --proto '=https' --max-time 60 \
    https://nodejs.org/dist/v24.14.1/node-v24.14.1-linux-x64.tar.gz -o "$node_archive"
  [[ $(sha256sum "$node_archive" | cut -d ' ' -f 1) == ace9fa104992ed0829642629c46ca7bd7fd6e76278cb96c958c4b387d29658ea ]]
  for side in baseline candidate; do
    "${isolated[@]}" bash "$pilot/stage-daemon.sh" "$root/prepared-$side" "$root/warm-$side" "$evidence/$side" "$node_archive" \
      > "$evidence/$side/staging.log" 2>&1
  done
fi

snapshot() {
  date -u +'%FT%TZ'
  uptime
  grep -E '^(MemAvailable|MemTotal|SwapTotal|SwapFree):' /proc/meminfo
  grep '^cpu ' /proc/stat
  grep -E '^(oom_kill|pgmajfault|pswpin|pswpout) ' /proc/vmstat
  for resource in cpu memory io; do
    if [[ -r /proc/pressure/$resource ]]; then grep -H . "/proc/pressure/$resource"; fi
  done
  local group
  group=$(awk -F: '$1 == "0" { print $3 }' /proc/self/cgroup)
  if [[ -n "$group" ]]; then
    for metric in cpu.max memory.max memory.current memory.peak memory.events; do
      local path="/sys/fs/cgroup${group%/}/$metric"
      if [[ -r "$path" ]]; then grep -H . "$path"; fi
    done
  fi
}

for side in baseline candidate; do
  fixture="$root/prepared-$side"
  result="$root/run-$side"
  side_evidence="$evidence/$side"
  trial_env=("PI_BASELINE_SCENARIO=$scenario" PI_BASELINE_SHUTDOWN_BATCH=2)
  if [[ "$scenario" == historical ]]; then trial_env+=(PI_BASELINE_STARTUP_BATCH=2); fi
  transport=()
  if [[ "$mode" == daemon ]]; then
    trial_env+=("PI_BASELINE_DAEMON_RUNTIME_MANIFEST=$(< "$side_evidence/manifest-path.txt")")
    transport+=("$root/d-$side")
  fi
  command=("${isolated[@]}" "${trial_env[@]}" node "$runner" "$fixture" "$result" "$mode" "$count" 3000 "${transport[@]}")
  printf '%q ' "${command[@]}" > "$side_evidence/command.txt"
  printf '\n' >> "$side_evidence/command.txt"
  snapshot > "$side_evidence/before.txt"
  status=0
  (cd "$candidate" && setsid --wait bash -c 'printf "%s\n" "$$" > "$1"; shift; exec timeout --kill-after=10s "$@"' \
    pilot "$side_evidence/session-id" "${command_seconds}s" "${command[@]}") > "$side_evidence/runner.log" 2>&1 || status=$?
  printf '%s\n' "$status" > "$side_evidence/runner-exit"
  snapshot > "$side_evidence/after.txt"
  for file in report.json install.log daemon.log samples; do
    if [[ -e "$result/$file" ]]; then cp -R "$result/$file" "$side_evidence/"; fi
  done
  for (( index=0; index<count; index++ )); do
    for suffix in jsonl stderr; do
      file="$result/pi-$index.$suffix"
      if [[ -f "$file" ]]; then cp "$file" "$side_evidence/"; fi
    done
  done
  node "$pilot/verify.mjs" cleanup "$result" "$side_evidence/session-id" > "$side_evidence/cleanup.json"
  [[ "$status" == 0 ]]
  if [[ "$scenario" == historical ]]; then
    for marker in "$result"/worker-*.txt; do
      if [[ -f "$marker" ]]; then cp "$marker" "$side_evidence/"; fi
    done
  fi
  node "$pilot/verify.mjs" report "$fixture" "$result" "$count" "$pilot_case" > "$side_evidence/verification.json"
  node "$pilot/verify.mjs" installed "$fixture" "$result/agent/npm"
done
node "$candidate/scripts/performance/summarize-installed-runtime.mjs" "$root/run-baseline" "$root/run-candidate" > "$evidence/comparison.json"
node --input-type=module - "$evidence" "$count" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dir = process.argv[2];
const count = Number(process.argv[3]);
const read = path => JSON.parse(readFileSync(`${dir}/${path}`));
const baseline = read('baseline/report.json');
const candidate = read('candidate/report.json');
assert.deepEqual(candidate.machine, baseline.machine);
assert.deepEqual(candidate.pi, baseline.pi);
const summary = read('comparison.json');
assert.equal(summary.runs.length, 2);
assert.deepEqual(summary.runs.map(run => run.source), [baseline.source, candidate.source]);
assert.ok(summary.runs.every(run => run.count === count && run.gracefulExits === count));
assert.deepEqual(summary.budgets, []);
console.log(`Verified one hosted pair at ${count} Pi per side. The comparison has no budget verdict.`);
NODE
