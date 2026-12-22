import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { restrictToOwner } from '../src/utils/ownerOnly.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-only-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('restrictToOwner', () => {
  it.skipIf(process.platform === 'win32')('sets mode 0600 on POSIX', () => {
    const file = path.join(dir, 'secret');
    fs.writeFileSync(file, 'x', { mode: 0o644 });
    expect(restrictToOwner(file)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('reports a file it cannot restrict instead of throwing', () => {
    expect(restrictToOwner(path.join(dir, 'missing'), { platform: 'linux' })).toBe(false);
  });

  it('on Windows drops explicit entries, grants the current user by SID, then removes inherited access', () => {
    const calls: string[][] = [];
    const run = (file: string, args: string[]) => {
      calls.push([file, ...args]);
      return file === 'whoami' ? '"contoso\\dev","S-1-5-21-1004336348-1177238915-682003330-512"\r\n' : '';
    };
    expect(restrictToOwner('C:\\repo\\.d365\\gateway-token', { platform: 'win32', run })).toBe(true);
    expect(calls).toEqual([
      ['whoami', '/user', '/fo', 'csv', '/nh'],
      ['icacls', 'C:\\repo\\.d365\\gateway-token', '/reset'],
      ['icacls', 'C:\\repo\\.d365\\gateway-token', '/grant:r', '*S-1-5-21-1004336348-1177238915-682003330-512:F'],
      ['icacls', 'C:\\repo\\.d365\\gateway-token', '/inheritance:r'],
    ]);
  });

  it('on Windows falls back to the account name without whoami, and keeps inherited access when the grant fails', () => {
    const calls: string[][] = [];
    const run = (file: string, args: string[]) => {
      calls.push([file, ...args]);
      if (args.includes('/reset')) return '';
      throw new Error('refused');
    };
    expect(restrictToOwner('C:\\t', { platform: 'win32', run, env: { USERDOMAIN: 'CONTOSO' } })).toBe(false);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual(['icacls', 'C:\\t', '/grant:r', `CONTOSO\\${os.userInfo().username}:F`]);
  });
});
