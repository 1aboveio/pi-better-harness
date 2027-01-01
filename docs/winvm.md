# Debug a worktree on Windows Server x64

Run `npm run winvm -- <command>` from a local macOS or Linux checkout. Each session uses one pay-as-you-go Tencent Cloud CVM. You can edit and sync the same worktree repeatedly until the session expires. GitHub Actions continues to run the required `windows-verify` check.

## Set up a test scope

Install Git, tar, Node.js 22.19+ and the optional local cloud SDKs with `npm ci --prefix scripts/winvm`. Normal workspace installation and tests use no cloud credentials.

Have the test account administrator prepare these resources in Hong Kong or Singapore.

- A dedicated non-default VPC and subnet. Tag both `managed-by=pi-harness-winvm`. Reserve IPv4 address **subnet base + 6** for the VM. All clients in a scope request this same primary address, so competing allocations cannot take two different addresses. Keep production workloads and peering out of this VPC.
- A security group with empty ingress or explicit drop rules for all ingress. The default `private` egress requests zero public bandwidth and no public address. For an isolated subnet without NAT, set `"egress": "instance"` to use a CVM-bound ordinary IPv4 address with fixed 2 Mbps hourly bandwidth and the same deny-all ingress. The instance and bandwidth are both quoted before launch. Allow DNS and outbound HTTPS through the selected egress to TAT, the regional COS endpoint, nodejs.org, GitHub release assets and the npm registry. The subnet route table accepts local and NAT routes. Allow the TAT notification channel on TCP 8186 and instance metadata over HTTP. Check the separate cost of running a NAT gateway before setting up a new test network.
- A private standard COS bucket in the same region. Keep versioning off, leave the bucket policy unset, and grant the operator access through CAM. Add an enabled lifecycle rule with prefix `winvm/` and expiration after **one day**. Each transfer uses a unique object and a signed GET or PUT URL valid for at most five minutes. The local COS client times out after 60 seconds of socket inactivity. A failed sync can be retried on the same VM. Successful transfers delete their objects. Lifecycle expiry bounds retention after an interruption, subject to COS lifecycle processing.
- A dedicated CAM sub-user or temporary STS role. Inject its credentials through the local credential manager using `TENCENTCLOUD_SECRET_ID`, `TENCENTCLOUD_SECRET_KEY`, and `TENCENTCLOUD_SESSION_TOKEN` for temporary credentials. The CLI verifies the caller's account and rejects root. Keep credentials out of the worktree, command arguments and Windows guest.

Grant the following actions within the verification account. Scope resource-level grants to the test region, network, image and tagged instances wherever the service supports it. Keep query actions that require a wildcard separate from grants to allocate, execute or terminate. Restrict TAT to the test CVMs. Use a dedicated test account if your CAM policy cannot enforce that boundary.

| Service | Actions |
| --- | --- |
| STS | `GetCallerIdentity` |
| VPC | `DescribeVpcs`, `DescribeSubnets`, `DescribeRouteTables`, `DescribeSecurityGroupPolicies`, and `DescribeAddresses` for instance-bound egress. The regional APIs can require the legacy CAM actions `cvm:DescribeSecurityGroupPolicys` and `cvm:DescribeAddresses`. |
| CVM | `DescribeImages`, `InquiryPriceRunInstances`, `RunInstances` with tags at launch and CAM payment permission `finance:trade`, `DescribeInstances`, `DescribeInstancesActionTimer`, `TerminateInstances` |
| TAT | Grant `RunCommand` and `DescribeInvocationTasks` for the verification CVM resources. Keep `DescribeAutomationAgentStatus` with the read-only queries if CAM requires a wildcard for that action. See the resource forms below. |
| CBS | `DescribeDisks` uses the CAM action `cvm:DescribeDisks`. |
| COS | Read the bucket ACL, policy, versioning and lifecycle on the test bucket. Give `GetBucket` a prefix condition. Give `GetObject`, `PutObject` and `DeleteObject` access to objects under `winvm/`. |

