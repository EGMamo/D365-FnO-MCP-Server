import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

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
