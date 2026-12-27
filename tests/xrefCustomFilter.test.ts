import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMssqlClient } from '../src/indexer/xrefSql.js';
import { importCustomXrefs } from '../src/gateway/xrefImport.js';
import { findUsageRefs, getUsageSnapshotStatus } from '../src/indexer/xrefUsage.js';
import { seedDb } from './helpers/toolHarness.js';

// A small simulated SQL Server: dbo.Names and dbo.References (or a legacy SysXRef table), evaluated the way the
// generated SQL asks. The custom-ID predicate is evaluated from the bound JSON parameter, so the count and the
// stream agree only when the client sends both the same predicate and the same IDs.

type Ref = { SourceId: number | string; TargetId: number | string; Kind: number; Line: number };

const db = vi.hoisted(() => ({
  schema: 'modern' as 'modern' | 'legacy',
  idType: 'int',
  level: 150 as number | null,
  snapshot: true,
  names: [] as { Id: number | string; Path: string }[],
  references: [] as Ref[],
  /** Requests whose query never ends on its own: matched against the query text. */
  hang: undefined as RegExp | undefined,
  requests: [] as { overrides?: { requestTimeout?: number }; text?: string; params: Record<string, string>; cancelled: boolean }[],
  begin: vi.fn(),
  rollback: vi.fn(),
  close: vi.fn(),
}));

vi.mock('mssql', () => {
  const MAX = 'max';
  class Request {
    readable?: Readable;
    record: (typeof db.requests)[number];
    reject?: (error: Error) => void;
    constructor(_parent: unknown, overrides?: { requestTimeout?: number }) {
      this.record = { overrides, params: {}, cancelled: false };
      db.requests.push(this.record);
    }
    input(name: string, _type: unknown, value: string) {
      this.record.params[name] = value;
    }
    toReadableStream() {
      this.readable = new Readable({ objectMode: true, read() {} });
      return this.readable;
    }
    cancel() {
      this.record.cancelled = true;
      const error = Object.assign(new Error('Canceled.'), { code: 'ECANCEL' });
      this.readable?.destroy(error);
      this.reject?.(error);
    }
    query(text: string): Promise<{ recordset: unknown[] }> {
      this.record.text = text;
      if (db.hang?.test(text)) {
        return new Promise((_resolve, reject) => {
          this.reject = reject;
          const timeout = this.record.overrides?.requestTimeout;
          if (timeout !== undefined) {
            setTimeout(() => {
              const error = Object.assign(new Error(`Timeout: Request failed to complete in ${timeout}ms`), { code: 'ETIMEOUT' });
              this.readable?.destroy(error);
              reject(error);
            }, timeout);
          }
        });
      }
      return Promise.resolve(this.answer(text));
    }
    private matches(ref: Ref): boolean {
      const json = this.record.params.customIds;
      if (json === undefined) return true;
      const ids = new Set((JSON.parse(json) as string[]).map(String));
      return ids.has(String(ref.SourceId)) || ids.has(String(ref.TargetId));
    }
    private answer(text: string): { recordset: unknown[] } {
      if (text.includes('sys.databases')) return { recordset: [{ state: db.snapshot ? 1 : 0, level: db.level }] };
      if (text.includes('sys.indexes')) return { recordset: [{ table_name: 'Names', index_id: 1, column_name: 'Id' }] };
      if (text.includes('sys.columns')) {
        return {
          recordset: db.schema === 'modern'
            ? [
                { table_name: 'References', column_name: 'SourceId', type_name: db.idType },
                { table_name: 'References', column_name: 'TargetId', type_name: db.idType },
                { table_name: 'References', column_name: 'Kind', type_name: 'int' },
                { table_name: 'References', column_name: 'Line', type_name: 'int' },
                { table_name: 'Names', column_name: 'Id', type_name: db.idType },
                { table_name: 'Names', column_name: 'Path', type_name: 'nvarchar' },
              ]
            : [
                { table_name: 'SysXRefClassReferences', column_name: 'SourcePath', type_name: 'nvarchar' },
                { table_name: 'SysXRefClassReferences', column_name: 'TargetPath', type_name: 'nvarchar' },
                { table_name: 'SysXRefClassReferences', column_name: 'Kind', type_name: 'int' },
              ],
        };
      }
      const path = (id: number | string) => db.names.find((name) => String(name.Id) === String(id))?.Path ?? null;
      const legacyRows = () => db.references.map((ref) => ({ SourcePath: path(ref.SourceId), TargetPath: path(ref.TargetId), Kind: ref.Kind }));
      if (text.includes('COUNT_BIG')) {
        const n = db.schema === 'modern' ? db.references.filter((ref) => this.matches(ref)).length : legacyRows().length;
        return { recordset: [{ n: String(n) }] };
      }
      let rows: Record<string, unknown>[];
      if (/FROM \[dbo\]\.\[Names\]$/.test(text)) {
        rows = db.names.map((name) => ({ id: name.Id, path: name.Path }));
      } else if (text.includes('FROM [dbo].[References] r')) {
        rows = db.references.filter((ref) => this.matches(ref))
          .map((ref) => ({ ...ref, __source_path: path(ref.SourceId), __target_path: path(ref.TargetId) }));
      } else {
        rows = legacyRows().map((row) => ({ ...row, __source_path: row.SourcePath, __target_path: row.TargetPath }));
      }
      queueMicrotask(() => {
        for (const row of rows) this.readable?.push(row);
        this.readable?.push(null);
      });
      return { recordset: [] };
    }
  }
  return {
    default: {
      MAX,
      NVarChar: (length: unknown) => ({ type: 'nvarchar', length }),
      ISOLATION_LEVEL: { SNAPSHOT: 5, SERIALIZABLE: 4 },
      ConnectionPool: class {
        connect = vi.fn();
        close = db.close;
      },
      Transaction: class {
        begin = db.begin;
        rollback = db.rollback;
        on() {}
      },
      Request,
    },
  };
});

