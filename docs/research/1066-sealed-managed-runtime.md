# #1066 evidence for a sealed Windows managed runtime

**No-Go for changing code-ancestor ACL admission with A, B, C1 or C2 today. Go for a C1 proof of concept under the current strict policy.** B's minimal hook leaves two externally influenced resolution APIs observable on the pinned Node. C1 is the smaller recurring download when the verified Node pin is already cached and removes host-side npm from staging. C2 is worth qualifying if a single offline package has material deployment value. The C artifacts below measure preassembly, and neither has demonstrated a sealed runtime. Product Manager owns the delivery decision. [Issue #1066](https://github.com/1aboveio/pi-better-harness/issues/1066)

## Evidence boundaries and trust

- **NTFS.** The reported `0x4` grants directory creation. The delta from `0x1200a9` to `0x1201bf` is `0x116`, covering create-file, create-subdirectory, write extended attributes and write attributes on a directory. The code-ancestor mask excludes these because Node can consult ancestor metadata and `node_modules`. Effective access still depends on the entire chain, inheritance, the owner and the particular access token. Protect each selected child and its contents, including credentials and state. Validate deletion and replacement rights, `WRITE_DAC`, `WRITE_OWNER`, reparse handling and validation-to-use races separately from resolution. These tests concern another ordinary local principal. Machine administrators, the running user, OS application control, and explicitly authorized extensions and tasks have separate trust assumptions. [Microsoft file rights](https://learn.microsoft.com/en-us/windows/win32/fileio/file-access-rights-constants) · [Windows reparse points](https://learn.microsoft.com/en-us/windows/win32/fileio/reparse-points) · [ADR 0034](../adr/0034-windows-managed-runtime-directory.md) · [Mask definition](https://github.com/1aboveio/pi-better-harness/blob/989ac98b5088f94aa0feb589d90bee9863df1cd6/packages/pi-better-server/src/runtime/windows-directory.ts#L70)
- **Distribution and staging.** The checkout pins Node `24.14.1`, Pi SDK `1.7.0`, and Windows Koffi `3.4.0`. Node archive and executable checksums identify those inputs. `npm ci --ignore-scripts` freezes installation to the lock and suppresses lifecycle scripts. The installer still executes npm and separately verifies SDK and Server imports. An inventory can identify a changed tree only when the expected inventory and the paths used during verification and launch are trusted. A prepared closure moves npm to the release builder and needs a release-pinned manifest, including native resources and executable identity, protected atomic publication, and revalidation of selected cache and rollback artifacts. [Node pins](https://github.com/1aboveio/pi-better-harness/blob/989ac98b5088f94aa0feb589d90bee9863df1cd6/packages/pi-better-server/scripts/private-runtime/format.ts#L5) · [SDK pins](https://github.com/1aboveio/pi-better-harness/blob/989ac98b5088f94aa0feb589d90bee9863df1cd6/packages/pi-better-server/scripts/private-runtime/package.json) · [Installer reference supplied by the issue](https://github.com/1aboveio/pi-better-harness/blob/989ac98b5088f94aa0feb589d90bee9863df1cd6/packages/pi-better-server/scripts/private-runtime/installer.ts) · [npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci)
- **JavaScript.** `--no-global-search-paths` disables global paths such as `NODE_PATH`. The ordinary ancestor walk still occurs. A load hook or a check of the final resolved URL occurs after default resolution can consult metadata (`type`, `main`, `exports`, `imports`, self-reference). A fixed map can short-circuit supported lookups before this walk. It must preserve conditions and module formats, address both resolution-only APIs below, and account for preloads, explicit `.mjs`/`.cjs` boundaries and package scopes, dynamic loading, JSON and TS, generated entrypoints, and in-memory and disk compile caches. Node documents that `findPackageJSON()` uses the default resolver and that synchronous hooks registered programmatically are thread-local. Flag-based preloads can carry into worker threads via `execArgv`; each trusted subprocess still needs its own verified executable, entrypoint, options, environment and CWD. [Pinned Node module API](https://nodejs.org/dist/v24.14.1/docs/api/module.html) · [CLI](https://nodejs.org/dist/v24.14.1/docs/api/cli.html) · [CommonJS](https://nodejs.org/dist/v24.14.1/docs/api/modules.html) · [Packages](https://nodejs.org/dist/v24.14.1/docs/api/packages.html) · [Worker threads](https://nodejs.org/dist/v24.14.1/docs/api/worker_threads.html) · [Child processes](https://nodejs.org/dist/v24.14.1/docs/api/child_process.html)
- **Native code.** Windows loads the executable's native dependencies before JS bootstrap. The pinned Node source calls libuv for addons, and the Windows implementation uses `LoadLibraryExW` with `LOAD_WITH_ALTERED_SEARCH_PATH`. A full addon path still allows dependent DLLs to be searched by module name. Microsoft documents that the altered search can include CWD and PATH. Koffi's own dynamic library calls also require independent evidence. Trace loaded image paths and relevant failed lookups for actual signed/pinned artifacts on Windows. Static import tables are a starting point. [Pinned Node native binding](https://github.com/nodejs/node/blob/v24.14.1/src/node_binding.cc#L378) · [Pinned libuv](https://github.com/nodejs/node/blob/v24.14.1/deps/uv/src/win/dl.c) · [Microsoft DLL search order](https://learn.microsoft.com/en-us/windows/win32/dlls/dynamic-link-library-search-order)
- **Codex precedent.** The Windows installer selects a platform archive, verifies a SHA-256 digest, and checks for the executable and packaged helpers. Daemon bootstrap can copy a complete package or reuse a dedicated installation. Eligible implicit local-daemon attachment can fall back to an embedded backend. The Rust package offers a distribution precedent. The corporate ACL and Node addon questions remain open. Node 24.14.1 SEA embeds a CommonJS script and its documented addon path writes a native asset to disk before `dlopen()`. SEA adds a separate signing and qualification question with no demonstrated advantage for this spike. [Codex Windows installer](https://github.com/openai/codex/blob/2fd2a392ed1b78ed4e812b60ae1179c865b8a9f0/scripts/install/install.ps1) · [Codex daemon](https://github.com/openai/codex/blob/2fd2a392ed1b78ed4e812b60ae1179c865b8a9f0/codex-rs/app-server-daemon/README.md) · [Codex TUI](https://github.com/openai/codex/blob/2fd2a392ed1b78ed4e812b60ae1179c865b8a9f0/codex-rs/tui/src/lib.rs) · [Pinned Node SEA](https://nodejs.org/dist/v24.14.1/docs/api/single-executable-applications.html)

### Benign resolution result

Pinned macOS arm64 Node. Both locations held only researcher-created JSON markers. `exports` addressed the ancestor marker, and a local `imports` alias addressed the inside marker. The same fresh process exercised each mode with `--no-global-search-paths`.

| Mode | `require.resolve` from `createRequire` | `import.meta.resolve` | `findPackageJSON` | CJS `require` / ESM `import()` of outside data | Inside alias and builtin |
| --- | --- | --- | --- | --- | --- |
| Stock resolver | `marker.json` | `marker.json` | `package.json` | Both returned marker | Pass |
| Load hook | `marker.json` | `marker.json` | `package.json` | Both rejected | Pass |
| Resolve hook with one fixed mapping | `marker.json` | Rejected | `package.json` | Both rejected | Pass |

The initial assertion that the resolve hook would also reject `require.resolve()` failed. The observed distinction agrees with the pinned CJS helper, which calls `_resolveFilename` directly for `.resolve()`. A closed graph could exclude or replace these call sites, but the tested hook does not enforce that. The experiment establishes resolver behavior for literal JSON and a builtin. Static ESM, ordinary CJS script entry, TS, package-scope reads before registration, cache behavior, worker inheritance and real application launch remain unqualified. [Pinned CJS helper](https://github.com/nodejs/node/blob/v24.14.1/lib/internal/modules/helpers.js#L161) · [Pinned CJS hook dispatch](https://github.com/nodejs/node/blob/v24.14.1/lib/internal/modules/cjs/loader.js#L1110)

## Candidate comparison

| Option | Cold stage and offline implications | Upgrade and maintenance implications | Evidence decision |
| --- | --- | --- | --- |
| A | Current source, pinned Node distribution and lockfile install. A fresh install needs Node and registry artifacts or a complete verified offline supply. | Current supply chain and rollback. Use as the strict-policy control. | Historical synthetic profile refusal on Windows. |
| B | Same layout, downloads and install phases as A, plus a bootstrap or resolution map. Staging and launch each need protection. | A fixed map must follow changes in dependency conditions, dynamic paths, API usage and all launch entrypoints. Runtime path checks add work per resolution and should be measured on cold graph load and cached reuse. | Minimal hook fails the tested resolution boundary. An explicit map integrated at all relevant call sites is still unproven. |
| C1 | Verified, platform-specific preassembled Server closure plus separately pinned Node. Offline staging requires both inputs available. | Content-addressed Node reuse avoids sending the same executable on each Server upgrade. Rebuild the closure on SDK or dependency fixes. Verify both pins before selection and retain the pair for rollback. | Best next PoC. Verify native resource and JS closure before expanding scope. |
| C2 | One platform artifact includes the same closure and pinned Node executable. | One acquisition simplifies offline transfer, but each changed package contains Node again unless transport provides deduplication. Requalify each platform's artifact on Node or dependency fixes. | Useful distribution comparison. Test bootstrap, native policy and rollback before treating it as deployable. |

Use the existing release and provenance flow for any later packaging experiment. Keep platform downloads outside the main Harness tarball. Repeat clean builds and normalize archive ordering and metadata for reproducibility. Record payload hashes and preserve license notices. Actual proxy behavior, offline provisioning, update/rollback and repeatable build hashes remain open. [Release workflow](../../.github/workflows/publish.yml) · [Release guide](../development-and-release.md) · [Performance ADR](../adr/0032-runtime-performance-design.md)

### Measured footprint and timing

Host was macOS 15.6.1 arm64 on APFS, with verified Node 24.14.1, bundled npm 11.11.0, and BSD tar 3.5.3. All Node archive and executable pairs were checked against the repository pins. Cross-target npm `--os`/`--cpu` selects dependencies for measurement. It still does not produce native Windows launch evidence or exact NTFS allocation, and the Windows tree uses Unix npm bin links in this probe. Size data and timings are reproducible using the commands below. [Node download checksums](https://nodejs.org/dist/v24.14.1/SHASUMS256.txt)

The published [Harness 0.68.4](https://www.npmjs.com/package/pi-better-harness/v/0.68.4) tarball is 1,680,631 bytes compressed and 7,061,502 bytes unpacked. [Server 0.11.13](https://www.npmjs.com/package/pi-better-server/v/0.11.13) is 7,066,014 and 16,499,400 bytes respectively. Server contains a 4,334,967-byte shared `source.gz` and five platform build records of 304–306 bytes. `source.gz` SHA-256 is `87cb4c24b64a0a719ae85408703f9d2f9ad7980fc8115217fe55dabbd1d7c3e0`. Its 849 decoded files total 11,897,633 bytes, and its embedded runtime lock SHA-256 matches the checkout (`a73c77db3b9069efbd71e39eeae0decd0f413f5578556a0297e458f31454a586`). A separate platform artifact adds no platform payload bytes to the main Harness tarball in this model. Final manifest or client changes have no measured size.

All sizes below are decimal MB. A/B transfer excludes the base npm packages and uses the observed npm content-cache bytes as a proxy. C1 cold includes the separately acquired upstream Node archive.

| Target | Node archive | npm content blobs | A/B cold proxy | C1 with Node cached | C1 cold total | C2 one archive |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| darwin-arm64 | 51.19 | 26.87 | 78.07 | 34.05 | 85.24 | 72.44 |
| darwin-x64 | 52.37 | 26.87 | 79.25 | 34.03 | 86.40 | 73.63 |
| linux-arm64 | 56.10 | 26.85 | 82.95 | 34.02 | 90.12 | 77.34 |
| linux-x64 | 56.32 | 26.85 | 83.17 | 34.01 | 90.33 | 77.61 |
| win32-x64 | 36.36 | 27.29 | 63.65 | 34.48 | 70.84 | 68.64 |

| Target | Node distro / executable, logical MB | Staged dependencies, logical MB / allocated KiB | npm cache, allocated KiB | A/B `npm ci` / C1 extract / C2 extract, seconds |
| --- | ---: | ---: | ---: | ---: |
| darwin-arm64 | 190.08 / 119.17 | 125.15 / 168,732 | 27,068 | 16.65 / 7.16 / 8.40 |
| darwin-x64 | 192.41 / 121.49 | 125.15 / 169,680 | 29,828 | 13.69 / 5.88 / 6.84 |
| linux-arm64 | 190.79 / 119.88 | 124.97 / 169,588 | 29,252 | 28.06 / 5.82 / 6.77 |
| linux-x64 | 193.42 / 122.50 | 124.97 / 169,188 | 29,732 | 20.78 / 5.81 / 7.25 |
| win32-x64 | 103.28 / 91.43 | 126.28 / 171,516 | 29,768 | 12.58 / 5.43 / 6.27 |

`npm ci` used an empty per-target cache. The first batch timed out during the Windows-target run, and a fresh Windows-target retry completed the row. C2 extraction overlaid the C1 tree. These are local trial durations for isolated stages, with C2 verification, ACL checks and service startup still to measure. The Windows-target components are approximately 246 MB logical for A/B (full Node distro, dependencies, decoded source and one retained source/build payload) and 230 MB for a C2 executable-only layout (with decoded source and without a retained archive). Those are component sums. Final installed and peak staging totals depend on manifest, cache retention, rollback and native file-system layout.

The C1 archive contains the source/build records and preassembled dependency tree. C2 adds only the official Node executable and license. Both retain the full locked dependency tree, including Pi TUI prebuilds for multiple platforms. npm cache content bytes exclude headers, metadata, retries and possible repeated transfers. With the same Node pin, a Windows-target C1 update transfers 34.48 MB, versus 68.64 MB for the tested C2 layout. A cold C2 copy is 2.20 MB smaller than C1 with the full upstream Node ZIP. The C2 size advantage on a cold cache comes from excluding the npm distribution and other files that ship with upstream Node. A separately pinned executable-only C1 asset could narrow this cold-start difference. Its format and compatibility still need verification. Add the actual base npm package transfer separately for a full installation comparison.

On darwin arm64, five SDK import processes took 3.65 seconds on the first run and 0.34–0.39 seconds on the next four. On the extracted C measurement layout, SDK import took 0.35–0.36 seconds for the four repeated C1-style runs with the separate Node binary, and 0.32–0.36 seconds for the four repeated C2-style runs with the included binary. First observations there were 0.69 and 1.61 seconds respectively. Both used the same prepared tree and binary contents. The incumbent import check (`SDK.VERSION` plus `src/server.ts`) passed against decoded published source in that tree at 0.70, 0.43 and 0.41 seconds. These observations measure process/import time on a shared host. End-to-end cold download, offline staging and native warm Server readiness remain unmeasured. There is no integrated B, C1 or C2 runtime performance result.

## Native Windows verification

The [existing `windows-corporate` run](https://github.com/1aboveio/pi-better-harness/actions/runs/47572889417) completed on Windows Server 2025 x64 at `65d207bcf8dfe875ab7f22d38e2ef4af65e63533`. The installed-package lane ran under a disposable ordinary account and logged an inheritable `0x1201bf` on the synthetic profile fixture before and after the run. Doctor and Managed showed strict-policy refusal, Auto used Direct, and the separate packaged staging/concurrent-reuse/IPC step passed. The hosted workflow's launcher uses Node 22 and the artifact pin is Node 24.14.1. The disposable NTFS volume in that fixture has trusted full-control grants and provides a strict-compatible positive control. It does not exercise the isolated untrusted `0x4` volume-root case. [Workflow](../../.github/workflows/ci.yml#L25) · [Fixture](../../scripts/verify-windows-runtime-user.ps1#L58)

The following is ready for the CI owner to run against an existing remote ref as the strict-policy baseline. Use the normal candidate branch lane for a future reviewed fixture. The `windows_corporate_baseline` switch selects the old #1044 revision and is unnecessary here. No new run was dispatched for this spike.

```bash
gh workflow view ci.yml --repo 1aboveio/pi-better-harness
gh run view 47572889417 --repo 1aboveio/pi-better-harness --json jobs,headSha,headBranch
gh run view 47572889417 --repo 1aboveio/pi-better-harness --log
# For the CI owner on a remote ref with this workflow:
gh workflow run ci.yml --repo 1aboveio/pi-better-harness --ref main \
  -f windows_corporate=true -f windows_corporate_baseline=false
```

| Required evidence | Status and follow-up |
| --- | --- |
| Current strict-policy control and safe fixed NTFS volume | Historical native pass on the older ref above. Repeat on the exact candidate revision. Capture runner image, OS build, file system, Node archive/executable digests and effective user/token. |
| Protected child below corporate OI/CI `0x1201bf` and fixed-volume-root `0x4` | Corporate strict refusal observed. Both candidate positive cases and exact `0x4` strict refusal remain untested. Reuse the isolated VHDX and ordinary account, with distinct peer identity and production policy unchanged. Capture redacted SDDL and effective rights before and after. |
| Negative ACL and integrity controls | Require evidence for untrusted modify, delete or replace rights, owner/DACL changes, unsafe inheritance, reparse/substitution, stale or tampered state/code and concurrent publication. Use only disposable fixture paths and deterministic data. |
| Resolver, package metadata and native images | JSON probe passed on macOS with the observed API gaps. Repeat with pinned Windows Node, then check actual candidate preloads and positive/negative marker controls, conditions, caches, actual Koffi and other native resources, startup and shared-library image provenance. Record actual system library paths and policy disposition using a native process and image trace such as [Microsoft Process Monitor](https://learn.microsoft.com/en-us/sysinternals/downloads/procmon). |
| Trusted runtime lifecycle and compatibility | Explorer owns the canonical inventory of installer/verification, entrypoints and environment across Server, guardian restart, activation, runner, managed subagent/bootstrap, workers and child processes, plus extension and task entrypoint boundaries. Use the inventory to drive native install, cold and cached start, restart/recovery and deterministic provider/worker evidence. Developer owns fixture and artifact implementation. |

A native Windows Server run can qualify fixture behavior on that build. Corporate Windows 11 application control, endpoint controls and proxies remain separately unverified. Reopen the ACL admission question only after both target cases and adverse controls pass for the full trusted lifecycle on Windows x64 under the ordinary account. Preserve the runtime identity and owner fencing throughout upgrade and rollback. Coordinate follow-up with the Runtime Doctor and candidate-selection owners from #1049 and #1045. [Issue acceptance criteria](https://github.com/1aboveio/pi-better-harness/issues/1066)

## Reproduction

From the checkout root on macOS arm64, run the footprint probe in Bash. It stages only released artifacts and the checked-in dependency lock into a fresh temporary directory. `curl`, `jq`, `rg`, `shasum`, `unzip` and BSD `tar` are required. To retry a single target after an interruption, use a fresh measurement directory and restrict the `for target` loop to that target. For Windows qualification, use the pinned Windows executable and native npm behavior.

```bash
set -euo pipefail
repo=$PWD
spike=$(mktemp -d /tmp/pi-1066.XXXXXXXX)
cd "$spike"
base=https://nodejs.org/dist/v24.14.1
curl -fsSLO "$base/SHASUMS256.txt"
asset=node-v24.14.1-darwin-arm64.tar.gz
curl -fsSLO "$base/$asset"
rg "  $asset$" SHASUMS256.txt | shasum -c -a 256
tar -xzf "$asset"
node="$spike/node-v24.14.1-darwin-arm64/bin/node"
printf '%s  %s\n' 35d4bc736bbe4161f0c074aa140ddb74586e46969bc2ad63d32c838bec4463ff "$node" | shasum -c -a 256
npm="$spike/node-v24.14.1-darwin-arm64/lib/node_modules/npm/bin/npm-cli.js"
"$node" --version
"$node" "$npm" --version
mkdir packs published-server
"$node" "$npm" pack --ignore-scripts --json --registry=https://registry.npmjs.org \
  --cache "$spike/pack-cache" --pack-destination packs \
  pi-better-server@0.11.13 pi-better-harness@0.68.4 > pack.json
jq -r '.[] | [.filename,.size,.unpackedSize,.integrity] | @tsv' pack.json
tar -xzf packs/pi-better-server-0.11.13.tgz -C published-server
src="$spike/published-server/package/runtime-artifacts"
wc -c "$src"/*.gz
format="$repo/packages/pi-better-server/scripts/private-runtime/format.ts"
for target in darwin-arm64 darwin-x64 linux-arm64 linux-x64 win32-x64; do
  dist=$("$node" --input-type=module -e 'const {nodeDistribution}=await import(process.argv[1]); console.log(JSON.stringify(nodeDistribution(process.argv[2])))' "$format" "$target")
  url=$(jq -r .url <<< "$dist")
  asset=${url##*/}
  dir=$(jq -r .directory <<< "$dist")
  exe=$(jq -r .executable <<< "$dist")
  if [ ! -f "$asset" ]; then curl -fsSLO "$url"; fi
  printf '%s  %s\n' "$(jq -r .archiveSha256 <<< "$dist")" "$asset" | shasum -c -a 256
  if [ "$target" = win32-x64 ]; then
    unzip -qo "$asset"
  elif [ "$target" != darwin-arm64 ]; then
    tar -xzf "$asset"
  fi
  printf '%s  %s\n' "$(jq -r .executableSha256 <<< "$dist")" "$exe" | shasum -c -a 256
  mkdir "closure-$target" "extract-$target"
  cp "$repo"/packages/pi-better-server/scripts/private-runtime/package{,-lock}.json "closure-$target/"
  (
    cd "closure-$target"
    : > empty.npmrc
    /usr/bin/time -p "$node" "$npm" ci --ignore-scripts --no-audit --no-fund \
      --update-notifier=false --registry=https://registry.npmjs.org --cache "$spike/cache-$target" \
      --userconfig "$PWD/empty.npmrc" --globalconfig /dev/null \
      --os="${target%-*}" --cpu="${target##*-}" --libc=glibc
  )
  /usr/bin/time -p tar -czf "C1-inputs-$target.tgz" -C "closure-$target" \
    package.json package-lock.json node_modules -C "$src" source.gz "$target.build.gz"
  /usr/bin/time -p tar -czf "C2-inputs-$target.tgz" -C "closure-$target" \
    package.json package-lock.json node_modules -C "$src" source.gz "$target.build.gz" \
    -C "$spike/$dir" "${exe#*/}" LICENSE
  wc -c "$asset" "$exe" "C1-inputs-$target.tgz" "C2-inputs-$target.tgz"
  du -sk "$dir" "closure-$target/node_modules" "cache-$target"
  for tree in "$dir" "closure-$target/node_modules" "cache-$target/_cacache/content-v2"; do
    find "$tree" -type f -exec stat -f '%z' {} + |
      awk -v tree="$tree" '{sum+=$1; count++} END {printf "%s %.0f bytes %d files\n",tree,sum,count}'
  done
  find "closure-$target/node_modules" -type f -name '*.node' | sort
  /usr/bin/time -p tar -xzf "C1-inputs-$target.tgz" -C "extract-$target"
  /usr/bin/time -p tar -xzf "C2-inputs-$target.tgz" -C "extract-$target"
done
(
  cd "$spike/closure-darwin-arm64"
  mkdir -p agent
  for i in 1 2 3 4 5; do
    PI_CODING_AGENT_DIR="$PWD/agent" /usr/bin/time -p "$node" \
      --no-global-search-paths --no-compilation-cache --input-type=module \
      -e 'const sdk=await import("@earendil-works/pi-coding-agent"); if(sdk.VERSION!=="1.7.0") throw new Error(sdk.VERSION)'
  done
)
```

For the static Windows image inspection, append the following in the same shell. The PE import directory evidence for `node.exe` includes `CRYPT32.dll`, `dbghelp.dll`, `USERENV.dll` and `KERNEL32.dll`. Koffi's 1,299,968-byte addon has `KERNEL32.dll` and `ADVAPI32.dll` in its regular imports and a nonempty delay-import directory. Pi TUI's 8,704-byte Windows x64 addon imports `KERNEL32.dll` and `USER32.dll`. These names do not establish which images Windows loaded or which additional dynamic loads occurred.

```bash
cd "$spike"
for binary in node-v24.14.1-win-x64/node.exe \
  closure-win32-x64/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node \
  closure-win32-x64/node_modules/@earendil-works/pi-tui/native/win32/prebuilds/win32-x64/win32-platform.node; do
  stat -f '%z %N' "$binary"
  xcrun llvm-objdump -p "$binary" | rg -i 'DLL Name:|Delay Import Directory'
done
```

The following commands reproduce the SDK measurements on the extracted layout and the Server import check. They verify and decode only the published source and write into the local measurement tree.

```bash
cd "$spike/extract-darwin-arm64"
mkdir -p agent
code='const sdk=await import("@earendil-works/pi-coding-agent"); if(sdk.VERSION!=="1.7.0") throw new Error(sdk.VERSION)'
for engine in "$node" "$PWD/bin/node"; do
  for i in 1 2 3 4 5; do
    PI_CODING_AGENT_DIR="$PWD/agent" /usr/bin/time -p "$engine" --no-global-search-paths \
      --no-compilation-cache --input-type=module -e "$code"
  done
done
"$node" --input-type=module - <<'JS'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
const raw = readFileSync('source.gz');
if (createHash('sha256').update(raw).digest('hex') !== '87cb4c24b64a0a719ae85408703f9d2f9ad7980fc8115217fe55dabbd1d7c3e0') throw new Error('source mismatch');
const payload = JSON.parse('{"metadataProbe":null' + gunzipSync(raw).toString());
for (const file of payload.files) {
  const output = resolve(file.path);
  if (!output.startsWith(process.cwd() + sep)) throw new Error('outside extraction');
  if (file.path === 'package.json') continue;
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, Buffer.from(file.data, 'base64'), { flag: 'wx' });
}
JS
for i in 1 2 3; do
  PI_CODING_AGENT_DIR="$PWD/agent" PI_SERVER_DIR="$PWD/server-state" /usr/bin/time -p \
    "$node" --input-type=module -e "$code; await import('./src/server.ts');"
done
```

Run the resolution probe using the same `spike` and `node` variables. The temporary fixture contains JSON only. The resolver callback is intentionally limited to one known alias and builtins.

```bash
fixture="$spike/resolution"
mkdir -p "$fixture/node_modules/pi-1066-marker" "$fixture/private"
cd "$fixture"
printf '%s\n' '{"name":"pi-1066-marker","exports":"./marker.json"}' > node_modules/pi-1066-marker/package.json
printf '%s\n' '{"fixture":"outside-data"}' > node_modules/pi-1066-marker/marker.json
printf '%s\n' '{"name":"private-fixture","type":"module","imports":{"#marker":"./inside.json"}}' > private/package.json
printf '%s\n' '{"fixture":"inside-data"}' > private/inside.json
cd private
for mode in baseline load-only resolve-allowlist; do
  "$node" --no-global-search-paths --input-type=module - "$mode" <<'JS'
import { createRequire, findPackageJSON, registerHooks } from 'node:module';
import assert from 'node:assert/strict';
const mode = process.argv[2];
const req = createRequire(import.meta.url);
const pkg = 'pi-1066-marker';
const inside = new URL('./inside.json', import.meta.url).href;
const deny = () => { throw new Error('fixture-blocked'); };
if (mode === 'load-only') registerHooks({ load(url, context, next) {
  if (url.includes('/node_modules/pi-1066-marker/')) deny();
  return next(url, context);
} });
if (mode === 'resolve-allowlist') registerHooks({ resolve(specifier, context, next) {
  if (specifier === '#marker') return { url: inside, format: 'json', shortCircuit: true };
  if (specifier.startsWith('node:')) return next(specifier, context);
  return deny();
} });
const base = path => path.split(/[\\/]/).at(-1);
const probes = {
  cjsResolve: () => base(req.resolve(pkg)),
  esmResolve: () => base(import.meta.resolve(pkg)),
  metadata: () => base(findPackageJSON(pkg, import.meta.url)),
  cjsRead: () => req(pkg).fixture,
  esmRead: async () => (await import(pkg, { with: { type: 'json' } })).default.fixture,
  cjsInside: () => req('#marker').fixture,
  esmInside: async () => (await import('#marker', { with: { type: 'json' } })).default.fixture,
  builtin: () => typeof req('node:fs').readFile,
};
const results = {};
for (const [name, run] of Object.entries(probes)) {
  try { results[name] = await run(); }
  catch (error) { results[name] = error.message; }
}
const read = mode === 'baseline' ? 'outside-data' : 'fixture-blocked';
assert.deepEqual(results, {
  cjsResolve: 'marker.json', esmResolve: mode === 'resolve-allowlist' ? 'fixture-blocked' : 'marker.json',
  metadata: 'package.json', cjsRead: read, esmRead: read,
  cjsInside: 'inside-data', esmInside: 'inside-data', builtin: 'function',
});
console.log(mode, JSON.stringify(results));
JS
done
```
