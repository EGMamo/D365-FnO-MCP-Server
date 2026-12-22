import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, setMeta, META_KEYS } from '../src/indexer/db.js';
import { snapshotIndex } from '../src/indexer/indexSnapshot.js';
import { POWERSHELL, runScript } from './helpers/powershell.js';

const SCRIPT = path.resolve('agents/skills/d365-trace-analysis/scripts/Read-Trace.ps1');
const TIMEOUT = 120_000;

/** Runs SQL through the same client the script uses; returns the exit code. */
function runSql(server: string, database: string, sql: string): { code: number | null; stderr: string } {
  const command = `$ErrorActionPreference = 'Stop'
$c = New-Object System.Data.SqlClient.SqlConnection 'Server=${server};Database=${database};Integrated Security=true;Connect Timeout=60'
$c.Open(); $q = $c.CreateCommand(); $q.CommandText = [Console]::In.ReadToEnd(); [void] $q.ExecuteNonQuery(); $c.Dispose()`;
  const result = spawnSync(POWERSHELL ?? 'pwsh', ['-NoProfile', '-Command', command], { encoding: 'utf8', input: sql });
  return { code: result.status, stderr: result.stderr };
}

const LOCALDB = '(localdb)\\MSSQLLocalDB';
/** The queries need a SQL Server. Windows development machines and the Windows CI job have LocalDB; elsewhere they are skipped. */
const hasLocalDb = process.platform === 'win32' && (Boolean(process.env.CI) || runSql(LOCALDB, 'master', 'SELECT 1').code === 0);

describe.skipIf(POWERSHELL === null)('d365-trace-analysis skill script', () => {
  it('says what is wrong instead of printing an empty report', () => {
    const search = runScript(SCRIPT, ['-Report', 'search']);
    expect(search.code).toBe(1);
    expect(search.stderr).toContain('needs -Keyword');
    const refused = runScript(SCRIPT, ['-Report', 'sessions'], {
      D365_TRACE_CONNECTION_STRING: 'Server=127.0.0.1,1;User Id=trace;Password=not-for-output;Connect Timeout=1',
    });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('Cannot read the trace database');
    expect(refused.stdout + refused.stderr).not.toContain('not-for-output');
  }, TIMEOUT);

  it('only reads', () => {
    const queries = fs.readFileSync(SCRIPT, 'utf8').replace(/<#[\s\S]*?#>/, '');
    expect(queries).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|TRUNCATE|EXEC|CREATE)\b/);
  });
});

