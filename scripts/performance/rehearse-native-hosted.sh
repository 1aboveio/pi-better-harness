#!/bin/bash
set -euo pipefail
umask 077

baseline=584980c564078cf83e740c0b43396e86cf5156e2
anchor=6ef0782ebb755135b0955956c2cfdcb2ea842c73
baseline_tree=74e0db999efdce82c86ad6b49c973accbaba9726
prior_candidate=0bc1caf5a0eb92a98f4cfb5e694fcc5a6a7b849d
baseline_lock_sha=69240865cb2087dddac9544ea1d3f1cdf6bf2b9ab0f15f492140015e435a7610
candidate_lock_sha=3382d83f7fbec77418eb3797bce8eaaa90b3fccff584d03451906d33cd0fd517
sdk=1.0.0
policy_sha=5d6da867b730acdf53900f56ed9ae47c1bb35d37c8761e0913b16cf7db106003
support=packages/pi-better-server/test/support
driver=$support/measure-hosted-input.mjs
summarizer=$support/summarize-hosted-pairs.mjs

logged() {
  local log=$1 rc=0
  shift
  "$@" >"$log" 2>&1 || rc=$?
  if (( rc != 0 )); then
    printf 'Step exited %s. Evidence %s\n' "$rc" "$log" >&2
    tail -n 12 "$log" >&2
  fi
  return "$rc"
}

check_sha() {
  printf '%s  %s\n' "$2" "$1" | sha256sum -c -
}

install_locked() (
  cd "$1" || exit
  check_sha package-lock.json "$2" || exit
  npm ci --allow-remote=all --no-audit --no-fund || exit
  check_sha package-lock.json "$2" || exit
  jq -e --arg sdk "$sdk" '.version == $sdk' node_modules/@earendil-works/pi-coding-agent/package.json
)

verify_candidate_metadata() {
  local manifest=packages/pi-better-harness/package.json
  local windows_upstream=5e215c6af748685a96635bbbd00335f89db30a09
  local pressure_upstream=5ae668501e08653160bccd637a328e3820dc8316
  local pressure_fixture=packages/pi-better-server/test/runtime-subagent-park-fixture.ts
  local -a windows_paths=(
    packages/pi-better-server/test/installed-embedded-stages.test.ts
    packages/pi-better-server/test/installed-embedded.acceptance.mjs
    packages/pi-better-server/test/support/installed-embedded-stages.d.mts
    packages/pi-better-server/test/support/installed-embedded-stages.mjs
  )
  git merge-base --is-ancestor "$prior_candidate" "$candidate" || return
  git merge-base --is-ancestor "$pressure_upstream" "$candidate" || return
  git diff --exit-code --no-renames "$prior_candidate" "$candidate" -- packages package.json ":(exclude)$manifest" \
    "${windows_paths[@]/#/:(exclude,top,literal)}" ":(exclude,top,literal)$pressure_fixture" || return
  git diff --exit-code --no-renames "$windows_upstream" "$candidate" -- "${windows_paths[@]}" || return
  git diff --exit-code --no-renames "$pressure_upstream" "$candidate" -- "$pressure_fixture" || return
  check_sha "$repo/package-lock.json" "$candidate_lock_sha" || return
  jq -es 'length == 2 and .[0].packages["packages/pi-better-harness"].version == "0.87.2" and
    (.[0] | .packages["packages/pi-better-harness"].version = "0.87.3") == .[1]' \
    <(git show "$baseline:package-lock.json") "$repo/package-lock.json" || return
  jq -es 'length == 2 and .[0].version == "0.87.2" and (.[0] | .version = "0.87.3") == .[1]' \
    <(git show "$prior_candidate:$manifest") <(git show "$candidate:$manifest")
}

restore_workload_modes() {
  local path
  local -a cli_paths=(packages/pi-better-server/src/cli.ts packages/pi-better-harness/bin/pi-better-doctor.mjs)
  for path in "${cli_paths[@]}"; do
    if [[ ! -f $path || -L $path || $(git ls-tree "$baseline" -- "$path") != "100644 blob "* ||
      $(git hash-object --no-filters -- "$path") != "$(git rev-parse "$baseline:$path")" ]]; then
      printf 'Unexpected tracked mode or content for %s\n' "$path" >&2
      return 1
    fi
  done
  chmod a-x "${cli_paths[@]}" || return
  printf 'Verified A blob and cleared executable bits for %s\n' "${cli_paths[@]}"
}

