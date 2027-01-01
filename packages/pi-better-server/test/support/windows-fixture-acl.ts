import { execFileSync } from "node:child_process";

// Use an unmapped SID so a test grant never gives other local users write access.
export function acl(path: string, rights?: string, inherit = false) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $item = if ([IO.Directory]::Exists($env:ACL_FIXTURE)) { [IO.DirectoryInfo]::new($env:ACL_FIXTURE) } else { [IO.FileInfo]::new($env:ACL_FIXTURE) }
    $acl = $item.GetAccessControl()
    if ($env:ACL_RIGHTS) {
      $sid = [Security.Principal.SecurityIdentifier]::new('S-1-5-21-111111111-222222222-333333333-5555')
      $acl.PurgeAccessRules($sid)
      if ($env:ACL_RIGHTS -ne 'remove') {
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid,$env:ACL_RIGHTS,$env:ACL_INHERIT,'None','Allow')
        $acl.AddAccessRule($rule)
      }
      $item.SetAccessControl($acl)
    }
    $acl.Sddl
  `;
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", env: { ...process.env, ACL_FIXTURE: path, ACL_RIGHTS: rights ?? "",
      ACL_INHERIT: inherit ? "ObjectInherit,ContainerInherit" : "None" },
  });
}