const SQL_LOGIN = 'Server=sql.example;Database=XRef_dev;User Id=reader;Password=not-a-secret';

/** The custom objects of the fixture, as the gateway's custom index would list them. */
const CUSTOM = new Set(['conpricejob', 'conhelper', 'custtable.conextension']);

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(db, { schema: 'modern', idType: 'int', level: 150, snapshot: true, hang: undefined, requests: [] });
  db.names = [
    { Id: 1, Path: '/Classes/ConPriceJob/Methods/run' },
    { Id: 2, Path: '/Tables/CustTable' },
    { Id: 3, Path: '/Classes/SalesLineType/Methods/validate' },
    { Id: 4, Path: '/TableExtensions/CustTable.ConExtension' },
    { Id: 5, Path: '/Classes/CONHELPER/Methods/go' }, // other casing than the custom index
    { Id: 6, Path: '/Classes/SalesTable' },
  ];
  db.references = [
    { SourceId: 1, TargetId: 2, Kind: 1, Line: 10 }, // custom caller -> standard target
    { SourceId: 3, TargetId: 1, Kind: 1, Line: 20 }, // standard caller -> custom target
    { SourceId: 1, TargetId: 5, Kind: 1, Line: 30 }, // custom -> custom: one row, counted once
    { SourceId: 1, TargetId: 2, Kind: 1, Line: 10 }, // a duplicate physical row of the first
    { SourceId: 3, TargetId: 6, Kind: 1, Line: 40 }, // standard only: never read
    { SourceId: 4, TargetId: 2, Kind: 2, Line: 50 }, // extension -> standard
  ];
});

afterEach(() => {
  vi.useRealTimers();
});

async function drain(client: Awaited<ReturnType<typeof createMssqlClient>>): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for await (const batch of client.batches()) rows.push(...batch.rows);
  return rows;
}

