import type * as Sql from 'mssql';
import { xrefPathObjectKey } from './xrefUsage.js';

const XREF_TABLES = [
  'References', 'SysXRefTableReferences', 'SysXRefClassReferences',
  'SysXRefMethodReferences', 'SysXRefVariableReferences', 'SysXRefLabelReferences',
] as const;

export interface XrefTableSchema {
  name: string;
  columns: string[];
  keys: string[][];
}

export interface XrefSource {
  consistency: 'snapshot' | 'serializable';
  tables: XrefTableSchema[];
  /** Physical source rows the stream will yield (after the custom-names filter, when one was applied). */
  expectedRows: number;
  /**
   * Present only when the read was limited, on the server, to references whose source or target is a custom object.
   * `matchedNameIds: 0` with `expectedRows: 0` is a proven empty result, not a failed read.
   */
  filter?: { kind: 'custom-names'; customNames: number; matchedNameIds: number };
}

export interface XrefSqlClient {
  source: XrefSource;
  batches(): AsyncIterable<{ table: string; rows: Record<string, unknown>[] }>;
  close(): Promise<void>;
}

export interface MssqlClientOptions {
  /** Allows a serializable read (it can hold compiler writes) when the database has no snapshot isolation. */
  allowSourceLocks?: boolean;
  signal?: AbortSignal;
  /**
   * Timeout of each SQL request (schema probes, counts, the Names scan and the reference stream), in milliseconds.
   * The connection timeout stays whatever the connection string sets.
   */
  requestTimeoutMs?: number;
  /**
   * Gateway only: lower-cased custom object names. Only `dbo.References` rows whose source or target `dbo.Names`
   * path names one of them are counted and read. Legacy schemas, and databases without OPENJSON, fail instead of
   * falling back to a full read.
   */
  filterCustomNames?: ReadonlySet<string>;
}

/** Below this compatibility level SQL Server has no OPENJSON. */
const OPENJSON_COMPATIBILITY_LEVEL = 130;

/** Integer key types the custom-ID relation can carry losslessly as JSON strings. */
const INTEGER_ID_TYPES = new Set(['tinyint', 'smallint', 'int', 'bigint']);

const BATCH_SIZE = 5000;

function quote(identifier: string): string {
  return `[${identifier.replace(/]/g, ']]')}]`;
}

function column(table: XrefTableSchema, name: string): string {
  const actual = table.columns.find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  if (!actual) throw new Error(`Unsupported xref schema: ${table.name} is missing column ${name}.`);
  return actual;
}

function xrefSelect(table: XrefTableSchema, names?: XrefTableSchema): { projection: string; joins: string } {
  if (!XREF_TABLES.some((name) => name === table.name)) {
    throw new Error(`Unsupported xref table: ${table.name}`);
  }

  let projection = 'r.*';
  let joins = '';
  if (table.name === 'References') {
    if (!names || names.name !== 'Names') throw new Error('Unsupported xref schema: References requires dbo.Names.');
    const id = column(names, 'Id');
    if (!names.keys.some((candidate) => candidate.length === 1 && candidate[0] === id)) {
      throw new Error('Unsupported xref schema: Names.Id must be unique.');
    }
    const objectPath = quote(column(names, 'Path'));
    projection += `, src.${objectPath} AS __source_path, tgt.${objectPath} AS __target_path`;
    joins = ` LEFT JOIN [dbo].[Names] src ON src.${quote(id)} = r.${quote(column(table, 'SourceId'))}
      LEFT JOIN [dbo].[Names] tgt ON tgt.${quote(id)} = r.${quote(column(table, 'TargetId'))}`;
  } else {
    // Legacy installations are supported only when they expose explicit paths, not guessed ID mappings.
    projection += `, r.${quote(column(table, 'SourcePath'))} AS __source_path,
      r.${quote(column(table, 'TargetPath'))} AS __target_path`;
  }
  return { projection, joins };
}

/** Builds a single-pass query; streaming does not require a unique paging key. */
export function xrefStreamQuery(table: XrefTableSchema, names?: XrefTableSchema, where?: string): string {
  const { projection, joins } = xrefSelect(table, names);
  return `SELECT ${projection} FROM [dbo].${quote(table.name)} r${joins}${where ? ` WHERE ${where}` : ''}`;
}

/** Counts the physical rows the stream query with the same `where` yields. */
export function xrefCountQuery(table: XrefTableSchema, where?: string): string {
  return `SELECT COUNT_BIG(*) AS n FROM [dbo].${quote(table.name)} r${where ? ` WHERE ${where}` : ''}`;
}

