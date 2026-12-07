function Initialize-FixtureVolume([string] $image) {
    $disk = Get-DiskImage -ImagePath $image | Get-Disk
    if (!$disk -or $disk.IsBoot -or $disk.IsSystem -or $disk.PartitionStyle -ne 'RAW') { throw 'Expected an empty test disk.' }
    $partition = $disk | Initialize-Disk -PartitionStyle GPT -PassThru | New-Partition -UseMaximumSize -AssignDriveLetter
    if (!$partition -or $partition.DiskNumber -ne $disk.Number) { throw 'Missing partition on the disposable test disk.' }
    $volume = $partition | Format-Volume -FileSystem NTFS -Confirm:$false
    if (!$volume.DriveLetter) { throw 'Missing isolated test volume drive letter.' }
    return "$($volume.DriveLetter):\"
}

function Read-FixtureAllowAce([string] $path, [Security.Principal.SecurityIdentifier] $sid, [int] $mask,
    [Security.AccessControl.AceFlags] $flags, [string] $label) {
    $sddl = (Get-Acl -LiteralPath $path).Sddl
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($sddl)
    $entries = @($descriptor.DiscretionaryAcl | Where-Object SecurityIdentifier -eq $sid)
    if ($entries.Count -ne 1 -or $entries[0].AceType -ne 'AccessAllowed' -or
        $entries[0].AccessMask -ne $mask -or $entries[0].AceFlags -ne $flags) {
        $observed = ($entries | ForEach-Object { '{0} mask=0x{1:x} flags=0x{2:x}' -f $_.AceType,$_.AccessMask,([int]$_.AceFlags) }) -join ', '
        throw ('{0}: expected one Allow ACE mask=0x{1:x} flags=0x{2:x}, found {3} [{4}].' -f $label,$mask,([int]$flags),$entries.Count,$observed)
    }
    Write-Host ('{0}: Allow mask=0x{1:x} flags=0x{2:x}' -f $label,$entries[0].AccessMask,([int]$entries[0].AceFlags))
    return $sddl
}