describe('the gateway custom filter in SQL', () => {
  it('counts and streams only rows with a custom source or target, once each, duplicates kept', async () => {
    const client = await createMssqlClient(SQL_LOGIN, { filterCustomNames: CUSTOM, requestTimeoutMs: 120_000 });
    try {
      expect(client.source).toMatchObject({
        expectedRows: 5, filter: { kind: 'custom-names', customNames: 3, matchedNameIds: 3 },
      });
      const rows = await drain(client);
      expect(rows.map((row) => row.Line)).toEqual([10, 20, 30, 10, 50]);

      const count = db.requests.find((request) => request.text?.includes('COUNT_BIG'))!;
      const stream = db.requests.find((request) => request.text?.includes('FROM [dbo].[References] r LEFT JOIN'))!;
      const where = (text: string) => text.slice(text.indexOf(' WHERE '));
      expect(where(count.text!)).toBe(where(stream.text!));
      expect(where(count.text!)).toMatch(/EXISTS \(SELECT 1 FROM OPENJSON\(@customIds\) WITH \(\[Id\] int '\$'\).*\[SourceId\]\) OR EXISTS .*\[TargetId\]\)/);
      expect(JSON.parse(count.params.customIds!)).toEqual(['1', '4', '5']);
      expect(stream.params.customIds).toBe(count.params.customIds);
      // The Names scan reads only the two columns it needs, and nothing reads References unfiltered.
      expect(db.requests.some((request) => request.text === 'SELECT [Id] AS id, [Path] AS path FROM [dbo].[Names]')).toBe(true);
      expect(db.requests.filter((request) => /References/.test(request.text ?? '') && !request.text!.includes('OPENJSON')
        && !request.text!.includes('sys.'))).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('keeps bigint IDs lossless', async () => {
    db.idType = 'bigint';
    db.names = [{ Id: '9007199254740993', Path: '/Classes/ConPriceJob' }, { Id: '9007199254740992', Path: '/Tables/CustTable' }];
    db.references = [{ SourceId: '9007199254740993', TargetId: '9007199254740992', Kind: 1, Line: 1 }];
    const client = await createMssqlClient(SQL_LOGIN, { filterCustomNames: CUSTOM });
    try {
      expect(client.source.expectedRows).toBe(1);
      const count = db.requests.find((request) => request.text?.includes('COUNT_BIG'))!;
      expect(count.text).toContain("WITH ([Id] bigint '$')");
      expect(count.params.customIds).toBe('["9007199254740993"]');
      expect(await drain(client)).toHaveLength(1);
    } finally {
      await client.close();
    }
  });

  it('proves an empty result when no Names row is a custom object, without counting or reading References', async () => {
    const client = await createMssqlClient(SQL_LOGIN, { filterCustomNames: new Set(['connothere']) });
    try {
      expect(client.source).toMatchObject({ expectedRows: 0, filter: { matchedNameIds: 0, customNames: 1 } });
      expect(await drain(client)).toEqual([]);
      expect(db.requests.some((request) => request.text?.includes('COUNT_BIG') || request.text?.includes('[References] r'))).toBe(false);
    } finally {
      await client.close();
    }
  });

  it('fails closed on a legacy schema, without a full scan, and releases the source', async () => {
    db.schema = 'legacy';
    await expect(createMssqlClient(SQL_LOGIN, { filterCustomNames: CUSTOM, allowSourceLocks: true }))
      .rejects.toThrow(/Unsupported xref schema for the custom filter.*previous snapshot is kept/);
    expect(db.requests.some((request) => request.text?.includes('COUNT_BIG') || request.text?.includes('SysXRefClassReferences] r'))).toBe(false);
    expect(db.rollback).toHaveBeenCalledOnce();
    expect(db.close).toHaveBeenCalledOnce();
  });

  it('fails closed without OPENJSON, before taking any lock', async () => {
    db.level = 120;
    db.snapshot = false;
    await expect(createMssqlClient(SQL_LOGIN, { filterCustomNames: CUSTOM, allowSourceLocks: true }))
      .rejects.toThrow(/compatibility level 120.*no OPENJSON/);
    expect(db.begin).not.toHaveBeenCalled();
    expect(db.close).toHaveBeenCalledOnce();
  });

  it('fails closed when Names.Id is not an integer type', async () => {
    db.idType = 'uniqueidentifier';
    await expect(createMssqlClient(SQL_LOGIN, { filterCustomNames: CUSTOM })).rejects.toThrow(/Names\.Id has type uniqueidentifier/);
    expect(db.close).toHaveBeenCalledOnce();
  });
});

describe('the per-request timeout', () => {
  it('reaches every request: probes, the Names scan, the count and the stream', async () => {
    const client = await createMssqlClient(SQL_LOGIN, { filterCustomNames: CUSTOM, requestTimeoutMs: 120_000 });
    try {
      await drain(client);
    } finally {
      await client.close();
    }
    expect(db.requests.length).toBe(6);
    expect(db.requests.map((request) => request.overrides?.requestTimeout)).toEqual(Array(6).fill(120_000));
  });

  it('is left to the driver when not given', async () => {
    const client = await createMssqlClient(SQL_LOGIN);
    try {
      await drain(client);
    } finally {
      await client.close();
    }
    expect(db.requests.every((request) => request.overrides === undefined)).toBe(true);
  });

  it('ends a stuck stream, cancels it, rolls back and closes the pool', async () => {
    db.hang = /\[References\] r LEFT JOIN/;
    const client = await createMssqlClient(SQL_LOGIN, { filterCustomNames: CUSTOM, requestTimeoutMs: 30 });
    try {
      await expect(drain(client)).rejects.toMatchObject({ code: 'ETIMEOUT' });
    } finally {
      await client.close();
    }
    expect(db.requests.find((request) => db.hang!.test(request.text ?? ''))?.cancelled).toBe(true);
    expect(db.rollback).toHaveBeenCalledOnce();
    expect(db.close).toHaveBeenCalledOnce();
  });

  it('ends a stuck probe during setup and releases the source', async () => {
    db.hang = /^SELECT \[Id\] AS id/;
    await expect(createMssqlClient(SQL_LOGIN, { filterCustomNames: CUSTOM, requestTimeoutMs: 30 })).rejects.toMatchObject({ code: 'ETIMEOUT' });
    expect(db.rollback).toHaveBeenCalledOnce();
    expect(db.close).toHaveBeenCalledOnce();
  });
});

describe('the unfiltered read (index-xref)', () => {
  it('counts and streams every References row on a modern schema', async () => {
    const client = await createMssqlClient(SQL_LOGIN, { requestTimeoutMs: 900_000 });
    try {
      expect(client.source.expectedRows).toBe(6);
      expect(client.source.filter).toBeUndefined();
      expect(await drain(client)).toHaveLength(6);
      expect(db.requests.some((request) => request.text?.includes('OPENJSON'))).toBe(false);
      expect(db.requests.some((request) => request.text === 'SELECT COUNT_BIG(*) AS n FROM [dbo].[References] r')).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('reads a legacy SysXRef schema by its paths, and works below compatibility level 130', async () => {
    db.schema = 'legacy';
    db.level = 100;
    const client = await createMssqlClient(SQL_LOGIN);
    try {
      expect(client.source.tables.map((table) => table.name)).toEqual(['SysXRefClassReferences']);
      expect(client.source.expectedRows).toBe(6);
      const rows = await drain(client);
      expect(rows).toHaveLength(6);
      expect(rows[0]).toMatchObject({ __source_path: '/Classes/ConPriceJob/Methods/run', __target_path: '/Tables/CustTable' });
    } finally {
      await client.close();
    }
  });
});

describe('the gateway import through the SQL filter', () => {
  function customIndex() {
    return seedDb([
      { type: 'Class', name: 'ConPriceJob' },
      { type: 'Class', name: 'ConHelper' },
      { type: 'TableExtension', name: 'CustTable.ConExtension' },
    ]);
  }

  it('imports both directions, extensions and case variants, identical physical references as one counted row', async () => {
    const index = customIndex();
    try {
      expect(await importCustomXrefs(index, SQL_LOGIN)).toBe(5);
      expect(findUsageRefs(index, 'CustTable').map((ref) => `${ref.sourceName}:${ref.sourceLine}:${ref.occurrenceCount ?? 1}`).sort())
        .toEqual(['ConPriceJob:10:2', 'CustTable.ConExtension:50:1']);
      expect(findUsageRefs(index, 'ConPriceJob').map((ref) => ref.sourceName)).toEqual(['SalesLineType']);
      expect(findUsageRefs(index, 'conhelper').map((ref) => ref.sourceName)).toEqual(['ConPriceJob']);
      expect(findUsageRefs(index, 'SalesTable')).toEqual([]);
      expect(getUsageSnapshotStatus(index)).toMatchObject({
        status: 'imported', rowCount: 5, source: { expectedRows: 5, filter: { matchedNameIds: 3 } },
      });
      expect(findUsageRefs(index, 'CustTable')[0]?.raw).toEqual({});
      expect(db.requests.map((request) => request.overrides?.requestTimeout)).toEqual(Array(db.requests.length).fill(120_000));
      expect(db.close).toHaveBeenCalledOnce();
    } finally {
      index.close();
    }
  });

  it('publishes a proven empty snapshot over an older one', async () => {
    const index = customIndex();
    try {
      expect(await importCustomXrefs(index, SQL_LOGIN)).toBe(5);
      db.names = db.names.filter((name) => ![1, 4, 5].includes(Number(name.Id)));
      expect(await importCustomXrefs(index, SQL_LOGIN)).toBe(0);
      expect(getUsageSnapshotStatus(index)).toMatchObject({ status: 'imported', rowCount: 0, source: { expectedRows: 0 } });
      expect(findUsageRefs(index, 'CustTable')).toEqual([]);
    } finally {
      index.close();
    }
  });

  it('keeps the previous snapshot when the stream times out', async () => {
    const index = customIndex();
    try {
      await importCustomXrefs(index, SQL_LOGIN);
      db.hang = /\[References\] r LEFT JOIN/;
      await expect(importCustomXrefs(index, SQL_LOGIN, { requestTimeoutMs: 30 })).rejects.toMatchObject({ code: 'ETIMEOUT' });
      expect(findUsageRefs(index, 'CustTable')).toHaveLength(2);
      expect(db.rollback).toHaveBeenCalledTimes(2);
      expect(db.close).toHaveBeenCalledTimes(2);
    } finally {
      index.close();
    }
  });

  it('gives up at the overall deadline, cancelling the request and keeping the previous snapshot', async () => {
    const index = customIndex();
    try {
      await importCustomXrefs(index, SQL_LOGIN);
      db.hang = /\[References\] r LEFT JOIN/;
      await expect(importCustomXrefs(index, SQL_LOGIN, { deadlineMs: 40 })).rejects.toThrow(/did not finish within 40 ms/);
      expect(db.requests.find((request) => db.hang!.test(request.text ?? '') && request.cancelled)).toBeDefined();
      expect(findUsageRefs(index, 'CustTable')).toHaveLength(2);
      expect(db.close).toHaveBeenCalledTimes(2);
    } finally {
      index.close();
    }
  });

  it('stops on shutdown, cancelling the request and keeping the previous snapshot', async () => {
    const index = customIndex();
    try {
      await importCustomXrefs(index, SQL_LOGIN);
      db.hang = /\[References\] r LEFT JOIN/;
      const shutdown = new AbortController();
      const running = importCustomXrefs(index, SQL_LOGIN, { signal: shutdown.signal });
      setTimeout(() => shutdown.abort(new Error('gateway stopping')), 20);
      await expect(running).rejects.toThrow();
      expect(shutdown.signal.aborted).toBe(true);
      expect(db.requests.find((request) => db.hang!.test(request.text ?? '') && request.cancelled)).toBeDefined();
      expect(findUsageRefs(index, 'CustTable')).toHaveLength(2);
      expect(db.rollback).toHaveBeenCalledTimes(2);
    } finally {
      index.close();
    }
  });

  it('keeps the previous snapshot on a legacy schema, without reading it in full', async () => {
    const index = customIndex();
    try {
      await importCustomXrefs(index, SQL_LOGIN);
      db.schema = 'legacy';
      db.requests = [];
      await expect(importCustomXrefs(index, SQL_LOGIN)).rejects.toThrow(/Unsupported xref schema for the custom filter/);
      expect(db.requests.some((request) => request.text?.includes('COUNT_BIG'))).toBe(false);
      expect(findUsageRefs(index, 'CustTable')).toHaveLength(2);
    } finally {
      index.close();
    }
  });

  it('refuses a row whose path no longer resolves, keeping the previous snapshot', async () => {
    const index = customIndex();
    try {
      await importCustomXrefs(index, SQL_LOGIN);
      db.references.push({ SourceId: 1, TargetId: 999, Kind: 1, Line: 60 }); // target missing from Names
      await expect(importCustomXrefs(index, SQL_LOGIN)).rejects.toThrow(/Unresolved compiler reference/);
      expect(findUsageRefs(index, 'CustTable')).toHaveLength(2);
    } finally {
      index.close();
    }
  });
});