/** The parameter holding the custom Names IDs as a JSON array of decimal strings. */
export const CUSTOM_IDS_PARAMETER = 'customIds';

/**
 * Keeps a `dbo.References` row when its SourceId or its TargetId is one of the custom Names IDs. EXISTS makes a row
 * count once even when both ends match, and keeps duplicate physical rows, so the count and the stream agree.
 */
export function xrefCustomIdPredicate(table: XrefTableSchema, idType: string): string {
  if (!INTEGER_ID_TYPES.has(idType.toLowerCase())) {
    throw new Error(`Unsupported xref schema for the custom filter: Names.Id has type ${idType}.`);
  }
  const ids = `SELECT 1 FROM OPENJSON(@${CUSTOM_IDS_PARAMETER}) WITH ([Id] ${idType.toLowerCase()} '$') AS ids WHERE ids.[Id] = `;
  return `(EXISTS (${ids}r.${quote(column(table, 'SourceId'))}) OR EXISTS (${ids}r.${quote(column(table, 'TargetId'))}))`;
}

/** Only schemas we can map and page deterministically may use the legacy paging query. */
export function xrefPageQuery(table: XrefTableSchema, names?: XrefTableSchema): string {
  const { projection, joins } = xrefSelect(table, names);
  const key = table.keys.find((candidate) => candidate.length > 0 &&
    candidate.every((name) => table.columns.includes(name)));
  if (!key) throw new Error(`Unsupported xref schema: ${table.name} needs an unfiltered unique key for paging.`);

  return `SELECT ${projection} FROM [dbo].${quote(table.name)} r${joins}
    ORDER BY ${key.map((name) => `r.${quote(name)}`).join(', ')}
    OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`;
}

/**
 * True for connection strings that sign in as the current Windows user
 * (`Trusted_Connection=yes` or `Integrated Security=SSPI|true`), which the
 * default tedious driver cannot do.
 */
export function usesWindowsAuthentication(connectionString: string): boolean {
  return /(?:^|;)\s*(?:trusted_connection\s*=\s*(?:yes|true)|integrated security\s*=\s*(?:sspi|true|yes))\s*(?:;|$)/i
    .test(connectionString);
}

const DEFAULT_ODBC_DRIVER = 'ODBC Driver 17 for SQL Server';

/**
 * ODBC connection string for the msnodesqlv8 driver: `Integrated Security`
 * becomes `Trusted_Connection=yes` and a driver is added when none is named.
 */
export function toOdbcConnectionString(connectionString: string): string {
  const parts = connectionString.split(';').map((part) => part.trim()).filter((part) => part.length > 0)
    .map((part) => (/^integrated security\s*=/i.test(part) ? 'Trusted_Connection=yes' : part));
  if (!parts.some((part) => /^driver\s*=/i.test(part))) parts.unshift(`Driver={${DEFAULT_ODBC_DRIVER}}`);
  return `${parts.join(';')};`;
}

/**
 * `mssql` is an optional dependency: the hosted container and `npx` installs
 * omit it because only `index-xref` needs SQL Server access. Windows
 * authentication additionally needs the native `msnodesqlv8` driver.
 */
export async function loadMssql(windowsAuthentication: boolean) {
  if (windowsAuthentication) {
    try {
      return await import('mssql/msnodesqlv8.js');
    } catch (err) {
      throw new Error(
        "Windows authentication (Trusted_Connection=yes) needs the optional 'msnodesqlv8' driver and an ODBC driver for SQL Server. " +
          'Run `npm install msnodesqlv8` where this CLI is installed (add -g for a global install), or use a SQL login instead.',
        { cause: err }
      );
    }
  }
  try {
    return await import('mssql');
  } catch (err) {
    throw new Error(
      "The optional 'mssql' driver is not installed (it is skipped by `npm install --omit=optional`). " +
        'Run `npm install mssql` on the machine that executes index-xref.',
      { cause: err }
    );
  }
}

/** mssql 12 takes per-request overrides as a second constructor argument; @types/mssql does not declare it. */
type RequestParent = Sql.ConnectionPool | Sql.Transaction;
type RequestWithOverrides = new (parent: RequestParent, overrides?: { requestTimeout?: number }) => Sql.Request;
type Parameters = Record<string, string>;

