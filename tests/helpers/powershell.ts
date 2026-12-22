import { spawnSync } from 'node:child_process';

/**
 * The PowerShell that runs a skill's script: Windows PowerShell on Windows, where developers run it, else PowerShell 7.
 * Null when the machine has none; CI always has one, so there a missing shell is an error rather than a skipped test.
 */
export const POWERSHELL: string | null = (() => {
  const shell = process.platform === 'win32' ? 'powershell' : 'pwsh';
  if (spawnSync(shell, ['-NoProfile', '-Command', 'exit 0']).status === 0) return shell;
  if (process.env.CI) throw new Error(`${shell} is not on this CI machine; the skill scripts would go untested.`);
  return null;
})();

/** Runs a script the way a skill tells the agent to. */
export function runScript(script: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync(POWERSHELL ?? 'pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}
