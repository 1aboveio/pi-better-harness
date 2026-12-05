# Confined Windows tools run in WSL 2 with Bubblewrap

## Status

Selected for [#344](https://github.com/1aboveio/pi-better-harness/issues/344). The product currently refuses required confinement on Windows. [#1020](https://github.com/1aboveio/pi-better-harness/issues/1020) tracks qualification through the installed product. The [native restricted-token spike](0034-windows-sandbox-native-spike.md) is historical.

## Boundary and launch

Pi, including the trusted subagent child, runs on Windows. Each guarded file operation, shell command, direct application and Background task enters the same Linux boundary. A Windows process invokes the system `wsl.exe --distribution <distro> --cd <cwd> --exec <node> <launcher> <request>`. WSL runs the trusted launcher directly. The launcher compiles the existing Linux policy against the Linux filesystem, adds the WSL restrictions below and launches Bubblewrap. The file worker uses Linux Node, shell commands use the distro's Bash and direct applications retain literal argv and the shell policy.

Pin the selected WSL 2 distribution and ordinary Linux identity for the launch. Default to the user's default distribution, with a distribution override in sandbox settings. Before admitting work, check the distro version, non-root identity, trusted Node (22.18+), root-owned Bubblewrap and usable namespaces. The trusted launcher, request and policy must be outside task write grants. Keep Windows environment values and loader options out of the launcher. Set the Linux task environment after confinement. Preserve pipes, binary data, exit status, cancellation and process ownership.

## Permissions and paths

- Apply [the Linux Bubblewrap contract](0008-write-without-delete.md) to the WSL home. **Project files = Write must refuse before payload execution.** Offer Read or Write & delete in the diagnostic. Outside project = Write uses the Linux broad-write profile. Unsupported combinations fail closed on every tool path.
- Hide Windows profiles except for the granted workspace. A writable grant in WSL must never grant write access to the rest of a Windows volume. Use WSL-native private scratch and mask sources. Protect the Linux credential list, harness state, run controls and installed code.
- Translate drive paths using the selected distro's actual automount root. Accept WSL UNC paths only for that distro. Refuse unsupported shares, device paths, and ambiguous filesystem identities. Check protected paths at the kernel boundary as well as in the tool adapter.
- Prefer a WSL-native Git clone for a confined subagent. The Windows Pi child can address that checkout via the distro's UNC share. For an in-place Windows checkout, admit a grant only when the launcher can enforce all of its masks and protections across case aliases and reparse points. A read-only bind still requires proof of any read restrictions. Do not infer a junction target from Linux path spelling alone.
- Network Off uses a private network namespace. Each launch must also prevent Windows process interop independently of the network switch. Mask WSL control and shared mounts, clear interop environment variables and filter host socket access with seccomp. Refuse configurations where the Windows host or another distribution remains reachable outside the grant. A dedicated distribution with interop disabled is the fallback if per-launch isolation cannot be established.
- Windows has no recovery snapshot. Use the existing explicit unconfined policy when selected. Required confinement must never retry an unwrapped command.

## Windows Server evidence

| Environment or test | Observed outcome |
| --- | --- |
| Tencent CVM, Hong Kong zone 2, SA5.LARGE8, Windows Server 2022 Datacenter x64 build 20348 | The ordinary user had no usable WSL 2 distro. Required foreground and managed launches refused without running the payload. Explicit unconfined controls completed. [Installed product evidence and teardown](https://github.com/1aboveio/pi-better-harness/pull/1023) |
| GitHub-hosted Windows Server 2025 Datacenter x64 build 26100 | Ordinary Windows user `PiWslTest`, Debian WSL 2, Linux user `harness` (UID 1000), Node 24.14.1 and Bubblewrap 0.12.0. PID and network namespaces differed from the outer distro. [Runner log](https://github.com/1aboveio/pi-better-harness/actions/runs/47283714864) |
| Windows Node → WSL → Linux Node → Bubblewrap | A 20 MiB binary input made the round trip unchanged through both a pipe and an inherited log handle. EOF and exit code 37 reached Windows. The observer saw the launcher, task and grandchild before termination. None remained after terminating the relay tree or the Windows owner in the attached-child fixture. [Transport and lifetime run](https://github.com/1aboveio/pi-better-harness/actions/runs/47287827218) |
| Synthetic profile, workspace with spaces, NTFS junction, seccomp | The workspace control remained readable while the synthetic profile marker was hidden at its original path. The alternate-case filename existed. The Linux resolver did not return the Windows junction target. The interop directory was empty and socket allocation returned EPERM for AF_VSOCK. [Mount run](https://github.com/1aboveio/pi-better-harness/actions/runs/47289342965) |
| Detached Windows child, as used by foreground command execution | Two seconds after terminating the Windows owner, the Linux launcher, task and grandchild were all still present. The fixture stopped them and verified cleanup. Both attached controls passed on the same runner. Bind the WSL relay lifetime to its immediate task owner. A durable Background supervisor may outlive the session, but its payload must exit when its owner dies. [Detached launch run](https://github.com/1aboveio/pi-better-harness/actions/runs/47289843744) |

These probes exercise the proposed transport and selected kernel rules. Product qualification must use the Windows-installed registered foreground tools, managed subagents and Background tasks on a supported Windows Server. Verify allowed work, denied operations with unchanged synthetic data, host interop restrictions and process-tree cleanup through the actual launch adapters. Keep required sandboxing unavailable until the relevant checks pass. Windows desktop qualification is outside [#1020](https://github.com/1aboveio/pi-better-harness/issues/1020).
