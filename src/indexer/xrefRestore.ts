import path from 'node:path';
import { loadMssql, toOdbcConnectionString, usesWindowsAuthentication } from './xrefSql.js';
import { logger } from '../utils/logger.js';

/** The database a cross-reference backup is restored as; replaced by each restore. */
export const XREF_RESTORE_DATABASE = 'D365McpXrefRestore';

/** How long a restore waits for a SQL Server that is still starting (a container beside this process). */
const DEFAULT_SERVER_WAIT_MS = 300_000;
const CONNECT_RETRY_MS = 5_000;
/** A backup of a whole application is several GB; the restore is one request. */
const RESTORE_TIMEOUT_MS = 3_600_000;

/** The little of a SQL connection the restore uses, so tests can stand in for the server. */
export interface XrefRestoreConnection {
  query(statement: string): Promise<Record<string, unknown>[]>;
  close(): Promise<void>;
}

export interface XrefRestoreOptions {
  /** Keeps retrying the first connection for this long. */
  serverWaitMs?: number;
  signal?: AbortSignal;
  /** Opens a connection; the default uses the optional `mssql` driver. */
  connect?: (connectionString: string) => Promise<XrefRestoreConnection>;
  /** Waits between connection attempts; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
}

export interface XrefRestoreResult {
  database: string;
  /** The given connection string with the restored database selected. */
  connectionString: string;
  files: number;
}

const literal = (value: string): string => `N'${value.replaceAll("'", "''")}'`;

/** The connection string with `database` as its database, whatever it named before. */
export function withDatabase(connectionString: string, database: string): string {
  const parts = connectionString
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^(?:database|initial catalog)\s*=/i.test(part));
  return [...parts, `Database=${database}`].join(';');
}

async function connectMssql(connectionString: string): Promise<XrefRestoreConnection> {
  const windowsAuthentication = usesWindowsAuthentication(connectionString);
  const { default: sql } = await loadMssql(windowsAuthentication);
  const pool = windowsAuthentication
    ? new sql.ConnectionPool({ connectionString: toOdbcConnectionString(connectionString) } as unknown as ConstructorParameters<typeof sql.ConnectionPool>[0])
    : new sql.ConnectionPool(connectionString);
  try {
    await pool.connect();
  } catch (err) {
    await pool.close().catch(() => undefined);
    throw err;
  }
  const Request = sql.Request as unknown as new (parent: unknown, overrides?: { requestTimeout?: number }) => {
    query(statement: string): Promise<{ recordset?: Record<string, unknown>[] }>;
  };
  return {
    async query(statement) {
      const result = await new Request(pool, { requestTimeout: RESTORE_TIMEOUT_MS }).query(statement);
      return [...(result.recordset ?? [])];
    },
    close: () => pool.close(),
  };
}

/** The path separator a SQL Server uses, read from one of its own paths (Windows or Linux). */
function joinServerPath(directory: string, file: string): string {
  const windows = directory.includes('\\') || /^[A-Za-z]:/.test(directory);
  const separator = windows ? '\\' : '/';
  return directory.endsWith(separator) ? `${directory}${file}` : `${directory}${separator}${file}`;
}

/**
 * Restores the cross-reference backup of an SDK version (`DYNAMICSXREFDB.bak`) into the SQL Server the
 * connection string names, as `XREF_RESTORE_DATABASE`, replacing an earlier restore. `backupFile` is the path
 * as that SQL Server sees it. The files go to the server's default data and log folders. The connection needs
 * the right to create a database (`dbcreator`, or `sa` in a throwaway container).
 */
export async function restoreXrefBackup(
  connectionString: string,
  backupFile: string,
  options: XrefRestoreOptions = {}
): Promise<XrefRestoreResult> {
  const connect = options.connect ?? connectMssql;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const master = withDatabase(connectionString, 'master');
  const deadline = Date.now() + (options.serverWaitMs ?? DEFAULT_SERVER_WAIT_MS);
  let connection: XrefRestoreConnection | undefined;
  for (let attempt = 1; !connection; attempt++) {
    options.signal?.throwIfAborted();
    try {
      connection = await connect(master);
    } catch (err) {
      if (Date.now() + CONNECT_RETRY_MS > deadline) throw err;
      if (attempt === 1) logger.info('Waiting for the SQL Server to accept connections');
      await sleep(CONNECT_RETRY_MS);
    }
  }
  try {
    const listed = await connection.query(`RESTORE FILELISTONLY FROM DISK = ${literal(backupFile)}`);
    if (listed.length === 0) throw new Error(`The backup ${path.basename(backupFile)} lists no database files.`);
    const [paths] = await connection.query(
      "SELECT CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(4000)) AS dataPath, " +
        "CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS nvarchar(4000)) AS logPath"
    );
    const dataPath = typeof paths?.dataPath === 'string' ? paths.dataPath : '';
    const logPath = typeof paths?.logPath === 'string' && paths.logPath ? paths.logPath : dataPath;
    if (!dataPath) throw new Error('The SQL Server reports no default data folder to restore into.');
    const moves = listed.map((file, index) => {
      const logicalName = String(file.LogicalName ?? '');
      if (!logicalName) throw new Error('The backup lists a file without a logical name.');
      const isLog = String(file.Type ?? '').toUpperCase() === 'L';
      const target = joinServerPath(isLog ? logPath : dataPath, `${XREF_RESTORE_DATABASE}_${index}.${isLog ? 'ldf' : 'mdf'}`);
      return `MOVE ${literal(logicalName)} TO ${literal(target)}`;
    });
    options.signal?.throwIfAborted();
    logger.info('Restoring the cross-reference backup', { files: listed.length });
    await connection.query(
      `RESTORE DATABASE [${XREF_RESTORE_DATABASE}] FROM DISK = ${literal(backupFile)} WITH REPLACE, ${moves.join(', ')}`
    );
    return { database: XREF_RESTORE_DATABASE, connectionString: withDatabase(connectionString, XREF_RESTORE_DATABASE), files: listed.length };
  } finally {
    await connection.close();
  }
}

/**
 * Drops the restored database, which frees its files (several GB) for the steps that follow the import.
 * Sessions still open on it are rolled back first.
 */
export async function dropXrefRestore(connectionString: string, options: Pick<XrefRestoreOptions, 'connect'> = {}): Promise<void> {
  const connection = await (options.connect ?? connectMssql)(withDatabase(connectionString, 'master'));
  try {
    await connection.query(
      `IF DB_ID(${literal(XREF_RESTORE_DATABASE)}) IS NOT NULL BEGIN ` +
        `ALTER DATABASE [${XREF_RESTORE_DATABASE}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${XREF_RESTORE_DATABASE}]; END`
    );
  } finally {
    await connection.close();
  }
}