For TAT on an allocated VM, scope `tat:RunCommand` to `qcs::cvm:<region>:uin/<account>:instance/<instance-id>`. Grant `tat:DescribeInvocationTasks` on that same instance resource and `qcs::tat:<region>:uin/<account>:command/*`. The CLI runs an unsaved command and polls with both the exact `instance-id` and `invocation-id`. A polling request with only `invocation-id` can require `instance/*` in CAM. If one identity must allocate and bootstrap a VM before its ID is known, scope the instance grants to the dedicated region and verification tag where CAM supports that condition. The CLI still checks instance ownership and the provider-side termination timer. `RunInstances` also needs `qcs::cvm:<region>:uin/<account>:systemdisk/*` for the new system disk, alongside the approved VPC, subnet, security group, and image.

For COS, use `qcs::cos:<region>:uid/<account>:<bucket-with-appid>` for bucket actions and `qcs::cos:<region>:uid/<account>:<bucket-with-appid>/winvm/*` for object actions. On the bucket-level `cos:GetBucket` grant, use `{"string_like":{"cos:prefix":["winvm%2F*"]}}`. The SDK sends the session prefix as `prefix=winvm%2F<session-id>%2F`. Keep the literal `winvm/` in the lifecycle rule and object resource. When granting access for one known session, the listing condition can use the exact encoded value `winvm%2F<session-id>%2F`, with object access limited to `/winvm/<session-id>/*`.

Create `.winvm/config.json` at the worktree root. Replace the example identifiers with the approved account UIN and test resources.

```json
{
  "account": "123456789",
  "region": "ap-hongkong",
  "vpc": "vpc-example",
  "subnet": "subnet-example",
  "securityGroup": "sg-example",
  "bucket": "pi-winvm-1234567890",
  "image": "img-9tzezztj",
  "instanceType": "SA5.LARGE8"
}
```

The CLI checks the selected regional image at each new allocation. The default is the English Windows Server 2022 x64 public image. Another official Windows Server 2022 or 2025 x64 image can be selected. Both allowed instance types, `SA5.LARGE8` and `S5.LARGE8`, have 4 vCPU and 8 GB RAM. The system disk is fixed at 80 GB (balanced SSD, `CLOUD_BSSD`). The TTL defaults to two hours and accepts 30 through 480 minutes inclusive. For extended verification use `--ttl 8h` for both the quote and allocation. Reuse the VM for install, upgrade and regression checks during this window. Reusing a session keeps its original expiry.

## Run a debugging session

```sh
npm run winvm -- up --ttl 2h
# After the operator approves the account, quote and budget in its billing currency:
npm run winvm -- up --ttl 2h --approve-cost 5
npm run winvm -- status
npm run winvm -- files
npm run winvm -- sync
npm run winvm -- exec --timeout 900 'npm ci'
npm run winvm -- exec 'whoami; (Get-CimInstance Win32_OperatingSystem).Caption; node -p "process.arch"; node --version; .\node_modules\.bin\pi.cmd --version'
```

The first `up` prints the CVM quote. The approved invocation requests a fresh quote and rejects an estimate above the supplied ceiling. The amount covers the quoted CVM configuration and any instance-bound hourly bandwidth for the requested TTL. COS requests, storage and NAT traffic have separate charges. An existing session keeps its original deadline when reused.

CVM receives a scheduled termination in the original creation request. The CLI reads back the exact instance, action, UTC expiry and pending status before bootstrap. Windows setup installs checksum-pinned Node 22/npm and PortableGit with Git Bash. TAT invokes a fixed launcher. Windows Task Scheduler starts each product command under the local `PiWinTest` account with a limited token. Bootstrap preserves existing batch-logon rights and adds the test user. Windows DPAPI protects the generated local password under SYSTEM, in a directory accessible only to SYSTEM and administrators. The launcher keeps its script in Program Files, grants the user write access to the output file, and removes the task when it finishes. The command verifies its own identity before accessing the workspace.

To exercise two edits, modify a tracked file and create an untracked source file in the worktree. Sync before each run. This example runs a Windows contract from the existing Windows CI lane and saves its output.

