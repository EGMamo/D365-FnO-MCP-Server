import { importXrefSnapshotInto, safeError } from '../indexer/xrefSnapshotImport.js';
import type { Database } from '../indexer/db.js';
import type { UsageRef } from '../indexer/xrefUsage.js';
import { createMssqlClient, type MssqlClientOptions, type XrefSqlClient } from '../indexer/xrefSql.js';
import { logger } from '../utils/logger.js';

type Connect = (connectionString: string, options: MssqlClientOptions) => Promise<XrefSqlClient>;

/** Each SQL request of the gateway's import (probe, count, Names scan, reference stream) gives up after this. */
export const GATEWAY_XREF_REQUEST_TIMEOUT_MS = 120_000;

/** The whole import, connection included, gives up after this, so a slow source never holds compiler writes for long. */
export const GATEWAY_XREF_IMPORT_DEADLINE_MS = 180_000;

/** Lower-cased names of every object in the custom index. */
function customObjectNames(db: Database): Set<string> {
  const rows = db.prepare('SELECT DISTINCT name FROM ax_objects').all() as { name: string }[];
  return new Set(rows.map((row) => row.name.toLowerCase()));
}

/** A reference is kept when it starts or ends in a custom object; the rest of the application stays hosted. */
export function touchesCustomObject(names: ReadonlySet<string>): (ref: UsageRef) => boolean {
  return (ref) => names.has(ref.sourceName.toLowerCase()) || names.has(ref.targetName.toLowerCase());
}

/**
 * The SQL source already returns only references that touch a custom object; a row that does not means the filter
 * and the normalization disagree, so the import fails and the previous snapshot is kept.
 */
function assertTouchesCustomObject(names: ReadonlySet<string>): (ref: UsageRef) => boolean {
  const touches = touchesCustomObject(names);
  return (ref) => {
    if (!touches(ref)) {
      throw new Error('The cross-reference source returned a reference that touches no custom object; refusing the snapshot.');
    }
    return true;
  };
}

/**
 * Imports, from the compiler's cross-reference database, the references whose source or target is an object of
 * the custom index, into that index's usage snapshot. find_usages then lists call sites in custom code locally,
 * ahead of the hosted ones. SQL Server itself selects those references: the Names paths are read once, the IDs of
 * the custom objects are sent back as one JSON parameter, and only References rows with such a source or target are
 * counted and streamed (the count check guards against a partial read). Every SQL request times out after 2 minutes
 * and the whole import after 3; any failure keeps the previous snapshot.
 *
 * The read is serializable when the database has no snapshot isolation (a UDE's LocalDB usually has none), which
 * can hold a compile's writes to it until the read finishes; that is why the import is a setting the developer turns on.
 */
export async function importCustomXrefs(
  db: Database,
  connectionString: string,
  options: { signal?: AbortSignal; connect?: Connect; deadlineMs?: number; requestTimeoutMs?: number } = {}
): Promise<number> {
  const names = customObjectNames(db);
  if (names.size === 0) return 0;
  const connect = options.connect ?? createMssqlClient;
  const deadlineMs = options.deadlineMs ?? GATEWAY_XREF_IMPORT_DEADLINE_MS;
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error(`The cross-reference import did not finish within ${deadlineMs} ms; the previous snapshot is kept.`)),
    deadlineMs
  );
  timer.unref();
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  try {
    signal.throwIfAborted();
    const client = await connect(connectionString, {
      allowSourceLocks: true,
      signal,
      requestTimeoutMs: options.requestTimeoutMs ?? GATEWAY_XREF_REQUEST_TIMEOUT_MS,
      filterCustomNames: names,
    });
    try {
      // Publishing the snapshot also recounts the custom index's object ranks (publishUsageSnapshot).
      return await importXrefSnapshotInto(db, client, {
        keep: assertTouchesCustomObject(names), allowEmpty: true, storeRaw: false, signal,
      });
    } finally {
      await client.close();
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Runs the import in the background and logs the outcome; the connection string never reaches the log. */
export function startCustomXrefImport(db: Database, connectionString: string, signal: AbortSignal, connect?: Connect): Promise<void> {
  logger.info('Importing compiler cross-references for the custom models');
  return importCustomXrefs(db, connectionString, { signal, connect }).then(
    (count) => logger.info('Compiler cross-references for the custom models imported', { references: count }),
    (error: unknown) => {
      if (signal.aborted) return;
      logger.warn('Could not import compiler cross-references; find_usages stays hosted-only for custom code', {
        reason: safeError(error, connectionString),
      });
    }
  );
}
