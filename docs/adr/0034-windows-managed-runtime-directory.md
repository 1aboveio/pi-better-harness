# Private managed runtime directories on Windows

The canonical Pi agent directory identifies a session and its service in the hello handshake. Subagents and Background Tasks share its version-1 registration. Keep the registration, admission records, coordinator and SQLite sidecars with that identity. Keep the server socket name, owner records and server database at the registered transport directory. The default executable cache remains in the agent directory. Windows clients can select a separate cache with `PI_SERVER_INSTALL_ROOT`.

## Directory authority

The threat is another ordinary local principal reading a bearer credential, modifying trusted content, or substituting a directory. The current user, local administrators and SYSTEM control the machine or the process. Windows Modules Installer is also an expected owner of system ancestors. The installed Pi client, its selected extensions, the operator's configuration and the original provenance of previously installed code must already be trusted.

Walk from a local fixed NTFS volume, opening each component relative to its checked parent handle. Inspect the owner, DACL and reparse attributes on the handle. Create missing directories with a protected, inheritable DACL in the same open. Reject redirection, unknown ACE formats and null DACLs. The private directory and its existing contents allow only trusted principals, including inheritable permissions. Inspect the selected release on cold cache reuse alongside the existing archive, executable and closure integrity checks.

An ancestor may grant permission to read or create siblings. Each selected child must still have a trusted owner. Refuse rights that can delete a child, delete the directory, change its owner or change its DACL. Evaluate inherit-only entries at the child where they take effect. Recheck ancestor reparse attributes after opening the child. An NTFS directory containing a protected child cannot become a reparse point while that child exists. [NTFS reparse restrictions](https://learn.microsoft.com/en-us/windows/win32/fileio/reparse-points)

Check the agent and server trees, the temporary worker registries, workspace directory and any durable subagent directory override on cold daemon startup. The check can read one security descriptor per existing object. A live managed status query checks the registration and endpoint and uses the existing authenticated named pipe. It does not traverse the release or task history.

## Installation and recovery

By default code lives in `<agentDir>/managed-runtime`. Node can search its ancestors for package metadata or dependencies. Code staging therefore retains the write restriction from the profile through the cache. For an external cache the restriction applies all the way from the fixed NTFS volume root. Even rights to add siblings are refused on those code ancestors. A redirected LocalAppData path can be selected only when it meets these checks. The operating system's namespace above a normal user profile retains its existing trust assumption.

Set `PI_SERVER_INSTALL_ROOT` to an absolute, dedicated cache location on every client for this user. Retain the same agent directory and registered transport. Drain running work before switching cache locations, install fresh from the pinned package, and keep the old cache for rollback. Existing clients reconnect to a live matching owner. Changing the cache location neither creates another registration nor transfers secrets. `PI_SERVER_DIR` selects transport before the first registration.

For an existing identity, upgrading in place retains results and owner fencing. The first writer publishes the registration atomically. Cache installs serialize per build. A change of agent directory creates a different identity. Changing the environment of a live session is not an in-place migration. To roll back an opt-in installation, drain its work, stop its clients and service, and restore the original package and environment. Retain the original registration and results. Never seed a new root with owner records, activation permits or admission credentials from an unverifiable directory.

To diagnose a refusal, inspect the path in the error with `Get-Acl -LiteralPath $path | Format-List Owner,Sddl`. The hexadecimal mask is the Allow ACE's Windows access mask. Ask IT for a private local NTFS location when the reported grant can replace a checked child or exposes runtime contents. A fresh directory requires fresh installation from the pinned packages. UNC paths, redirected drives and reparse chains fail verification.
