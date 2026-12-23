import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/** Check only this entry. A parent directory may have a separate privacy contract. */
export function assertPrivateMode(path: string, mode: 0o400 | 0o600 | 0o700): void {
  const entry = lstatSync(path);
  assert.ok(entry.isFile() || entry.isDirectory(), 'expected a regular file or directory');
  if (process.platform !== 'win32') {
    assert.equal(entry.mode & 0o777, mode);
    return;
  }

  // Node exposes the read-only flag on Windows but synthesizes group/other
  // mode bits. Check the actual ACL, including inherited rules, by SID.
  assert.equal(entry.mode & 0o600, mode & 0o600);
  const powershell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $allowed = @($user, 'S-1-5-18', 'S-1-5-32-544') # user, SYSTEM, Administrators
    $acl = Get-Acl -LiteralPath $env:LINGXI_TEST_PRIVATE_ENTRY
    $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    $found = $false
    foreach ($rule in $rules) {
      if ($rule.AccessControlType -ne 'Allow') { continue }
      if ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
      if ($rule.IdentityReference.Value -notin $allowed) { throw 'Unexpected access to private entry' }
      $found = $true
    }
    if (-not $found) { throw 'Missing private access rules' }
  `], { env: { ...process.env, LINGXI_TEST_PRIVATE_ENTRY: path }, windowsHide: true, timeout: 15_000 });
}
