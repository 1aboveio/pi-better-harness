# Disposable VM fixture only. All elevated instructions and fixture sources come from the operator checkout.
$ErrorActionPreference = 'Stop'
$tag = [guid]::NewGuid().ToString('N').Substring(0,8)
$name = 'Pi344' + $tag
$root = Join-Path $env:ProgramFiles ('PiAccount344-' + $tag)
$owner = (Get-LocalUser PiWinTest).SID.Value
function Acl($p, [string[]]$options) {
    & icacls.exe $p @options | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "ACL setup failed for $p" }
}
function Grant($p, $sid, $rights) { Acl $p @('/grant',("*{0}:{1}" -f $sid,$rights)) }
New-Item -ItemType Directory $root | Out-Null
try {
    Acl $root @('/inheritance:r','/grant:r','*S-1-5-18:(OI)(CI)F','*S-1-5-32-544:(OI)(CI)F')
    $pw = ([guid]::NewGuid().ToString('N')) + 'B7!'
    $account = New-LocalUser -Name $name -Password (ConvertTo-SecureString $pw -AsPlainText -Force)
    $sid = $account.SID.Value
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class ProbeBatchLogon {
    [StructLayout(LayoutKind.Sequential)] struct Attributes {
        public int length; public IntPtr root, name; public int flags; public IntPtr sd, qos;
    }
    [StructLayout(LayoutKind.Sequential)] struct Name { public ushort length, max; public IntPtr text; }
    [DllImport("advapi32")] static extern uint LsaOpenPolicy(IntPtr system, ref Attributes attr, uint access, out IntPtr policy);
    [DllImport("advapi32")] static extern uint LsaAddAccountRights(IntPtr policy, byte[] sid, ref Name name, uint count);
    [DllImport("advapi32")] static extern uint LsaRemoveAccountRights(IntPtr policy, byte[] sid, byte all, ref Name name, uint count);
    [DllImport("advapi32")] static extern uint LsaClose(IntPtr policy);
    [DllImport("advapi32")] static extern int LsaNtStatusToWinError(uint status);
    static void Check(uint status) { if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status)); }
    public static void Set(string value, bool grant) {
        var sid = new SecurityIdentifier(value);
        var bytes = new byte[sid.BinaryLength]; sid.GetBinaryForm(bytes, 0);
        var attr = new Attributes(); attr.length = Marshal.SizeOf(attr);
        IntPtr h; Check(LsaOpenPolicy(IntPtr.Zero, ref attr, 0x810, out h));
        const string right = "SeBatchLogonRight";
        var n = new Name {length=(ushort)(right.Length*2), max=(ushort)(right.Length*2+2), text=Marshal.StringToHGlobalUni(right)};
        try { Check(grant ? LsaAddAccountRights(h,bytes,ref n,1) : LsaRemoveAccountRights(h,bytes,0,ref n,1)); }
        finally { Marshal.FreeHGlobal(n.text); LsaClose(h); }
    }
}
'@
    [ProbeBatchLogon]::Set($sid,$true)
    $batchGranted = $true
    $users = Get-LocalGroup -SID 'S-1-5-32-545'
    if (!(Get-LocalGroupMember $users | Where-Object SID -eq $account.SID)) { Add-LocalGroupMember $users $account }
    Grant $root $owner '(RX)'
    Grant $root $sid '(RX)'
    foreach ($dir in @('work','private','owner','runtime','run','outside','shared','account-shared','rc-shared')) {
        New-Item -ItemType Directory "$root\$dir" | Out-Null
        Grant "$root\$dir" $owner '(OI)(CI)F'
    }
    Grant "$root\runtime" $sid '(OI)(CI)RX'
    Grant "$root\run" $sid '(OI)(CI)M'
    Grant "$root\work" $sid '(OI)(CI)(RX,W)'
    $ruleSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-21-19-23-29-31')
    $workAcl = [IO.Directory]::GetAccessControl("$root\work")
    $workAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $ruleSid, [Security.AccessControl.FileSystemRights]'ReadAndExecute,Write',
        [Security.AccessControl.InheritanceFlags]'ObjectInherit,ContainerInherit',
        [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
    [IO.Directory]::SetAccessControl("$root\work",$workAcl)
    $applied = [IO.Directory]::GetAccessControl("$root\work").GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])
    if (!($applied | Where-Object { $_.IdentityReference.Value -eq $ruleSid.Value })) { throw 'Missing workspace SID grant' }
    # Represent a sibling tree with a pre-existing ordinary Users grant.
    Grant "$root\outside" 'S-1-5-32-545' '(OI)(CI)M'
    Grant "$root\shared" 'S-1-1-0' '(OI)(CI)M'
    Grant "$root\account-shared" $sid '(OI)(CI)M'
    Grant "$root\rc-shared" 'S-1-5-32-545' '(OI)(CI)M'
    Grant "$root\rc-shared" 'S-1-5-12' '(OI)(CI)M'
    [IO.File]::WriteAllText("$root\private\marker",'private')
    # FIXTURE_SOURCES
    $taskNames = @()
    $scheduler = New-Object -ComObject Schedule.Service
    $scheduler.Connect()
    $folder = $scheduler.GetFolder('\')
    foreach ($mode in @('plain','restricted','without-world','restricted-code','scoped-code','world-desktop','private-desktop','no-console','tree')) {
        $taskName = "$name-$mode"
        $action = New-ScheduledTaskAction -Execute "$root\runtime\node.exe" -Argument ('"{0}\runtime\entry.cjs" "{0}" {1}' -f $root,$mode) -WorkingDirectory $root
        $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 90)
        Register-ScheduledTask -TaskName $taskName -User "$env:COMPUTERNAME\$name" -Password $pw -RunLevel Limited -Action $action -Settings $settings | Out-Null
        $taskNames += $taskName
        $folder.GetTask($taskName).SetSecurityDescriptor("D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;$owner)",0)
    }
    $pw = $null
    Write-Output "Pre-provisioned one standard account; Server build $([Environment]::OSVersion.Version)"
    # ORDINARY_INVOCATION
    if ($LASTEXITCODE -ne 0) { throw "Ordinary-user control exited $LASTEXITCODE" }
} finally {
    foreach ($t in $taskNames) {
        Stop-ScheduledTask -TaskName $t
        Unregister-ScheduledTask -TaskName $t -Confirm:$false
    }
    Remove-Item -LiteralPath $root -Recurse -Force
    if (Test-Path -LiteralPath $root) { throw 'Fixture root survived cleanup' }
    if ($account) {
        if ($batchGranted) { [ProbeBatchLogon]::Set($sid,$false) }
        Remove-LocalUser -SID $account.SID
        $deadline = (Get-Date).AddSeconds(30)
        do {
            $profile = Get-CimInstance Win32_UserProfile | Where-Object SID -eq $sid
            if (!$profile -or !$profile.Loaded) { break }
            Start-Sleep -Seconds 1
        } while ((Get-Date) -lt $deadline)
        if ($profile) { if ($profile.Loaded) { throw 'Test profile still loaded' }; $profile | Remove-CimInstance }
        if (Get-LocalUser -SID $account.SID -ErrorAction SilentlyContinue) { throw 'Test account survived cleanup' }
    }
    Write-Output 'Removed test account, profile (if created), credential and fixture tree'
}