```sh
npm run winvm -- sync
npm run winvm -- exec 'Set-Location packages/pi-better-background-tasks; & ..\..\node_modules\.bin\vitest.cmd run src/windows-paths.test.ts *> ..\..\result.txt; exit $LASTEXITCODE'
npm run winvm -- pull result.txt
# Make the second edit locally.
npm run winvm -- sync
npm run winvm -- exec 'Set-Location packages/pi-better-background-tasks; & ..\..\node_modules\.bin\vitest.cmd run src/windows-paths.test.ts *> ..\..\result.txt; exit $LASTEXITCODE'
npm run winvm -- pull result.txt
npm run winvm -- exec 'exit 37'
npm run winvm -- down
```

`files` lists the local paths selected for transfer. Sync reads current tracked files and non-ignored untracked source, documentation and fixtures with supported extensions. It excludes credentials and key files, local state, dependency and build directories, links and untracked dot directories outside `.github`. Inspect the list and keep secrets out of source code. The snapshot includes at most 128 MiB of files. Each sync replaces the remote source tree and retains its root `node_modules`. Rerun `npm ci` after dependency changes. Pull results before the next sync or teardown. Files up to 64 MiB are checksum-verified and saved under `.winvm/evidence/<session>/`.

TAT combines stdout and stderr. `exec` defaults to 300 seconds and accepts 1 through 1800 seconds, capped at the remaining session lifetime. A remote nonzero exit reaches the caller. TAT timeout, missing exit status or dropped output also fails the command. Redirect verbose output to a file and pull it separately. The CLI displays the exact remote exit value if the local shell cannot represent it.

### Verify Windows 8.3 paths in a four-hour session

Use the existing test scope and scoped credentials. If you use `tccli sts AssumeRole`, keep the temporary credentials in memory and pass them through the local environment described above. Renew them before later commands if they expire during the session. Start a new session for the full four hours.

```sh
npm run winvm -- up --ttl 4h
# After reviewing the quote, set APPROVED_COST to the operator's ceiling in the billing currency.
npm run winvm -- up --ttl 4h --approve-cost "${APPROVED_COST:?Set the approved ceiling}"
npm run winvm -- status
```

Before syncing, confirm that `ready` is `true`, `timer.action` is `TerminateInstances`, `timer.status` is `UNDO` and `timer.at` matches `expires` in UTC. Run this subset of `windows-native` through TAT as the limited `PiWinTest` user. No desktop sign-in is needed.

`winvm exec` normally uses a long `TEMP` path. The command below sets `TEMP` and `TMP` to the NTFS short path for one test process so it matches runners that supply an 8.3 profile name. To compare before and after a fix, pull the first logs before syncing the edit and repeat the checks on the same VM. Record both source hashes and the Node and Windows versions.

```sh
npm run winvm -- sync
npm run winvm -- exec 'whoami; node --version; (Get-CimInstance Win32_OperatingSystem).Caption'
npm run winvm -- exec --timeout 900 'cmd.exe /d /c "npm.cmd ci --prefer-offline --no-audit --no-fund > install.log 2>&1"; exit $LASTEXITCODE'
npm run winvm -- exec 'cmd.exe /d /c "node --import tsx --test packages/pi-better-server/test/windows-runtime-directory.test.ts > runtime.log 2>&1"; exit $LASTEXITCODE'
npm run winvm -- pull runtime.log
npm run winvm -- exec '
  $short = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TEMP).ShortPath
  if ($short -eq $env:TEMP) { throw "No 8.3 profile alias" }
  $env:TEMP = $env:TMP = $short
  Set-Location packages/pi-better-subagents
  cmd.exe /d /c "node --import tsx --import ./tests/isolate-registry.mjs --test tests/permission-policy.test.mjs tests/direct-owner.test.mjs tests/default-extension-policy.test.mjs tests/extension-paths.test.mjs ../pi-better-server/test/windows-extension-source.test.ts > ..\..\extensions.log 2>&1"
  exit $LASTEXITCODE'
npm run winvm -- pull extensions.log
```

