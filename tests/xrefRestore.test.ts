import { describe, expect, it } from 'vitest';
import { dropXrefRestore, restoreXrefBackup, withDatabase, XREF_RESTORE_DATABASE, type XrefRestoreConnection } from '../src/indexer/xrefRestore.js';

const CONNECTION = 'Server=localhost,1433;Database=master;User Id=sa;Password=p;Encrypt=true';

function server(dataPath: string, logPath: string | null, files: Record<string, unknown>[]) {
  const statements: string[] = [];
  const opened: string[] = [];
  let closed = 0;
  const connection: XrefRestoreConnection = {
    async query(statement) {
      statements.push(statement);
      if (statement.startsWith('RESTORE FILELISTONLY')) return files;
      if (statement.startsWith('SELECT')) return [{ dataPath, logPath }];
      return [];
    },
    async close() { closed++; },
  };
  return { statements, opened, connection, closed: () => closed, connect: async (value: string) => { opened.push(value); return connection; } };
}

describe('withDatabase', () => {
  it('replaces the database, however it was named, and keeps the rest', () => {
    expect(withDatabase('Server=x;Initial Catalog=a;User Id=u', 'b')).toBe('Server=x;User Id=u;Database=b');
    expect(withDatabase('Server=x; database = a ;Encrypt=true;', 'b')).toBe('Server=x;Encrypt=true;Database=b');
    expect(withDatabase('Server=x', 'b')).toBe('Server=x;Database=b');
  });
});

describe('restoreXrefBackup', () => {
  it('moves every file of the backup to the default folders of a Linux server', async () => {
    const fake = server('/var/opt/mssql/data/', '/var/opt/mssql/data/', [
      { LogicalName: 'DYNAMICSXREFDB', Type: 'D' }, { LogicalName: 'DYNAMICSXREFDB_log', Type: 'L' },
    ]);
    const result = await restoreXrefBackup(CONNECTION, "/worker/data/it's.bak", { connect: fake.connect });

    expect(fake.opened).toEqual([withDatabase(CONNECTION, 'master')]);
    expect(fake.statements[0]).toBe("RESTORE FILELISTONLY FROM DISK = N'/worker/data/it''s.bak'");
    expect(fake.statements[2]).toBe(
      `RESTORE DATABASE [${XREF_RESTORE_DATABASE}] FROM DISK = N'/worker/data/it''s.bak' WITH REPLACE, ` +
        `MOVE N'DYNAMICSXREFDB' TO N'/var/opt/mssql/data/${XREF_RESTORE_DATABASE}_0.mdf', ` +
        `MOVE N'DYNAMICSXREFDB_log' TO N'/var/opt/mssql/data/${XREF_RESTORE_DATABASE}_1.ldf'`
    );
    expect(result).toEqual({ database: XREF_RESTORE_DATABASE, connectionString: withDatabase(CONNECTION, XREF_RESTORE_DATABASE), files: 2 });
    expect(fake.closed()).toBe(1);
  });

  it('uses Windows separators and the data folder when the server names no log folder', async () => {
    const fake = server('C:\\Data', null, [{ LogicalName: 'a', Type: 'D' }, { LogicalName: 'b', Type: 'L' }]);
    await restoreXrefBackup(CONNECTION, 'C:\\x.bak', { connect: fake.connect });
    expect(fake.statements[2]).toContain(`TO N'C:\\Data\\${XREF_RESTORE_DATABASE}_0.mdf'`);
    expect(fake.statements[2]).toContain(`TO N'C:\\Data\\${XREF_RESTORE_DATABASE}_1.ldf'`);
  });

  it('waits for a server that is still starting, then gives up at the deadline', async () => {
    const fake = server('/d', '/d', [{ LogicalName: 'a', Type: 'D' }]);
    let attempts = 0;
    const slow = async (value: string) => {
      if (++attempts < 3) throw new Error('ECONNREFUSED');
      return fake.connect(value);
    };
    await restoreXrefBackup(CONNECTION, '/x.bak', { connect: slow, sleep: async () => undefined });
    expect(attempts).toBe(3);

    await expect(restoreXrefBackup(CONNECTION, '/x.bak', {
      connect: async () => { throw new Error('ECONNREFUSED'); }, sleep: async () => undefined, serverWaitMs: 0,
    })).rejects.toThrow('ECONNREFUSED');
  });

  it('refuses an empty file list and closes the connection', async () => {
    const fake = server('/d', '/d', []);
    await expect(restoreXrefBackup(CONNECTION, '/x.bak', { connect: fake.connect })).rejects.toThrow(/lists no database files/);
    expect(fake.closed()).toBe(1);
  });

  it('stops when cancelled', async () => {
    const fake = server('/d', '/d', [{ LogicalName: 'a', Type: 'D' }]);
    await expect(restoreXrefBackup(CONNECTION, '/x.bak', { connect: fake.connect, signal: AbortSignal.abort(new Error('cancelled')) }))
      .rejects.toThrow('cancelled');
    expect(fake.opened).toEqual([]);
  });
});

describe('dropXrefRestore', () => {
  it('drops the restored database from master and closes the connection', async () => {
    const fake = server('/d', '/d', []);
    await dropXrefRestore(withDatabase(CONNECTION, XREF_RESTORE_DATABASE), { connect: fake.connect });
    expect(fake.opened).toEqual([withDatabase(CONNECTION, 'master')]);
    expect(fake.statements).toHaveLength(1);
    expect(fake.statements[0]).toContain(`IF DB_ID(N'${XREF_RESTORE_DATABASE}') IS NOT NULL`);
    expect(fake.statements[0]).toContain(`DROP DATABASE [${XREF_RESTORE_DATABASE}]`);
    expect(fake.closed()).toBe(1);
  });
});
