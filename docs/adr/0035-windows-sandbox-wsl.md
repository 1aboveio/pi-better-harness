# Native-first confinement for Windows workloads

## Decision

First delivery is blocked on the two tested Windows Server images. MXC could not start a ProcessContainer. The restricted-token and per-user AppContainer launchers both failed nested Node pipes. Keep required launches on the existing pre-execution refusal path. Reopen backend selection when an ordinary account can launch on a PSEC-capable host, or a native launcher change passes the failed controls with stock Windows workloads. A separately provisioned account would require a product decision about administrator setup.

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
