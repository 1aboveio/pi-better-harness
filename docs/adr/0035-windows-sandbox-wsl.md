# Native-first confinement for Windows workloads

## Decision

First delivery remains blocked on the tested Windows Server configurations. MXC could not start a ProcessContainer. The same-user restricted-token and per-user AppContainer launchers failed nested Node pipes. A pre-provisioned standard account passed the pipe and cancellation controls, but the tested tokens admitted writes through existing project-external NTFS grants. The narrower token still admitted an outside write on Server 2025 and failed to start Node on Server 2022. Keep required launches on the existing pre-execution refusal path. Reopen selection when an ordinary account can launch on a PSEC-capable host, or a native launcher change passes the failed controls with stock Windows workloads.

A confined Windows command must execute as a Windows process with its native paths, argv and pipes. WSL 2 with Bubblewrap is reserved for an explicitly selected Linux workload. The previous WSL-first decision and its experiments are retained below. [Backend scope (#344)](https://github.com/1aboveio/pi-better-harness/issues/344)

Admit a command only when the selected backend can enforce the entire Harness policy before payload execution. This includes project and outside permissions, protected credentials and runtime paths, network access and process ownership. In particular, a read/write directory grant alone cannot implement Write without delete. Refuse unsupported combinations. A refusal, command failure, cancellation or uncertain submission must never trigger a retry on a different backend or outside confinement.

Keep policy compilation in sandbox-core and preserve the existing Main, Direct, Managed and Background owners. A qualifying adapter must stream stdio, propagate the exit code and bind the process tree to its immediate owner. Foreground detach may leave a Background task running under its own supervisor. Supervisor death must release its tree. [Installed-product qualification (#1020)](https://github.com/1aboveio/pi-better-harness/issues/1020)

## Ordinary-user MXC results

On 2026-12-04, the disposable local account `PiNativeTest` ran the V1 SDK probes and explicitly requested a `processcontainer` launch on both GitHub-hosted Server images. The fixture checked that the account lacked the Administrators group. Both runs used x64 Node 24.21.0 and `@microsoft/mxc-sdk@1.1.0`. The packaged x64 `mxc_ffi.dll` SHA-256 was `88909c26c793c7785bed67583202cd5f5d473bc1eb90b7a022f02a63201caf54`. [Probe source and workflow at 11120b5b](https://github.com/1aboveio/pi-better-harness/tree/11120b5b/scripts/windows-native-probe)

| Windows Server Datacenter x64 | Methods reported by discovery | Request probe and launch |
| --- | --- | --- |
| 2022, 20348.5870 | hyperlight | PSEC absent, no tier, filesystem deny capability false. Launch refused before the payload marker. |
| 2025, 26100.33828 | hyperlight, wslc | PSEC absent, no tier, filesystem deny capability false. Launch refused before the payload marker. |

Both SDK launches returned `MxcError backend_unavailable: Windows ProcessContainer is unavailable: PSEC is not enabled`. Neither reached stdio, filesystem, network or cleanup qualification. A prior attempt with Node 24.14.1 reached an SDK stdio version check before native launch. Use the run with the supported runtime for the backend decision. [Native launch logs](https://github.com/1aboveio/pi-better-harness/actions/runs/47343277263) · [Earlier runtime check](https://github.com/1aboveio/pi-better-harness/actions/runs/47342752799)

An existing Tencent Hong Kong SA5.LARGE8 running Server 2022 Datacenter x64 build 20348.5499 also refused the native launch. The ordinary `PiWinTest` account ran the same probe through winvm from a private temporary directory, using Node 24.21.0 and the same SDK DLL hash. Discovery returned no available methods, the request probe reported no PSEC API or deny-path support, and spawn returned `backend_unavailable` before the payload marker. The fixture exited 22 and removed the temporary directory. The active release session retained its VM and expiry. [Tencent probe output](evidence/0035-tencent-mxc.txt)

Separately, the registered Main, Subagents and Background tools passed the installed-product refusal baseline on GitHub Server 2025 (build 26100) as ordinary user `Pi Product Test` with Harness 0.67.2, Pi 1.7.0 and x64 Node 24.21.0. Required launches produced no payload effects or launch receipts. Explicitly unconfined controls produced foreground markers, a background log and a completed worker result. The run records all four candidate package hashes. [Installed-product run](https://github.com/1aboveio/pi-better-harness/actions/runs/47362023622)

## Legacy native runner

Codex's elevated command runner opens its two named IPC channels under a provisioned sandbox identity, then derives a restricted token and supplies the child with pipe handles. That arrangement covers transport between the owner and its immediate child. A Node workload which spawns a subprocess with piped stdio must also be able to create and open its own pipes. Codex uses a write-restricted token and separate sandbox-account provisioning and network controls for its elevated path. Importing the transport alone supplies none of those permissions. [Command runner](https://github.com/openai/codex/blob/0192da5b9ba0973d6582a93de1a396e46d449cc4/codex-rs/windows-sandbox-rs/src/bin/command_runner/win.rs) · [Token creation](https://github.com/openai/codex/blob/0192da5b9ba0973d6582a93de1a396e46d449cc4/codex-rs/windows-sandbox-rs/src/token.rs) · [Earlier Harness controls](0034-windows-sandbox-native-spike.md)

The same ordinary user exercised the archived Harness launcher on both builds. Each variant used the same workspace grant, synthetic credential deny entry and kill-on-close Job Object. The host control first confirmed Node could spawn a piped child, read the marker, delete the test file and connect to the listener. [Reproducible fixture at c1ee28d5](https://github.com/1aboveio/pi-better-harness/tree/c1ee28d5/scripts/windows-native-probe)

| Ordinary-user token | Workspace write | Credential read / forbidden delete | Nested Node pipes | Host loopback |
| --- | --- | --- | --- | --- |
| Full restricted token | Allowed | Both denied with `EPERM` | `EPERM` | Connected |
| Write-restricted token | Allowed | Both allowed | `EPERM` | Connected |
| Full token with a fresh SID granted access to objects it creates | Allowed | Both denied with `EPERM` | `EPERM` | Connected |

All six launches returned the 256 KiB binary input unchanged through inherited pipes, consumed EOF, wrote diagnostics to stderr and exited 37. In a separate run for each variant, the observer saw a live task and grandchild before killing the launcher and found both gone one second later. The Job Object therefore provides a useful ownership mechanism. These tokens cannot enforce Network Off. The installed Main, Direct, Managed and Background enforcement matrix still needs a viable backend. [Server 2022 and 2025 results](https://github.com/1aboveio/pi-better-harness/actions/runs/47346149961)

## What Codex delegates to Windows

The following observations refer to Codex commit `0192da5b`. Its elevated backend separates privileged provisioning, ordinary-user submission and process ownership.

| Stage | Codex design | Consequence for Harness |
| --- | --- | --- |
| Admission and setup | The elevated policy validator rejects requests without effective read access to the volume root. Provisioning manages dedicated online and offline accounts, path ACLs and filters for the offline identity. | Check the requested read policy before launch. A write-restricted token alone cannot implement Outside Off or Network Off. [Policy validation](https://github.com/openai/codex/blob/0192da5b9ba0973d6582a93de1a396e46d449cc4/codex-rs/windows-sandbox-rs/src/resolved_permissions.rs#L105), [provisioning](https://github.com/openai/codex/blob/0192da5b9ba0973d6582a93de1a396e46d449cc4/codex-rs/windows-sandbox-rs/src/setup_provisioning.rs), [WFP setup](https://github.com/openai/codex/blob/0192da5b9ba0973d6582a93de1a396e46d449cc4/codex-rs/windows-sandbox-rs/src/wfp_setup.rs#L115) |
| Submission | The client creates two named pipes with ACLs scoped to the sandbox account. It starts the runner with `CreateProcessWithLogonW` and checks the connecting client PID against the process it launched. | A shared sandbox account does not identify one task. Bind any command and receipt to the expected runner before sending a payload. [Client](https://github.com/openai/codex/blob/0192da5b9ba0973d6582a93de1a396e46d449cc4/codex-rs/windows-sandbox-rs/src/elevated/runner_client.rs#L351), [pipe authentication](https://github.com/openai/codex/blob/0192da5b9ba0973d6582a93de1a396e46d449cc4/codex-rs/windows-sandbox-rs/src/elevated/runner_pipe.rs#L108) |
| Workload token | The elevated runner includes the dedicated account SID, capability SIDs, logon SID and Everyone in the restricting list. New objects get a default DACL granting the creating logon access and limiting implicit owner rights. | A right already granted to the sandbox identity or Everyone can participate in the second Windows access check. Check external grants with real files as well as checking synthetic credential denies. [Token construction](https://github.com/openai/codex/blob/0192da5b9ba0973d6582a93de1a396e46d449cc4/codex-rs/windows-sandbox-rs/src/token.rs#L443) |
| Output and lifetime | The runner sends a ready frame after spawning. It transports stdin, output, termination and final status separately. Loss of the control channel triggers job termination. One normal-exit path deliberately preserves descendants. | Map receipt, cancellation and owner death to the existing execution owners. Decide descendant lifetime from the Harness contract for foreground, Managed and Background work. [Command runner](https://github.com/openai/codex/blob/0192da5b9ba0973d6582a93de1a396e46d449cc4/codex-rs/windows-sandbox-rs/src/bin/command_runner/win.rs#L442) |

### Pre-provisioned account on Tencent

The operator authorized one disposable standard-account experiment on the existing Server 2022 VM (20348.5499). The ordinary `PiWinTest` client attempted a direct secondary logon. Stock Node 22.23.5 exited with `0xC0000142` before its readiness marker, both with and without profile loading. This identifies a headless launch failure; its underlying cause is unresolved. A separate measurement used pre-registered, limited Task Scheduler actions and a batch-logon right scoped to the test SID. These fixed actions allowed the ordinary caller to start and cancel the test. The fixture used the archived Harness launcher with a Codex-style restricting list. It did not exercise Codex's authenticated IPC, private desktop, exact default DACL or WFP filters. [Fixture at a9fc3922](https://github.com/1aboveio/pi-better-harness/tree/a9fc3922/scripts/windows-native-probe/account)

| Scheduled ordinary-user test | Dedicated account | Dedicated account with write-restricted token |
| --- | --- | --- |
| Nested stock Node and outer launcher pipes | Both 256 KiB binary comparisons, stderr, EOF and exit 37 passed | Same |
| Work directory granted read/write without delete | Wrote allowed file. Credential read, deletion and rename of pre-existing files returned `EPERM`. | Same |
| Outside sibling with pre-existing `BUILTIN\Users: Modify` | Read and wrote the marker | Read succeeded, write returned `EPERM`; original contents remained |
| Outside sibling with pre-existing `Everyone: Modify` | Wrote the marker | Wrote the marker; the ordinary observer read back the changed contents |
| Ordinary caller stopped the scheduled runner | Not measured | Both task and grandchild were live beforehand and gone after cancellation |

This candidate fails Outside Read on an ordinary NTFS grant. Keep it out of production selection. It also lacks qualification for owner death through registered tools, newly created files, network policy and concurrent policies. The operator verified removal of the test accounts, scheduled tasks, credentials, fixture directories and owned processes. Two deleted accounts' profile directories remained loaded by Windows when checked. The release session retains ownership of the shared VM and its teardown. [Observed outcomes and cleanup](evidence/0035-tencent-account.txt)

### Removing Everyone from the restricting list

A paired run on the same Tencent VM used one newly provisioned standard account, the same workspace ACLs, stock Node 22.23.5 and the same fixed scheduled-task launch. With Everyone included, nested and outer pipes passed. The ordinary observer confirmed that the workload overwrote, deleted and renamed files in a project-external directory granting Everyone Modify. With only Everyone removed from the restricting list, process creation returned a PID but the process exited with `0xC0000142` before reporting any payload results. The outer pipe returned zero matching payloads and no protected-file check ran. Treat unchanged markers in that row as an unexecuted control. The available event logs did not identify a failing DLL or permission for that launch. [Paired fixture](https://github.com/1aboveio/pi-better-harness/tree/b6dc2a7b/scripts/windows-native-probe/account) · [Observed outcomes](evidence/0035-tencent-restricting-sids.txt)

Neither restricting list qualifies. A change to the launcher must pass startup and outside-file enforcement in the same configuration before network qualification or adapter integration. On the shared release VM the operator rechecked all three deleted account identities. No test account, task, process or fixture tree remained. Windows still held all three profile directories open.

### Does a private desktop fix the restricted launch?

The dedicated account repeated the comparison on hosted Server 2022 (20348.5870) and 2025 (26100.33828) with stock Node 22.23.5. A private desktop in the account's existing window station granted access to the account and the fixture's restricting SID. A separate variant requested `CREATE_NO_WINDOW` on the default launch path. Neither change modified any filesystem grant. [Fixture and native controls](https://github.com/1aboveio/pi-better-harness/tree/8012b63a/scripts/windows-native-probe/account) · [Both Server logs](https://github.com/1aboveio/pi-better-harness/actions/runs/47381298421)

| Restricting list and startup | Server 2022 | Server 2025 |
| --- | --- | --- |
| Includes Everyone, default or private desktop | Outer and nested Node pipes passed. The observer confirmed outside overwrite, delete and rename under Everyone Modify. | Same |
| Omits Everyone, default desktop, private desktop or no console | Node exited with `0xC0000142`. No workload result. | No workload result before the 15 s deadline. |
| Same three variants without Everyone, native controls | `cmd.exe` returned 29. Both minimal console images wrote the expected marker and returned 29, including the one importing USER32 and calling `GetProcessWindowStation`. | Same |

The private desktop was created successfully. These controls narrow the failure beyond basic console process creation and USER32 initialization. They do not qualify Node or file policy. With Everyone included, the ordinary caller also cancelled a live task and grandchild on both builds and verified both had exited. The disposable runners still reported the deleted account profile loaded at cleanup.

A follow-up read the 11 DLL names from the tested Node executable's import table. For each name a fresh minimal process called `LoadLibraryExW` against System32. All 11 loaded with Everyone included. With Everyone omitted, Server 2022 returned Win32 1114 on `ADVAPI32.dll` alone. Node exited before its JavaScript entry marker. This identifies a reproducible DLL initialization failure on this build. The underlying object or access right remains unknown. On Server 2025 every individual load succeeded and Node printed its JavaScript entry marker before the timeout. [Import controls and markers on both builds](https://github.com/1aboveio/pi-better-harness/actions/runs/47382510734)

Running the file controls first exposed a second policy failure. On Server 2025 the token without Everyone denied writes to siblings granting Modify to Users or Everyone, but overwrote an outside file granting Modify directly to the dedicated account. The ordinary observer read back the changed marker. A child inheriting stdio exited 31. The outer deadline expired during the subsequent piped spawn. Adding the Windows Restricted Code SID (`S-1-5-12`) to the restricting list restored nested pipes, binary echo, EOF and exit 37 on Server 2025. The outside file granted to the account was still overwritten. On Server 2022 the same addition left Node's startup failure unchanged. [Filesystem, inherited-handle and pipe controls](https://github.com/1aboveio/pi-better-harness/actions/runs/47383738276)

The final comparison removed the account SID from the restricting list, retaining the workspace rule SID, logon SID and Restricted Code. Both compared tokens used the same workspace ACL. On Server 2025 the narrower token wrote the workspace and denied the account-granted outside write. A second outside directory granted Modify to both Users and Restricted Code. The ordinary observer confirmed the marker there changed. The inherited child exited 31, but the nested piped spawn returned `EPERM` even though the outer 256 KiB echoed correctly. On Server 2022 the narrower token still exited with `0xC0000142` before the script started. These results rule out shipping this token recipe for Outside Read. Network qualification and a production adapter require a backend that passes these controls. [Fixture](https://github.com/1aboveio/pi-better-harness/tree/fdb42146/scripts/windows-native-probe/account) · [Final paired run](https://github.com/1aboveio/pi-better-harness/actions/runs/47385337359)

## Per-user Win32 AppContainer

On both Server builds the ordinary user created and deleted a per-user AppContainer profile. The fixture launched stock x64 Node 24.21.0 with no network capabilities, a handle list for stdio and a kill-on-close Job Object. Only the disposable workspace received a package-specific modify grant and a low integrity label. Native file entry initially failed because Node's main-file resolution called `lstat` on the volume root. A second run loaded the same read-granted script through Node's eval entry point to isolate the kernel controls. [Normal script launch](https://github.com/1aboveio/pi-better-harness/actions/runs/47355991933) · [Win32 launch API](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer)

| Control | Ordinary account | AppContainer on both images |
| --- | --- | --- |
| 256 KiB binary stdin, EOF, stderr and exit status | Bytes matched, stderr `EOF`, exit 37 | Same result |
| Workspace write and protected sibling marker | Wrote workspace, read and overwrote marker | Wrote workspace. Both marker operations returned `EPERM` and the host verified the original content. |
| Host loopback listener | Connected | `ETIMEDOUT`. External egress and ingress remain unqualified. |
| Nested Node with piped stdio | Child echoed bytes | The outer fixture hit its 12 s deadline. |
| Owner death with an inherited-stdio child | Observed from outside the job | Both task and grandchild were live before termination and gone one second later. |

A separate Win32 program checked its token with `TokenIsAppContainer` and attempted a single pipe pair at each name. The ordinary account succeeded with both names. In AppContainer the libuv-style name returned Win32 error 5 (access denied) and the `LOCAL` name succeeded. The pinned Node build generates names under the former namespace and retries access-denied errors during server creation. Changing the launcher's own pipe name would leave that nested workload behavior intact. Installed-product enforcement, protected paths inside writable directories and the full network policy remain unqualified. [Paired Server results](https://github.com/1aboveio/pi-better-harness/actions/runs/47357619623) · [Node 24.21.0 libuv implementation](https://github.com/nodejs/node/blob/v24.21.0/deps/uv/src/win/pipe.c#L109)

## Earlier WSL experiments

| Environment or test | Observed outcome |
| --- | --- |
| Tencent CVM, Hong Kong zone 2, SA5.LARGE8, Windows Server 2022 Datacenter x64 build 20348 | The ordinary user had no usable WSL 2 distro. Required foreground and managed launches refused without running the payload. Explicit unconfined controls completed. [Installed product evidence and teardown](https://github.com/1aboveio/pi-better-harness/pull/1023) |
| GitHub-hosted Windows Server 2025 Datacenter x64 build 26100 | Ordinary Windows user `PiWslTest`, Debian WSL 2, Linux user `harness` (UID 1000), Node 24.14.1 and Bubblewrap 0.12.0. PID and network namespaces differed from the outer distro. [Runner log](https://github.com/1aboveio/pi-better-harness/actions/runs/47283714864) |
| Windows Node → WSL → Linux Node → Bubblewrap | A 20 MiB binary input made the round trip unchanged through both a pipe and an inherited log handle. EOF and exit code 37 reached Windows. The observer saw the launcher, task and grandchild before termination. None remained after terminating the relay tree or the Windows owner in the attached-child fixture. [Transport and lifetime run](https://github.com/1aboveio/pi-better-harness/actions/runs/47287827218) |
| Synthetic profile, workspace with spaces, NTFS junction, seccomp | The workspace control remained readable while the synthetic profile marker was hidden at its original path. The alternate-case filename existed. The Linux resolver did not return the Windows junction target. The interop directory was empty and socket allocation returned EPERM for AF_VSOCK. [Mount run](https://github.com/1aboveio/pi-better-harness/actions/runs/47289342965) |
| Detached Windows child, as used by foreground command execution | Two seconds after terminating the Windows owner, the Linux launcher, task and grandchild were all still present. The fixture stopped them and verified cleanup. Both attached controls passed on the same runner. [Detached launch run](https://github.com/1aboveio/pi-better-harness/actions/runs/47289843744) |
