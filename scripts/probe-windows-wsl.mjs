import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";

assert.equal(process.platform + "-" + process.arch, "win32-x64");
const system = join(process.env.SystemRoot, "System32");
function run(program, args) {
  const result = spawnSync(program, args, { windowsHide: true, timeout: 30000, input: "" });
  const decode = bytes => bytes?.toString(bytes.includes(0) ? "utf16le" : "utf8").replace(/^\uFEFF/, "").trim() ?? "";
  return { exit: result.status, stdout: decode(result.stdout), stderr: decode(result.stderr),
    ...(result.error && { error: result.error.code }) };
}

const inventory = run(join(system, "WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-Command", `
  $ErrorActionPreference = 'Stop'
  $os = Get-CimInstance Win32_OperatingSystem
  $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
  [pscustomobject]@{ edition=$os.Caption; build=$os.BuildNumber; osVersion=$os.Version;
    hypervisorPresent=(Get-CimInstance Win32_ComputerSystem).HypervisorPresent;
    vmMonitorModeExtensions=$cpu.VMMonitorModeExtensions;
    slat=$cpu.SecondLevelAddressTranslationExtensions;
    virtualizationFirmwareEnabled=$cpu.VirtualizationFirmwareEnabled } | ConvertTo-Json -Compress
`]);
assert.equal(inventory.exit, 0, JSON.stringify(inventory));
console.log("Guest", userInfo().username, process.arch, inventory.stdout);
const wsl = args => run(join(system, "wsl.exe"), args);
const list = wsl(["--list", "--verbose"]);
console.log("WSL distributions", JSON.stringify(list));
const distros = list.exit === 0 ? list.stdout.split(/\r?\n/).flatMap(line => {
  const match = /^\s*\*?\s*(.+?)\s{2,}\S+\s+2\s*$/.exec(line);
  return match ? [match[1]] : [];
}) : [];

// Verify that the candidate can start the Linux runtime in new PID and network
// namespaces. Running this probe never enables a Windows feature or installs a distro.
const probe = `
set -eu
id
test "$(id -u)" != 0 || { echo "Default distro user is root"; exit 1; }
node -p 'process.platform + " " + process.version'
test "$(node -p process.platform)" = linux
bwrap --version
outer_pid=$(readlink /proc/self/ns/pid)
outer_net=$(readlink /proc/self/ns/net)
bwrap --ro-bind / / --dev /dev --proc /proc --unshare-net --unshare-pid -- /bin/sh -ec '
  test "$(readlink /proc/self/ns/pid)" != "$1"
  test "$(readlink /proc/self/ns/net)" != "$2"
  node -e "console.log(process.platform, process.version)"
' probe "$outer_pid" "$outer_net"
`;
let usable = false;
for (const distro of distros) {
  const user = process.env.WINVM_WSL_USER;
  const result = wsl(["--distribution", distro, ...(user ? ["--user", user] : []), "--exec", "/bin/sh", "-c", probe]);
  console.log("WSL 2 probe", distro, JSON.stringify(result));
  if (result.exit === 0) usable = true;
}
console.log(usable ? "Candidate WSL 2 prerequisites observed." : "WSL 2 prerequisites not demonstrated on this guest.");
if (!usable && process.argv.includes("--require-wsl2")) process.exitCode = 1;
