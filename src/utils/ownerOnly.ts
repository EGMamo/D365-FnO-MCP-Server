import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Makes a file that holds a secret readable by its owner alone.
 *
 * On POSIX that is mode 0600. On Windows a mode means nothing (Node only maps it to the read-only flag), so a file
 * keeps whatever access its folder hands down: in a repository outside the user profile that usually includes every
 * user of the machine. There the access list is set with `icacls`: explicit entries dropped, full control for the
 * current user, then inherited entries removed.
 */

/** Runs a Windows command and returns what it printed; throws when it fails. Replaced in tests. */
export type RunCommand = (file: string, args: string[]) => string;

const runCommand: RunCommand = (file, args) =>
  execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 10_000 });

/** A security identifier, as `whoami /user` prints it. */
const SID = /S-1-\d+(?:-\d+)+/;

/**
 * The current Windows user as `icacls` takes it: the SID (`*S-1-5-...`), which names the account whatever the
 * machine's language or directory, else `DOMAIN\user`.
 */
function windowsAccount(run: RunCommand, env: NodeJS.ProcessEnv): string {
  try {
    const sid = SID.exec(run('whoami', ['/user', '/fo', 'csv', '/nh']))?.[0];
    if (sid) return `*${sid}`;
  } catch {
    // No whoami: fall back to the account name.
  }
  const user = os.userInfo().username;
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${user}` : user;
}

export interface OwnerOnlyOptions {
  platform?: NodeJS.Platform;
  run?: RunCommand;
  env?: NodeJS.ProcessEnv;
}

/**
 * Restricts `file` to its owner. Returns whether that is now known to hold; it never throws, because a secret that
 * could not be locked down is a warning for the caller to give, not a reason to lose the file.
 */
export function restrictToOwner(file: string, options: OwnerOnlyOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  try {
    if (platform !== 'win32') {
      fs.chmodSync(file, 0o600);
      return true;
    }
    const run = options.run ?? runCommand;
    const account = windowsAccount(run, options.env ?? process.env);
    // A file from an earlier run, or one the user made, can carry explicit entries for other accounts, which neither
    // step below takes away. The reset leaves the inherited entries alone, so they go first.
    run('icacls', [file, '/reset']);
    // The grant comes before inheritance goes: were the grant refused afterwards, nobody could read the file.
    run('icacls', [file, '/grant:r', `${account}:F`]);
    run('icacls', [file, '/inheritance:r']);
    return true;
  } catch {
    return false;
  }
}

/** Check ownership before trusting existing bytes. Restricting an existing file cannot restore secrecy. */
export function requirePrivateFile(file: string): void {
  const parent = path.dirname(path.resolve(file));
  const folder = fs.lstatSync(parent);
  const entry = fs.lstatSync(file);
  if (!folder.isDirectory() || !entry.isFile() || entry.nlink !== 1 || entry.size > 64 * 1024) {
    throw new Error('Expected a regular private file in a trusted directory');
  }
  if (process.platform !== 'win32') {
    const uid = process.getuid?.();
    if (folder.uid !== uid || (folder.mode & 0o022) || entry.uid !== uid || (entry.mode & 0o077)) {
      throw new Error('Unsafe gateway file permissions');
    }
    return;
  }
  // Pass paths as data. Inspect both the file and grants that allow replacing its directory entries.
  const check = `
    $ErrorActionPreference = 'Stop'
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $me = $identity.User.Value
    $owners = @($me)
    # Elevated processes can create objects owned by the local Administrators group.
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { $owners += 'S-1-5-32-544' }
    $sid = [System.Security.Principal.SecurityIdentifier]
    foreach ($item in @($env:MCP_CHECK_FILE, $env:MCP_CHECK_PARENT)) {
      if ($item -eq $env:MCP_CHECK_FILE) {
        $acl = [System.IO.File]::GetAccessControl($item)
      } else {
        $acl = [System.IO.Directory]::GetAccessControl($item)
      }
      if ($acl.GetOwner($sid).Value -notin $owners) { throw 'Unexpected owner on gateway file or parent folder' }
      foreach ($rule in $acl.GetAccessRules($true,$true,$sid)) {
        if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -eq $me) { continue }
        if ($item -eq $env:MCP_CHECK_FILE) { throw 'Unexpected access grant on gateway file' }
        if (([int]$rule.PropagationFlags -band 2) -ne 0) { continue }
        if ($rule.IdentityReference.Value -in @('S-1-5-18','S-1-5-32-544')) { continue }
        if (([int]$rule.FileSystemRights -band 0xD0156) -ne 0) { throw 'Untrusted write access to gateway folder' }
      }
    }
  `;
  execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', check],
    { env: { ...process.env, MCP_CHECK_FILE: path.resolve(file), MCP_CHECK_PARENT: parent }, windowsHide: true, timeout: 10_000, stdio: ['ignore', 'ignore', 'pipe'] });
}
