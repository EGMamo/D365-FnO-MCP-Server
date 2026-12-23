import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { restrictToOwner } from '../utils/ownerOnly.js';

/**
 * The gateway's state file: where a running gateway listens and which file holds its token. `connect` (the stdio
 * entry an agent plugin starts) reads it so it needs no settings of its own. It never holds the token itself, only
 * the path of the owner-only token file. A gateway whose token came from D365_GATEWAY_TOKEN writes none, because
 * there is no file to point at (the Visual Studio extension's child gateway is such a gateway).
 */
export interface GatewayState {
  url: string;
  tokenFile: string;
  pid: number;
  startedAt: string;
  version?: string;
}

/** `D365_GATEWAY_STATE_FILE`, else `~/.d365-fno/gateway.json`. */
export function gatewayStateFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.D365_GATEWAY_STATE_FILE?.trim();
  return configured ? path.resolve(configured) : path.join(os.homedir(), '.d365-fno', 'gateway.json');
}

/**
 * Writes the state file (owner-only) through a temporary file, so a reader never sees half of it.
 *
 * It holds no secret, but `connect` sends the gateway token to the URL in it, so nobody else may change it. The
 * temporary file is therefore limited before anything is written to it; the rename keeps its access rules.
 * `ownerOnly` is false when the limit could not be set: the file is still written, and the caller warns.
 */
export function writeGatewayState(
  state: GatewayState,
  env: NodeJS.ProcessEnv = process.env,
  restrict: (file: string) => boolean = restrictToOwner
): { file: string; ownerOnly: boolean } {
  const file = gatewayStateFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const staging = `${file}.${process.pid}.tmp`;
  // Always a new file: one that is already there could belong to another account.
  fs.rmSync(staging, { force: true });
  fs.writeFileSync(staging, '', { mode: 0o600, flag: 'wx' });
  const ownerOnly = restrict(staging);
  fs.writeFileSync(staging, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(staging, file);
  return { file, ownerOnly };
}

/** Removes the state file if it still describes the process `pid` (a newer gateway may have replaced it). */
export function removeGatewayState(pid: number, env: NodeJS.ProcessEnv = process.env): void {
  const file = gatewayStateFilePath(env);
  const state = readGatewayState(env);
  if (state?.pid !== pid) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Best effort: a stale file is ignored by readers once the process is gone.
  }
}

/** Whether a process with this id exists. EPERM means it exists but belongs to someone else. */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The state file's contents, or null when it is missing, unreadable or malformed. Liveness is not checked here. */
export function readGatewayState(env: NodeJS.ProcessEnv = process.env): GatewayState | null {
  let raw: string;
  try {
    raw = fs.readFileSync(gatewayStateFilePath(env), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<GatewayState>;
    if (typeof parsed.url !== 'string' || typeof parsed.tokenFile !== 'string' || !Number.isInteger(parsed.pid)) return null;
    return {
      url: parsed.url,
      tokenFile: parsed.tokenFile,
      pid: parsed.pid as number,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
    };
  } catch {
    return null;
  }
}