export async function createMssqlClient(connectionString: string, options: MssqlClientOptions = {}): Promise<XrefSqlClient> {
  const windowsAuthentication = usesWindowsAuthentication(connectionString);
  const { default: sql } = await loadMssql(windowsAuthentication);
  const pool = windowsAuthentication
    ? new sql.ConnectionPool({ connectionString: toOdbcConnectionString(connectionString) } as unknown as Sql.config)
    : new sql.ConnectionPool(connectionString);
  const filterNames = options.filterCustomNames;
  let transaction: Sql.Transaction | undefined;
  let active = false;

  async function close(): Promise<void> {
    try {
      if (active && transaction) {
        await transaction.rollback();
        active = false;
      }
    } finally {
      await pool.close();
    }
  }

  /** Every request goes through here, so each one carries the request timeout. */
  function request(parameters: Parameters = {}): Sql.Request {
    const Request = sql.Request as unknown as RequestWithOverrides;
    const parent = transaction ?? pool;
    const created = options.requestTimeoutMs === undefined
      ? new Request(parent)
      : new Request(parent, { requestTimeout: options.requestTimeoutMs });
    for (const [name, text] of Object.entries(parameters)) created.input(name, sql.NVarChar(sql.MAX), text);
    return created;
  }

  async function query<T>(text: string, parameters?: Parameters): Promise<T[]> {
    options.signal?.throwIfAborted();
    const req = request(parameters);
    const cancel = () => req.cancel();
    options.signal?.addEventListener('abort', cancel, { once: true });
    try {
      return (await req.query<T>(text)).recordset;
    } catch (err) {
      // A cancel on abort fails the request with the driver's generic error; report why it was aborted instead.
      options.signal?.throwIfAborted();
      throw err;
    } finally {
      options.signal?.removeEventListener('abort', cancel);
    }
  }

  /** Streams a query in batches; an early exit, an abort or an error cancels the request and waits for it to settle. */
  async function* stream(text: string, parameters?: Parameters): AsyncGenerator<Record<string, unknown>[]> {
    options.signal?.throwIfAborted();
    const req = request(parameters);
    const rowStream = req.toReadableStream({ highWaterMark: BATCH_SIZE });
    const cancel = () => req.cancel();
    options.signal?.addEventListener('abort', cancel, { once: true });
    const completion = req.query<Record<string, unknown>>(text);
    void completion.catch(() => undefined);
    let completed = false;
    try {
      let rows: Record<string, unknown>[] = [];
      for await (const row of rowStream as AsyncIterable<Record<string, unknown>>) {
        options.signal?.throwIfAborted();
        rows.push(row);
        if (rows.length === BATCH_SIZE) {
          yield rows;
          rows = [];
        }
      }
      await completion;
      completed = true;
      options.signal?.throwIfAborted();
      if (rows.length > 0) yield rows;
    } catch (err) {
      options.signal?.throwIfAborted();
      throw err;
    } finally {
      options.signal?.removeEventListener('abort', cancel);
      if (!completed) {
        req.cancel();
        await completion.catch(() => undefined);
      }
    }
  }

  try {
    await pool.connect();
    const database = await query<{ state: number; level?: number | null }>(
      'SELECT snapshot_isolation_state AS state, compatibility_level AS level FROM sys.databases WHERE database_id = DB_ID()'
    );
    if (filterNames && !(Number(database[0]?.level) >= OPENJSON_COMPATIBILITY_LEVEL)) {
      throw new Error(
        `The cross-reference database has compatibility level ${String(database[0]?.level ?? 'unknown')}, below ` +
          `${OPENJSON_COMPATIBILITY_LEVEL}, so it has no OPENJSON to filter on the custom models. ` +
          'The import was not run, so the previous snapshot is kept.'
      );
    }
    const canSnapshot = database[0]?.state === 1;
    if (!canSnapshot && !options.allowSourceLocks) {
      throw new Error('SQL snapshot isolation is not enabled. Ask the DBA to enable it, or explicitly use --allow-source-locks for a serializable read that can delay compiler writes.');
    }
    const consistency = canSnapshot ? 'snapshot' : 'serializable';
    transaction = new sql.Transaction(pool);
    transaction.on('rollback', () => { active = false; });
    await transaction.begin(canSnapshot ? sql.ISOLATION_LEVEL.SNAPSHOT : sql.ISOLATION_LEVEL.SERIALIZABLE);
    active = true;

    const columns = await query<{ table_name: string; column_name: string; type_name?: string }>(`
      SELECT t.name AS table_name, c.name AS column_name, TYPE_NAME(c.system_type_id) AS type_name
      FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id
      JOIN sys.columns c ON c.object_id = t.object_id WHERE s.name = 'dbo'`);
    const keyRows = await query<{ table_name: string; index_id: number; column_name: string }>(`
      SELECT t.name AS table_name, i.index_id, c.name AS column_name
      FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id
      JOIN sys.indexes i ON i.object_id = t.object_id
      JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
      JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      WHERE s.name = 'dbo' AND i.is_unique = 1 AND i.has_filter = 0 AND i.is_disabled = 0
        AND ic.key_ordinal > 0
      ORDER BY t.name, i.is_primary_key DESC, i.index_id, ic.key_ordinal`);

    function schema(name: string): XrefTableSchema {
      const keys = new Map<number, string[]>();
      for (const row of keyRows.filter((row) => row.table_name === name)) {
        const key = keys.get(row.index_id) ?? [];
        key.push(row.column_name);
        keys.set(row.index_id, key);
      }
      return {
        name,
        columns: columns.filter((row) => row.table_name === name).map((row) => row.column_name),
        keys: [...keys.values()],
      };
    }
    const available = new Set(columns.map((row) => row.table_name));
    const tables = (available.has('References') ? ['References'] :
      XREF_TABLES.filter((name) => available.has(name))).map(schema);
    if (tables.length === 0) throw new Error('No supported xref tables found in dbo. Existing SQLite snapshot was not changed.');
    const names = schema('Names');

    if (filterNames) {
      const references = tables[0]!;
      if (references.name !== 'References' || !available.has('Names')) {
        throw new Error(
          `Unsupported xref schema for the custom filter: it needs dbo.References and dbo.Names, found ${tables.map((t) => `dbo.${t.name}`).join(', ')}. ` +
            'The import was not run, so the previous snapshot is kept; index-xref can still read this schema in full.'
        );
      }
      xrefSelect(references, names); // the same schema checks as the stream: Names.Id unique, the ID columns exist
      const idColumn = column(names, 'Id');
      const idType = columns.find((row) => row.table_name === 'Names' && row.column_name === idColumn)?.type_name ?? 'unknown';
      const where = xrefCustomIdPredicate(references, idType);
      const matched = new Set<string>();
      for await (const rows of stream(`SELECT ${quote(idColumn)} AS id, ${quote(column(names, 'Path'))} AS path FROM [dbo].[Names]`)) {
        for (const row of rows) {
          if (typeof row.path !== 'string' || !filterNames.has(xrefPathObjectKey(row.path))) continue;
          const id = typeof row.id === 'bigint' || typeof row.id === 'number' || typeof row.id === 'string' ? String(row.id) : '';
          if (!/^-?\d+$/.test(id)) throw new Error('Unsupported xref schema for the custom filter: a Names.Id is not an integer.');
          matched.add(id);
        }
      }
      const filter = { kind: 'custom-names' as const, customNames: filterNames.size, matchedNameIds: matched.size };
      if (matched.size === 0) {
        // No Names row is a custom object, so no reference can touch one: a proven empty result.
        return { source: { consistency, tables: [references], expectedRows: 0, filter }, async *batches() {}, close };
      }
      const parameters = { [CUSTOM_IDS_PARAMETER]: JSON.stringify([...matched]) };
      const counted = await query<{ n: number | string }>(xrefCountQuery(references, where), parameters);
      const expectedRows = Number(counted[0]?.n);
      if (!Number.isSafeInteger(expectedRows) || expectedRows < 0) throw new Error('Invalid source row count for References.');
      const text = xrefStreamQuery(references, names, where);
      return {
        source: { consistency, tables: [references], expectedRows, filter },
        async *batches() {
          for await (const rows of stream(text, parameters)) yield { table: references.name, rows };
        },
        close,
      };
    }

    const queries = tables.map((table) => ({ table, sql: xrefStreamQuery(table, names) }));
    let expectedRows = 0;
    for (const table of tables) {
      const rows = await query<{ n: number | string }>(xrefCountQuery(table));
      const count = Number(rows[0]?.n);
      if (!Number.isSafeInteger(count) || count < 0) throw new Error(`Invalid source row count for ${table.name}.`);
      expectedRows += count;
    }

    return {
      source: { consistency, tables, expectedRows },
      async *batches() {
        for (const { table, sql: text } of queries) {
          for await (const rows of stream(text)) yield { table: table.name, rows };
        }
      },
      close,
    };
  } catch (err) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([err, cleanupError], 'SQL source initialization failed, and its connection could not be closed.');
    }
    throw err;
  }
}