Pull the logs even after a test failure, before the next sync or teardown. For installation failures, run `npm run winvm -- pull install.log`. In `extensions.log`, check that both `Windows 8.3` tests ran and passed. If the profile has no alias, or either test is missing or marked `# SKIP`, record 8.3 coverage as unverified. Unrelated platform skips are expected.

When finished, verify cleanup with `npm run winvm -- down` followed by `npm run winvm -- status`. Expect `No local session.`

## Accept a Windows release candidate

Use the same VM for the packaged runtime and the installed public tools. Start the session using the quote, budget and TTL above. From the candidate checkout, prepare the Harness tarball and its six pinned first-party dependencies, or use those artifacts from the release build. `sync --packs` adds these exact files to the verified source snapshot under `runtime-packs/`.

```sh
mkdir -p .winvm/packs
npm pack --silent --pack-destination "$PWD/.winvm/packs" -w pi-better-server -w pi-better-subagents -w pi-better-goal -w pi-better-sandbox -w pi-better-ssh -w pi-better-harness
npm run pack:compact-background -- "$PWD/.winvm/packs"
npm run winvm -- sync --packs .winvm/packs
```

Have the VM administrator create an ordinary local account named `Pi Product Test` and the directory `C:\Users\Public\Pi VM acceptance`. Give this account and `PiWinTest` Modify access to the directory and its children. Keep the default read access to the synced source. Sign in as `Pi Product Test` using the Tencent CVM VNC console. Keep the desktop unlocked for the visible-window control. The VM security group can keep denying all incoming connections.

Choose a new result directory for each attempt. From the operator checkout start the peer check below, then run the desktop command while the peer is waiting. The two users check whether Windows refuses access from a different account to the service's named pipe.

```sh
npm run winvm -- exec --timeout 900 '& .\scripts\verify-windows-runtime-user.ps1 -ObservePipeIn "$env:PUBLIC\Pi VM acceptance\candidate-1\exchange"'
```

On the signed-in Windows desktop, open **Windows PowerShell** (5.1) from Start and run the following command. This loads the built-in Windows modules used to hash the tarballs.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\winvm-work\source\scripts\verify-windows-vm.ps1 -Results "$env:PUBLIC\Pi VM acceptance\candidate-1"
```

The desktop command records the OS, session, tools and package hashes. It checks cold and offline staging, two-client reconnection and shutdown, the installed bootstrap and SDK CLI, and the public Git Bash task lifecycle. It verifies visibility with a real control window, checks stop and log retrieval, then reads the same receipt after a clean install and after upgrading from Harness 0.63.6, the last registry release before Windows support.

After the desktop command exits, copy its four logs into the synced workspace and pull them. Preserve any failing logs before syncing again. `result.txt` reports the exit codes of both suites.

```sh
npm run winvm -- exec 'Copy-Item "$env:PUBLIC\Pi VM acceptance\candidate-1\*.log","$env:PUBLIC\Pi VM acceptance\candidate-1\result.txt" -Destination .'
for file in environment.log service.log product.log result.txt; do
  npm run winvm -- pull "$file" || exit 1