storage_mount() {
  local path=$1 mount device sysfs disk disk_device
  mount=$(findmnt --json --target "$path" --output ID,TARGET,SOURCE,FSTYPE,MAJ:MIN,UUID) || {
    printf 'Could not read mount topology for %s.\n' "$path" >&2
    return 1
  }
  mount=$(jq -ce '.filesystems | select(length == 1) | .[0] | select(.fstype == "ext4" or .fstype == "xfs")' <<<"$mount") || {
    printf 'Expected one ext4 or XFS disk-backed mount for %s.\n' "$path" >&2
    return 1
  }
  device=$(jq -er '."maj:min" | select(test("^[0-9]+:[0-9]+$"))' <<<"$mount") || return
  if [[ $(stat -c '%Hd:%Ld' -- "$path") != "$device" ]]; then
    printf 'Mount device disagrees with stat for %s.\n' "$path" >&2
    return 1
  fi
  sysfs=$(realpath -e -- "/sys/dev/block/$device") || {
    printf 'No kernel block device %s for %s.\n' "$device" "$path" >&2
    return 1
  }
  disk=$sysfs
  if [[ -f $sysfs/partition ]]; then disk=${sysfs%/*}; fi
  # Compare whole disks. A different partition or mount of the same disk is insufficient.
  if [[ $disk != /sys/devices/* || $disk == /sys/devices/virtual/* ]] || ! grep -qx 'DEVTYPE=disk' "$disk/uevent"; then
    printf 'Expected a directly attached block disk for %s.\n' "$path" >&2
    return 1
  fi
  disk_device=$(<"$disk/dev") || return
  [[ $disk_device =~ ^[0-9]+:[0-9]+$ ]] || return 1
  jq -c --arg path "$path" --arg sysfs "$disk" --arg device "$disk_device" \
    '. + {path:$path, disk:{sysfs:$sysfs, device:$device}}' <<<"$mount"
}

prepare_state() {
  local runner_temp=$1 temp_mount state_mount allocated_mount uid
  uid=$(id -u) || return
  if [[ $uid == 0 || $(realpath -e -- /mnt) != /mnt ]]; then
    printf 'Expected an unprivileged runner and a canonical /mnt.\n' >&2
    return 1
  fi
  runner_temp=$(realpath -e -- "$runner_temp") || return
  temp_mount=$(storage_mount "$runner_temp") || return
  state_mount=$(storage_mount /mnt) || return
  printf '%s\n' "$temp_mount" "$state_mount"
  if ! jq -es '.[1].target == "/mnt" and .[0].disk.device != .[1].disk.device and
    .[0].disk.sysfs != .[1].disk.sysfs' <<<"$temp_mount"$'\n'"$state_mount" >/dev/null; then
    printf 'Expected /mnt on a separate block disk from the runner temporary directory.\n' >&2
    return 1
  fi
  if [[ -w /mnt ]]; then
    state_home=$(mktemp -d -- /mnt/n1439.XXXXXXXX) || return
  else
    # Only the standard hosted job may allocate directly inside its root-owned mount.
    if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted ||
      ${RUNNER_OS:-} != Linux || ${RUNNER_ARCH:-} != X64 || ${ImageOS:-} != ubuntu24 ||
      ${GITHUB_REPOSITORY:-} != 1aboveio/pi-better-harness || ${GITHUB_EVENT_NAME:-} != pull_request ||
      ${GITHUB_JOB:-} != native-linux || $(id -un) != runner || $(stat -c '%u:%a' -- /mnt) != 0:755 ]]; then
      printf 'Cannot allocate private storage under /mnt as the runner.\n' >&2
      return 1
    fi
    state_home=$(/usr/bin/sudo -n -- /usr/bin/mktemp -d -- /mnt/n1439.XXXXXXXX) || return
    if [[ ! $state_home =~ ^/mnt/n1439\.[[:alnum:]]{8}$ || -L $state_home ||
      $(stat -c '%u:%a' -- "$state_home") != 0:700 ]]; then
      printf 'Unexpected allocation from hosted /mnt.\n' >&2
      return 1
    fi
    /usr/bin/sudo -n -- /usr/bin/chown --no-dereference -- runner "$state_home" || return
  fi
  if [[ ! $state_home =~ ^/mnt/n1439\.[[:alnum:]]{8}$ || $(realpath -e -- "$state_home") != "$state_home" ||
    $(stat -c '%u:%a' -- "$state_home") != "$uid:700" ]]; then
    printf 'Expected a fresh private runner-owned state directory on /mnt.\n' >&2
    return 1
  fi
  allocated_mount=$(storage_mount "$state_home") || return
  if [[ $allocated_mount != "$(jq -c --arg path "$state_home" '.path = $path' <<<"$state_mount")" ]]; then
    printf 'Allocated state is outside the verified mount.\n' >&2
    return 1
  fi
  state_identity=$(stat -c '%d:%i:%u:%a' -- "$state_home") || return
  jq -n --arg identity "$state_identity" --arg base "$state_home/state" \
    --argjson runnerTemp "$temp_mount" --argjson state "$allocated_mount" \
    '{runnerTemp:$runnerTemp,state:$state,stateDirectoryIdentity:$identity,trialBase:$base}' >"$evidence/storage-topology.json"
}

campaign() {
  local mode=$1 right_path=$2 right_sha=$3 out="$evidence/$1"
  local i side target revision report rc
  local -a order reports=()
  mkdir "$out" || return
  for ((i=1; i<=40; i++)); do
    if (( i % 2 == 1 )); then order=(a b); else order=(b a); fi
    for side in "${order[@]}"; do
      if [[ $side == a ]]; then target=$scratch/a; revision=$baseline; else target=$right_path; revision=$right_sha; fi
      report="$out/$side$i.json"
      if [[ -L $state_home || $(stat -c '%d:%i:%u:%a' -- "$state_home") != "$state_identity" ]]; then
        printf 'Verified trial storage changed before %s/%s%s.\n' "$mode" "$side" "$i" >&2
        return 1
      fi
      mkdir -m 700 -- "$PI_SERVER_TEST_BASE" || return
      rc=0
      PI_HOSTED_NATIVE_TARGET="$target" PI_HOSTED_NATIVE_REVISION="$revision" \
        node --import tsx "$repo/scripts/performance/native-hosted-b7550.mjs" "$driver" "$engine" "$model" 1 >"$report" 2>"$out/$side$i.log" || rc=$?
      if (( rc != 0 )); then
        printf '%s trial %s exited %s. Evidence %s\n' "$mode" "$side$i" "$rc" "$report" >&2
        jq -c '{failure,cleanupErrors}' "$report" >&2 || true
        tail -n 10 "$out/$side$i.log" >&2
        return "$rc"
      fi
      rmdir -- "$PI_SERVER_TEST_BASE" || return
      jq -e --slurpfile expected "$evidence/linux-fixture.json" '
        .linuxFixture == $expected[0] and .tooling.linuxFixture == $expected[0] and .inference.cachePrompt == true' "$report" >/dev/null || {
          printf 'Missing or mismatched Linux fixture identity in %s\n' "$report" >&2
          return 1
        }
    done
    reports+=("$out/a$i.json" "$out/b$i.json")
  done
  rc=0
  node "$summarizer" "$mode" "$evidence/policy.json" "${reports[@]}" >"$out/summary.json" 2>"$out/summary.log" || rc=$?
  if (( rc != 0 )); then
    printf '%s summary exited %s. Evidence %s/summary.json and summary.log\n' "$mode" "$rc" "$out" >&2
    jq -c '.results | to_entries[] | .key as $key | .value as $metric | $metric.quantiles[] |
      select(.status != "calibrated" and .status != "within-tolerance") |
      {metric:$key,p,status,interval,tolerance:$metric.tolerance,ceiling:$metric.ceiling,max:$metric.max}' "$out/summary.json" >&2 || true
    tail -n 10 "$out/summary.log" >&2
    return "$rc"
  fi
  local expected=within-tolerance
  if [[ $mode == aa ]]; then expected=calibrated; fi
  jq -e --arg status "$expected" --arg policy "$policy_sha" --arg mode "$mode" '
    .mode == $mode and .policySha256 == $policy and .complete == true and .pairs == 40 and .requiredPairs == 40 and
    ([.results[].quantiles[].status] | length == 54 and all(. == $status))' "$out/summary.json" >/dev/null || {
      printf '%s did not produce all 54 expected quantiles for the frozen policy. Evidence %s/summary.json\n' "$mode" "$out" >&2
      return 1
    }
}

compare() {
  stage=calibrate-aa
  campaign aa "$scratch/a-repeat" "$baseline" || return "$?"

  stage=install-b
  mkdir "$scratch/b" || return "$?"
  git -C "$repo" archive --format=tar --output="$scratch/b.tar" "$candidate" || return "$?"
  sha256sum "$scratch/b.tar" >"$evidence/candidate-archive.sha256" || return "$?"
  tar -xf "$scratch/b.tar" -C "$scratch/b" || return "$?"
  logged "$evidence/install-b.log" install_locked "$scratch/b" "$candidate_lock_sha" || return "$?"

  stage=compare-ab
  campaign ab "$scratch/b" "$candidate"
}

main() {
  [[ $# == 3 ]] || { printf 'Usage: rehearse-native-hosted.sh HEAD RUNNER_TEMP EVIDENCE_DIR\n' >&2; return 64; }
  candidate=$1
  evidence=$(realpath "$3")
  stage=preflight
  trap 'rc=$?; printf "exit=%s stage=%s\n" "$rc" "$stage" >"$evidence/status.txt"' EXIT
  repo=$(git rev-parse --show-toplevel)
  [[ $candidate =~ ^[0-9a-f]{40}$ && $candidate == "$(git rev-parse HEAD)" && $candidate != "$baseline" ]] || {
    printf 'Checkout HEAD does not match the requested candidate commit.\n' >&2; return 1;
  }
  [[ $(git rev-parse "$baseline^{tree}") == "$baseline_tree" ]] || {
    printf 'Pinned A is missing or its tree differs.\n' >&2; return 1;
  }
  git merge-base --is-ancestor "$baseline" "$candidate"
  git merge-base --is-ancestor "$anchor" "$baseline"
  git merge-base --is-ancestor "$anchor" refs/remotes/origin/main
  # shellcheck disable=SC1091
  source /etc/os-release
  [[ $ID == ubuntu && $VERSION_ID == 24.04 && $(uname -m) == x86_64 && $(node --version) == v24.14.1 ]] || {
    printf 'Expected Ubuntu 24.04 x64 with Node 24.14.1.\n' >&2; return 1;
  }
  logged "$evidence/candidate-metadata.log" verify_candidate_metadata

  stage=prepare-storage
  logged "$evidence/storage-preflight.log" prepare_state "$2"
  export PI_SERVER_TEST_BASE="$state_home/state"
  scratch=$(mktemp -d "$2/n1439.XXXXXX")
  mkdir "$scratch/t" "$scratch/npm" "$scratch/assets" "$scratch/engine"
  export TMPDIR="$scratch/t" npm_config_cache="$scratch/npm" UV_CACHE_DIR="$scratch/uv"
  node --input-type=module -e '
    const socket = process.argv[1];
    if (Buffer.byteLength(socket) > 103) throw new Error("Fixture Unix socket exceeds 103 bytes: " + socket);
    console.log(socket);' "$PI_SERVER_TEST_BASE/pbs-hosted-v1/srv/pi-server.sock" >"$evidence/socket-path.txt"
  jq -n --arg candidate "$candidate" --arg candidateTree "$(git rev-parse 'HEAD^{tree}')" \
    --arg baseline "$baseline" --arg baselineTree "$baseline_tree" --arg anchor "$anchor" --arg sdk "$sdk" \
    --arg node "$(node --version)" --arg npm "$(npm --version)" --arg baselineLockSha256 "$baseline_lock_sha" \
    --arg candidateLockSha256 "$candidate_lock_sha" --arg policySha256 "$policy_sha" \
    '$ARGS.named + {host:"ubuntu-24.04/x64", pairsPerCampaign:40, order:"alternating AB/BA", unrelatedSessions:1}' >"$evidence/inputs.json"
  { ps --version; getconf CLK_TCK; ps -p "$$" -o time=,rss=; } >"$evidence/cpu-clock.txt"

  stage=preserve-source
  # Main supplies the bundle prerequisites after a squash removes the PR branch.
  logged "$evidence/bundle-create.log" git bundle create "$evidence/source.bundle" "$anchor..HEAD"
  logged "$evidence/bundle-verify.log" git bundle verify "$evidence/source.bundle"
  [[ $(git bundle list-heads "$evidence/source.bundle" HEAD) == "$candidate HEAD" ]]
  (cd "$evidence" && sha256sum source.bundle >source.bundle.sha256)
  git archive --format=tar --output="$scratch/a.tar" "$baseline"
  check_sha "$scratch/a.tar" 9aada62a00651047f4be4336fa1c5332f9bd580e11b0d9aeaddc1a963b6d658f >"$evidence/baseline-archive.check"

  stage=prepare-engine
  local engine_version engine_hash model_hash
  node scripts/performance/kv-engine.mjs --setup-installed "$scratch/assets" >"$evidence/engine-setup.json" 2>"$evidence/engine-setup.log" || {
    tail -n 12 "$evidence/engine-setup.log" >&2
    return 1
  }
  node --input-type=module -e 'import { pinnedInstalledEngineIdentity } from "./scripts/performance/kv-engine.mjs";
    const { release, engineSha256, executableSha256, modelRevision, modelSha256 } = pinnedInstalledEngineIdentity("linux", "x64", 32768);
    console.log(JSON.stringify({ release, engineSha256, executableSha256, modelRevision, modelSha256 }));' >"$evidence/engine-pins.json"
  engine_version=$(jq -er '.release' "$evidence/engine-pins.json")
  engine_hash=$(jq -er '.executableSha256' "$evidence/engine-pins.json")
  model_hash=$(jq -er '.modelSha256' "$evidence/engine-pins.json")
  logged "$evidence/engine-unpack.log" tar -xzf "$scratch/assets/llama-$engine_version-bin-ubuntu-x64.tar.gz" -C "$scratch/engine"
  engine="$scratch/engine/llama-$engine_version/llama-server"
  model="$repo/scripts/performance/installed-kv-v1.gguf"
  { check_sha "$engine" "$engine_hash" && check_sha "$model" "$model_hash"; } >"$evidence/engine-bytes.check"
  logged "$evidence/engine-version.log" "$engine" --version

  stage=install-aa
  logged "$evidence/workload-checkout.log" git worktree add --detach "$scratch/workload" "$baseline"
  mkdir "$scratch/a" "$scratch/a-repeat"
  tar -xf "$scratch/a.tar" -C "$scratch/a"
  tar -xf "$scratch/a.tar" -C "$scratch/a-repeat"
  logged "$evidence/install-workload.log" install_locked "$scratch/workload" "$baseline_lock_sha"
  logged "$evidence/install-a.log" install_locked "$scratch/a" "$baseline_lock_sha"
  logged "$evidence/install-a-repeat.log" install_locked "$scratch/a-repeat" "$baseline_lock_sha"

  stage=verify-workload
  cd "$scratch/workload"
  [[ $(git rev-parse HEAD) == "$baseline" ]]
  logged "$evidence/workload-modes.log" restore_workload_modes
  git status --porcelain >"$evidence/workload-status.txt"
  [[ ! -s $evidence/workload-status.txt ]] || {
    printf 'Pinned workload has unexpected changes. Evidence %s/workload-status.txt\n' "$evidence" >&2
    return 1
  }
  check_sha "$driver" 5dddf33fa10f0e16e32a2e925e50a8a13071fce39ea68290cd30e0f7c73b3162
  check_sha "$summarizer" 9a3c931e0f77840107c717f6edb480e0f46de6ae8cc6c79ec02c74b7cacf2ae4
  check_sha docs/evidence/1439/native-pair-draft.json "$policy_sha"
  node "$repo/scripts/performance/native-hosted-b7550.mjs" "$driver" --check >"$evidence/linux-fixture.json"
  cp docs/evidence/1439/native-pair-draft.json "$evidence/policy.json"
  compare
  stage=complete
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