describe.skipIf(!hasLocalDb)('d365-trace-analysis reports over a Trace Parser database', () => {
  const database = `AxTraceTest_${process.pid}`;
  const report = (name: string, ...args: string[]): Record<string, unknown> & { rows: Record<string, unknown>[] } => {
    const result = runScript(SCRIPT, ['-Report', name, '-Server', LOCALDB, '-Database', database, ...args]);
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    return JSON.parse(result.stdout) as Record<string, unknown> & { rows: Record<string, unknown>[] };
  };

  beforeAll(() => {
    expect(runSql(LOCALDB, 'master', `CREATE DATABASE [${database}]`)).toEqual({ code: 0, stderr: '' });
    // Two sessions. In session 1 one call of buildMessage sends 400 cheap statements, and one statement takes 6 s.
    expect(
      runSql(LOCALDB, database, `
CREATE TABLE dbo.Traces (TraceId int, TraceName nvarchar(200), TimeStampBegin datetime, TimeStampEnd datetime);
CREATE TABLE dbo.Users (UserId int, UserName nvarchar(100));
CREATE TABLE dbo.UserSessions (SessionId int, TraceId int, SessionName nvarchar(100), UserId int);
CREATE TABLE dbo.UserSessionProcessThreads (UserSessionProcessThreadId int, SessionId int, TraceId int);
CREATE TABLE dbo.MethodNames (MethodHash bigint, Name nvarchar(400));
CREATE TABLE dbo.QueryStatements (QueryStatementHash bigint, Statement nvarchar(max));
CREATE TABLE dbo.QueryTables (QueryTableHash bigint, TableNames nvarchar(max));
CREATE TABLE dbo.TraceLines (UserSessionProcessThreadId int, ParentSequence bigint NULL, MethodHash bigint NULL, InclusiveDurationNano bigint,
  ExclusiveDurationNano bigint, DatabaseDurationNano bigint, DatabaseCalls int, RowFetchCount int, QueryStatementHash bigint NULL, QueryTableHash bigint NULL);
INSERT dbo.Traces VALUES (1, N'PostInvoice', '2026-01-01T10:00:00', '2026-01-01T10:01:00'), (2, N'Other', '2026-01-02T10:00:00', '2026-01-02T10:00:01');
INSERT dbo.Users VALUES (1, N'someone');
INSERT dbo.UserSessions VALUES (1, 1, N'Session 1', 1), (2, 2, N'Session 2', 1);
INSERT dbo.UserSessionProcessThreads VALUES (10, 1, 1), (20, 2, 2);
INSERT dbo.MethodNames VALUES (100, N'Dynamics.AX.Application.SampleClass::buildMessage'), (101, N'SampleClass.construct');
INSERT dbo.QueryStatements VALUES (200, N'SELECT T1.ITEMID FROM SAMPLESALESLINE T1 WHERE T1.ITEMID=@P1'), (201, N'SELECT 100% FROM FAST');
INSERT dbo.QueryTables VALUES (300, N'SAMPLESALESLINE');
INSERT dbo.TraceLines VALUES
  (10, NULL, 100, 60000000000, 500000000, 800000000, 400, 400, NULL, NULL),
  (10, 1, 100, 1000000, 1000000, 0, 0, 0, NULL, NULL),
  (10, 1, 101, 7000000000, 3000000000, 6000000000, 1, 30000, 200, 300),
  (10, 1, 101, 40000000, 1000000, 40000000, 1, 1, 201, NULL),
  (20, NULL, 101, 1000000000, 1000000000, 0, 0, 0, NULL, NULL);`)
    ).toEqual({ code: 0, stderr: '' });
  }, TIMEOUT);
  afterAll(() => {
    runSql(LOCALDB, 'master', `ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${database}]`);
  }, TIMEOUT);

  it('finds the database and lists sessions slowest first, without user names unless asked', () => {
    const databases = runScript(SCRIPT, ['-Report', 'databases', '-Server', LOCALDB]);
    expect(databases.code).toBe(0);
    expect((JSON.parse(databases.stdout) as { rows: { database: string }[] }).rows.map((row) => row.database)).toContain(database);
    const { rows } = report('sessions');
    expect(rows.map((row) => row.sessionId)).toEqual([1, 2]);
    expect(rows[0]).toMatchObject({ trace: 'PostInvoice', totalMs: 60000, dbMs: 6840, dbCalls: 402, rowsFetched: 30401 });
    expect(rows[0]).not.toHaveProperty('userName');
    expect(report('sessions', '-Trace', 'Other', '-IncludeUsers').rows).toEqual([expect.objectContaining({ sessionId: 2, userName: 'someone' })]);
  }, TIMEOUT);

  it('ranks methods and finds N+1 calls and slow statements', () => {
    expect(report('methods', '-SessionId', '1').rows.map((row) => row.method)).toEqual(['SampleClass.construct', 'Dynamics.AX.Application.SampleClass::buildMessage']);
    expect(report('methods', '-SessionId', '1', '-OrderBy', 'inclusive', '-Limit', '1').rows[0]).toMatchObject({ calls: 2, inclusiveMs: 60001 });
    expect(report('nplusone').rows).toEqual([
      expect.objectContaining({ method: 'Dynamics.AX.Application.SampleClass::buildMessage', dbCallsInOneCall: 400, dbMsInOneCall: 800 }),
    ]);
    expect(report('sql').rows).toEqual([
      expect.objectContaining({ statement: expect.stringContaining('SAMPLESALESLINE'), tables: 'SAMPLESALESLINE', calledFrom: 'SampleClass.construct', maxMs: 6000, executions: 1 }),
    ]);
    expect(report('sql', '-MinMs', '10', '-Metric', 'total').rows).toHaveLength(2);
  }, TIMEOUT);

  it('searches literally, and refuses a database without trace tables', () => {
    const found = report('search', '-Keyword', '100%') as unknown as { methods: unknown[]; statements: { statement: string }[] };
    expect(found.methods).toEqual([]);
    expect(found.statements.map((row) => row.statement)).toEqual(['SELECT 100% FROM FAST']);
    const wrong = runScript(SCRIPT, ['-Report', 'sessions', '-Server', LOCALDB, '-Database', 'master']);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain('Not a Trace Parser database');
  }, TIMEOUT);
});

describe('trace rows an older version imported', () => {
  it('are never published with the index', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'old-traces-'));
    try {
      const source = path.join(dir, 'index.db');
      const db = openDb(source);
      for (const table of ['ax_trace_imports', 'ax_trace_sessions', 'ax_trace_methods', 'ax_trace_sql']) {
        db.exec(`CREATE TABLE ${table} (source TEXT); INSERT INTO ${table} VALUES ('AxTrace')`);
      }
      setMeta(db, META_KEYS.builtAt, '2026-01-01T00:00:00.000Z');
      db.close();
      const copy = path.join(dir, 'published.db');
      snapshotIndex(source, copy);
      const published = openDb(copy);
      try {
        for (const table of ['ax_trace_imports', 'ax_trace_sessions', 'ax_trace_methods', 'ax_trace_sql']) {
          expect((published.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, table).toBe(0);
        }
      } finally {
        published.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