done
```

Record the candidate commit, package hashes, Windows version, desktop observations, test outcomes, scheduled expiry and subsequent cleanup verification in the PR or release issue. After publishing, collect the published Harness, Server, Subagents and Background Tasks versions with `npm pack <name>@<version>` in a fresh directory and sync them with `--packs`. Repeat the peer and desktop commands with a fresh result directory, adding `-RegistryVersion <published Harness version>` to the desktop command. The service suite checks the published tarballs. The product suite installs Harness by version alongside its host SDK and lets npm resolve the product dependencies. Pull the four new logs.

Pull logs before the verified cloud termination time. For an extended session, leave the timer in place between runs. After expiry, use the following commands from the operator checkout to verify cleanup. Running `down` earlier terminates the session immediately.

```sh
npm run winvm -- down
npm run winvm -- status
```

## Qualify Windows sandbox changes

For changes to Windows sandbox admission or enforcement, use the existing Windows Server 2022 or 2025 x64 test scope. Request the operator's approval for the quote and TTL before allocating the CVM. Run the commands below as the existing limited `PiWinTest` user through `winvm exec`. No desktop sign-in is needed.

Start from a clean candidate checkout. Record `git rev-parse HEAD`, the region, instance type and image, and the SHA-256 printed by sync. Use the candidate tarballs prepared above, then run the installed-product check and pull its log, including when the check fails.

```sh
npm run winvm -- sync --packs .winvm/packs
npm run winvm -- exec --timeout 1500 'cmd.exe /d /c "node scripts\verify-windows-product.mjs runtime-packs --sandbox-baseline > sandbox-product.log 2>&1"'
npm run winvm -- pull sandbox-product.log
npm run winvm -- down
npm run winvm -- status
```

The product check records package hashes, versions, host Node and ordinary-user identity. With Main enabled it attempts a registered write and shell command. Independent Background and Subagents checks request real work and check the refusal, remedy, absent launch receipt and missing payload marker. With confinement explicitly off, the same tools must write files, return task logs and recover a worker result. Record the exit code, review the log for identifiers before sharing, and record verified teardown.

Use the [native feasibility workflow](https://github.com/1aboveio/pi-better-harness/blob/1dea051b/.github/workflows/probe-windows-native.yml) to repeat the SDK, restricted-token and AppContainer checks on disposable GitHub Server runners. The workflow creates an ordinary local test account and removes it after use. The pinned fixtures, build numbers and launch results are in [ADR 0035](adr/0035-windows-sandbox-wsl.md).

Required confinement currently refuses native Windows work before payload execution. Once a native backend passes feasibility, run the applicable [sandbox golden paths](tests/sandbox-compatibility.smoke.manifest.json) through the registered tools, including managed child stdio, protected state, Windows path aliases, cancellation and process cleanup. [#1020](https://github.com/1aboveio/pi-better-harness/issues/1020) tracks installed-product qualification.

## Recover and clean up

`.winvm/session.json` contains the account, region, test resources, instance ID, session UUID and expiry. Keep the journal after an interrupted command. Reuse the same worktree for recovery. A local lock rejects overlapping invocations. After a killed CLI its lock can take one minute to clear.

- If `up` reports that the reserved VPC IP is in use, check for an active session in the subnet. After teardown, Tencent can take a moment to release the private address. Retry after it is free.
- Run `status` to see the instance state and its provider-side timer. If bootstrap stopped partway, run `down` before starting another session. A VM that has expired can still need local reconciliation.
- Run `down` again if CVM or CBS is still releasing resources. It verifies ownership, waits for the exact VM, system disk and any recorded ordinary public address to disappear, and checks the session's COS prefix is empty. A lost create response is recovered by UUID tag. While its outcome is ambiguous the CLI retains the journal. The CLI creates no independent data disk, EIP, NAT gateway or bucket.
- For emergency cleanup, open CVM in the journal's account and region. Match the instance ID, subnet and both `managed-by=pi-harness-winvm` and `winvm-session=<UUID>` tags before terminating that instance. Verify its recorded disk in CBS and check the bucket's `winvm/<UUID>/` prefix. Preserve pulled evidence. If the local journal was lost, reconcile these identifiers against the creation activity before removing anything.
- For a PR, record versions and identity from the normal user, both sync hashes, test and intentional failure exits, pulled result hashes, the termination timer and verified cleanup. Redact account, resource IDs and signed URLs. Record the blocker if live verification could not run.

Run offline checks with `node --test scripts/winvm.test.mjs`. The tests exercise provider contracts and transfers without a Tencent Cloud account.

Provider contracts for [CVM creation](https://cloud.tencent.com/document/api/213/15730), [scheduled termination lookup](https://cloud.tencent.com/document/api/213/103950), [hourly pricing](https://cloud.tencent.com/document/api/213/15726), [pay-as-you-go termination](https://cloud.tencent.com/document/api/213/15723) and [TAT execution](https://www.tencentcloud.com/document/product/1147/46686).
