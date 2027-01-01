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

// Only fixed, non-secret validation messages may be included in connection diagnostics.
export class PrivateFileError extends Error {}

// macOS ACLs can grant rights independently of mode bits. Reject inherited grants
// on the directory before creating a staging file, and inspect the file before use.
function checkMacAcl(entry: string): void {
  if (process.platform !== 'darwin') return;
  const output = execFileSync('/bin/ls', ['-ldebn', entry], {
    encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [summary, ...rules] = output.trimEnd().split('\n');
  if (!/^[d-][rwxstST-]{9}[+@]?\s/.test(summary) || (summary[10] === '+' && !rules.length)
      || rules.some(rule => !/^\s*\d+:\s+.+\sdeny\s+\S/.test(rule) || /\ballow\b/.test(rule))) {
    throw new PrivateFileError('Cannot verify a private gateway ACL');
  }
}

// Verify each ancestor before descending. A sticky temporary directory protects the next
// entry from replacement only when that entry also has a trusted owner.
function privateParent(file: string, create: boolean): void {
  const parent = path.dirname(file);
  let current = path.parse(parent).root;
  const uid = process.getuid?.();
  for (const name of parent.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, name);
    if (create && !fs.lstatSync(current, { throwIfNoEntry: false })) {
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    let info = fs.lstatSync(current);
    let checked = current;
    if (process.platform === 'darwin' && info.uid === 0 && info.isSymbolicLink()
        && ['/tmp', '/var'].includes(current) && path.resolve('/', fs.readlinkSync(current)) === '/private' + current) {
      checked = '/private' + current;
      info = fs.lstatSync(checked);
    }
    if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0)
        || (current === parent && info.uid !== uid)
        || ((info.mode & 0o022) && (current === parent || !(info.mode & 0o1000)))) {
      throw new PrivateFileError('Unsafe gateway directory permissions');
    }
    checkMacAcl(checked);
  }
}

// Windows PowerShell runs on .NET Framework, where FileStream can supply the protected
// security descriptor to CreateNew. No inherited handle can outlive a later ACL change.
function windowsFile(file: string, create: boolean): void {
  const check = `
    $ErrorActionPreference = 'Stop'
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $me = $identity.User.Value
    $sid = [Security.Principal.SecurityIdentifier]
    $trusted = @($me,'S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $parent = [IO.DirectoryInfo]::new($env:MCP_CHECK_PARENT)
    $chain = @()
    for ($d = $parent; $null -ne $d; $d = $d.Parent) { $chain = @($d) + $chain }
    foreach ($d in $chain) {
      if (!$d.Exists -and $env:MCP_CREATE -eq '1') { $d.Create(); $d.Refresh() }
      if (!$d.Exists -or ($d.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe directory' }
      $acl = $d.GetAccessControl()
      if ($acl.GetOwner($sid).Value -notin $trusted) { throw 'Unexpected directory owner' }
      # A drive root can grant create-folder access without permitting replacement of existing children.
      $mask = if ($d.FullName -eq $parent.FullName) { 0xD0156 } else { 0xD0040 }
      foreach ($rule in $acl.GetAccessRules($true,$true,$sid)) {
        if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -in $trusted) { continue }
        if (([int]$rule.PropagationFlags -band 2) -ne 0) { continue }
        if (([int]$rule.FileSystemRights -band $mask) -ne 0) { throw 'Untrusted directory access' }
      }
    }
    if ($env:MCP_CREATE -eq '1') {
      $security = [Security.AccessControl.FileSecurity]::new()
      $security.SetAccessRuleProtection($true,$false)
      $rights = [Security.AccessControl.FileSystemRights]::FullControl
      $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity.User,$rights,'Allow'))
      $stream = [IO.FileStream]::new($env:MCP_CHECK_FILE,[IO.FileMode]::CreateNew,$rights,[IO.FileShare]::None,4096,[IO.FileOptions]::None,$security)
      $stream.Dispose()
    } else {
      $owners = @($me)
      $principal = [Security.Principal.WindowsPrincipal]::new($identity)
      if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { $owners += 'S-1-5-32-544' }
      $acl = [IO.File]::GetAccessControl($env:MCP_CHECK_FILE)
      if ($acl.GetOwner($sid).Value -notin $owners) { throw 'Unexpected file owner' }
      foreach ($rule in $acl.GetAccessRules($true,$true,$sid)) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -ne $me) { throw 'Unexpected file grant' }
      }
    }
  `;
  execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', check],
    { env: { ...process.env, MCP_CHECK_FILE: file, MCP_CHECK_PARENT: path.dirname(file), MCP_CREATE: create ? '1' : '0' },
      windowsHide: true, timeout: 10_000, stdio: ['ignore', 'ignore', 'pipe'] });
}

function verifiedHandle(file: string, flags: number, created = false): number {
  const entry = fs.lstatSync(file, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n || entry.size > 65536n) throw new PrivateFileError('Expected a regular private file');
  if (process.platform === 'win32') {
    if (!created) {
      try { windowsFile(file, false); }
      catch { throw new PrivateFileError('Cannot verify Windows gateway ownership and access rules'); }
    }
  } else {
    privateParent(file, false);
    checkMacAcl(file);
    if (Number(entry.uid) !== process.getuid?.() || (entry.mode & 0o077n)) throw new PrivateFileError('Unsafe gateway file permissions');
  }
  const fd = fs.openSync(file, flags | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const actual = fs.fstatSync(fd, { bigint: true });
    if (entry.dev !== actual.dev || entry.ino !== actual.ino || actual.nlink !== 1n || actual.size > 65536n
        || entry.uid !== actual.uid || entry.mode !== actual.mode) throw new PrivateFileError('Gateway file changed during verification');
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function readPrivateFile(name: string): string {
  const fd = verifiedHandle(path.resolve(name), fs.constants.O_RDONLY);
  try { return fs.readFileSync(fd, 'utf8'); }
  finally { fs.closeSync(fd); }
}

export function stagePrivateFile(name: string, data: string, check?: (file: string) => boolean): void {
  const file = path.resolve(name);
  if (process.platform === 'win32') windowsFile(file, true);
  else privateParent(file, true);
  const fd = process.platform === 'win32'
    ? verifiedHandle(file, fs.constants.O_WRONLY, true)
    : fs.openSync(file, 'wx', 0o600);
  try {
    try {
      checkMacAcl(file);
      if (check && !check(file)) throw new Error('Cannot protect gateway state');
      fs.writeFileSync(fd, data);
    } finally { fs.closeSync(fd); }
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
}
