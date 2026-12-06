import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MssqlClientOptions, XrefSqlClient } from '../src/indexer/xrefSql.js';

const sql = vi.hoisted(() => ({ calls: [] as MssqlClientOptions[], closed: 0 }));

vi.mock('../src/indexer/xrefSql.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/indexer/xrefSql.js')>()),
  createMssqlClient: async (_connectionString: string, options: MssqlClientOptions): Promise<XrefSqlClient> => {
    sql.calls.push(options);
    const rows = [
      { __source_path: '/Classes/SalesLineType/Methods/run', __target_path: '/Tables/CustTable', Kind: 1 },
      { __source_path: '/Classes/A', __target_path: '/Classes/B', Kind: 1 },
    ];
    return {
      source: {
        consistency: 'snapshot',
        tables: [{ name: 'References', columns: ['SourceId', 'TargetId', 'Kind'], keys: [] }],
        expectedRows: rows.length,
      },
      async *batches() { yield { table: 'References', rows }; },
      async close() { sql.closed++; },
    };
  },
}));

const { DEFAULT_XREF_REQUEST_TIMEOUT_MS, indexXrefCommand, parseRequestTimeoutMs } = await import('../src/cli/index-xref-command.js');
const { openDb } = await import('../src/indexer/db.js');
const { findUsageRefs } = await import('../src/indexer/xrefUsage.js');

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'index-xref-cli-'));
  sql.calls = [];
  sql.closed = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('index-xref --request-timeout-ms', () => {
  it.each([
    [undefined, 900_000],
    ['1000', 1_000],
    ['120000', 120_000],
    [' 3600000 ', 3_600_000],
    [60_000, 60_000],
  ])('accepts %j as %d ms', (value, expected) => {
    expect(parseRequestTimeoutMs(value)).toEqual({ ok: true, value: expected });
  });

  it.each(['', '999', '3600001', '-5', '1.5', '1e4', 'abc', '0x10'])('rejects %j', (value) => {
    const parsed = parseRequestTimeoutMs(value);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toMatch(/--request-timeout-ms .*\(1000 to 3600000\)/);
  });

  it('stops before connecting when the value is invalid', async () => {
    const code = await indexXrefCommand({ connectionString: 'Server=x', dbPath: path.join(root, 'i.db'), requestTimeoutMs: '10' }, {});
    expect(code).toBe(1);
    expect(sql.calls).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/at least 1000/));
  });
});

describe('index-xref reads the whole source', () => {
  it('uses the 15-minute default request timeout and no custom filter, and keeps every row', async () => {
    const dbPath = path.join(root, 'index.db');
    const code = await indexXrefCommand({ connectionString: 'Server=x', dbPath, allowSourceLocks: true }, {});
    expect(code).toBe(0);
    expect(sql.calls).toHaveLength(1);
    expect(sql.calls[0]).toMatchObject({ allowSourceLocks: true, requestTimeoutMs: DEFAULT_XREF_REQUEST_TIMEOUT_MS });
    expect(sql.calls[0]?.filterCustomNames).toBeUndefined();
    expect(sql.closed).toBe(1);
    const db = openDb(dbPath);
    try {
      expect(findUsageRefs(db, 'CustTable')).toHaveLength(1);
      expect(findUsageRefs(db, 'B')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('passes a chosen request timeout through', async () => {
    expect(await indexXrefCommand({ connectionString: 'Server=x', dbPath: path.join(root, 'i.db'), requestTimeoutMs: '45000' }, {})).toBe(0);
    expect(sql.calls[0]?.requestTimeoutMs).toBe(45_000);
  });
});
