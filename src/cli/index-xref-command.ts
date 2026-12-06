import path from 'node:path';
import { z } from 'zod';
import { openDb } from '../indexer/db.js';
import { importXrefSnapshotInto, safeError, type XrefImportOptions } from '../indexer/xrefSnapshotImport.js';
import { createMssqlClient, type XrefSqlClient } from '../indexer/xrefSql.js';

export { importXrefSnapshotInto, safeError, type XrefImportOptions } from '../indexer/xrefSnapshotImport.js';
export type { XrefSqlClient } from '../indexer/xrefSql.js';

/** Each SQL request of index-xref gives up after this unless --request-timeout-ms says otherwise. */
export const DEFAULT_XREF_REQUEST_TIMEOUT_MS = 900_000;

const requestTimeoutSchema = z
  .string()
  .trim()
  .regex(/^\d+$/, 'must be a whole number of milliseconds')
  .transform(Number)
  .pipe(z.number().int().min(1_000, 'must be at least 1000').max(3_600_000, 'must be at most 3600000'));

/** Reads --request-timeout-ms: absent gives the default, anything outside 1000..3600000 is an error. */
export function parseRequestTimeoutMs(value: string | number | undefined): { ok: true; value: number } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: DEFAULT_XREF_REQUEST_TIMEOUT_MS };
  const parsed = requestTimeoutSchema.safeParse(String(value));
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, error: `--request-timeout-ms ${parsed.error.issues[0]?.message ?? 'is invalid'} (1000 to 3600000).` };
}

/** Publishes only a complete, coherent import. All failures retain the previous snapshot. */
export async function importXrefSnapshot(
  dbPath: string,
  client: XrefSqlClient,
  options: XrefImportOptions = {}
): Promise<number> {
  options.signal?.throwIfAborted();
  const db = openDb(dbPath);
  try {
    return await importXrefSnapshotInto(db, client, options);
  } finally {
    db.close();
  }
}

export async function indexXrefCommand(
  options: {
    connectionString?: string;
    dbPath?: string;
    allowSourceLocks?: boolean;
    /** Raw --request-timeout-ms value; validated here. */
    requestTimeoutMs?: string | number;
  } & XrefImportOptions,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const connectionString = options.connectionString ?? env.D365_XREF_CONNECTION_STRING;
  const dbPath = options.dbPath ?? env.D365_INDEX_DB_PATH ?? './d365_index.db';
  if (!connectionString) {
    console.error('Set D365_XREF_CONNECTION_STRING or pass --connection-string.');
    return 1;
  }
  const requestTimeout = parseRequestTimeoutMs(options.requestTimeoutMs);
  if (!requestTimeout.ok) {
    console.error(requestTimeout.error);
    return 1;
  }
  const abort = new AbortController();
  const cancel = () => abort.abort(new Error('Cross-reference import cancelled.'));
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  let client: XrefSqlClient | undefined;
  let code = 0;
  try {
    // The CLI reads the whole source (no custom filter), on modern and legacy schemas alike.
    client = await createMssqlClient(connectionString, {
      allowSourceLocks: options.allowSourceLocks,
      signal: options.signal ?? abort.signal,
      requestTimeoutMs: requestTimeout.value,
    });
    const count = await importXrefSnapshot(path.resolve(dbPath), client, {
      allowEmpty: options.allowEmpty, storeRaw: options.storeRaw, keep: options.keep, signal: options.signal ?? abort.signal,
    });
    console.log(`Imported ${count} compiler cross-reference rows into ${dbPath}.`);
  } catch (err) {
    console.error(`Cross-reference import failed: ${safeError(err, connectionString)}`);
    code = 1;
  } finally {
    try {
      await client?.close();
    } catch (err) {
      console.error(`Cross-reference source cleanup failed: ${safeError(err, connectionString)}`);
      code = 1;
    }
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
  return code;
}
