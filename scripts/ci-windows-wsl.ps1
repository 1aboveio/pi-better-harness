param([switch] $Guest)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:PUBLIC 'PiWslProbe'
$name = 'PiWslTest'
$distro = 'HarnessDebian'
$wsl = "$env:SystemRoot\System32\wsl.exe"

function Run-Wsl {
    & $wsl @args
    if ($LASTEXITCODE -ne 0) { throw "WSL command failed with exit $LASTEXITCODE" }
}

if ($Guest) {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($id.Name -ne "$env:COMPUTERNAME\$name" -or $id.Groups.Value -contains 'S-1-5-32-544') {
        throw 'Expected the ordinary local test account.'
    }
    Write-Output "Windows user: $($id.Name) (non-administrator)"
    Run-Wsl --version
    Run-Wsl --import $distro (Join-Path $env:LOCALAPPDATA $distro) "$root\debian.wsl" --version 2
    Run-Wsl -d $distro -u root --exec apt-get -q update
    Run-Wsl -d $distro -u root --exec apt-get -qy install --no-install-recommends bubblewrap passwd python3-minimal libseccomp2
    Run-Wsl -d $distro -u root --exec tar -xzf /mnt/c/Users/Public/PiWslProbe/node.tar.gz -C /usr/local --strip-components=1 node-v24.14.1-linux-x64/bin/node
    Run-Wsl -d $distro -u root --exec /usr/sbin/useradd --create-home harness
    Run-Wsl -d $distro -u harness --exec uname -sr
    $env:WINVM_WSL_USER = 'harness'
    & "$root\node.exe" "$root\probe-windows-wsl.mjs" --require-wsl2
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & "$root\node.exe" "$root\probe-wsl-lifecycle.mjs"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $scratch = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
    New-Item -ItemType Directory -Path "$scratch\workspace with spaces" | Out-Null
    try {
        Set-Content -NoNewline -Encoding ascii -Path "$scratch\private" -Value "host control"
        New-Item -ItemType Junction -Path "$scratch\workspace-link" -Target "$scratch\workspace with spaces" | Out-Null
        $linux = (& $wsl -d $distro -u harness --exec /usr/bin/wslpath -a $scratch)
        if ($LASTEXITCODE -ne 0) { throw "wslpath failed" }
        Run-Wsl -d $distro -u harness --exec /usr/bin/python3 /mnt/c/Users/Public/PiWslProbe/probe-wsl-mounts.py $linux
    } finally {
        if (Test-Path "$scratch\workspace-link") { [IO.Directory]::Delete("$scratch\workspace-link") }
        Remove-Item $scratch -Recurse -Force
    }
    exit 0
}

function Download-Verified($url, $path, $hash) {
    curl.exe -fsSL --retry 3 $url -o $path
    if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $path).Hash -ne $hash) {
        throw "Download or SHA-256 verification failed for $path"
    }
}

New-Item -ItemType Directory -Path $root | Out-Null
# Official Debian WSL image and hash from microsoft/WSL distributions/DistributionInfo.json.
Download-Verified 'https://salsa.debian.org/debian/WSL/-/jobs/9606244/artifacts/raw/Debian_WSL_AMD64_v1.26.0.0.wsl' "$root\debian.wsl" '5ec7dc68216e75d1d4d4761474e99d8461a98d316537110314b137122a879e0f'
Download-Verified 'https://nodejs.org/dist/v24.14.1/node-v24.14.1-linux-x64.tar.gz' "$root\node.tar.gz" 'ace9fa104992ed0829642629c46ca7bd7fd6e76278cb96c958c4b387d29658ea'
Copy-Item (Get-Command node.exe).Source "$root\node.exe"
Copy-Item "$PSScriptRoot\probe-windows-wsl.mjs" $root
Copy-Item "$PSScriptRoot\probe-wsl-lifecycle.mjs" $root
Copy-Item "$PSScriptRoot\probe-wsl-mounts.py" $root
Copy-Item $PSCommandPath $root

$password = ConvertTo-SecureString (([guid]::NewGuid().ToString('N')) + 'aA1!') -AsPlainText -Force
$user = New-LocalUser -Name $name -Password $password
try {
    $users = Get-LocalGroup -SID 'S-1-5-32-545'
    if (-not (Get-LocalGroupMember $users | Where-Object SID -eq $user.SID)) {
        Add-LocalGroupMember -Group $users -Member $user
    }
    $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
    $child = Start-Process powershell.exe -Credential $credential -LoadUserProfile -WorkingDirectory $root -Wait -PassThru `
        -ArgumentList '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ci-windows-wsl.ps1 -Guest' `
        -RedirectStandardOutput "$root\output.log" -RedirectStandardError "$root\errors.log"
    Get-Content "$root\output.log"
    Get-Content "$root\errors.log"
    if ($child.ExitCode -ne 0) { throw "Ordinary-user WSL 2 probe exited $($child.ExitCode)." }
} finally {
    Remove-LocalUser -SID $user.SID
}
